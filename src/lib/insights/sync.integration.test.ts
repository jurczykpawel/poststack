import { beforeAll, beforeEach, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
vi.mock("@/lib/license/gate",()=>({requireFeature:vi.fn(),hasFeature:vi.fn(async()=>true)}));
let db:typeof import("@/lib/db").db;
let s:typeof import("@/db/schema");
let sync:typeof import("./sync");
let schedule:typeof import("./schedule");
let service:typeof import("./service");
let encrypt:typeof import("@/lib/crypto").encryptTokens;
const ws=randomUUID(), ids=[randomUUID(),randomUUID(),randomUUID()];
const ref={workspaceId:ws,channelId:ids[0]};
const scope=()=>and(eq(s.insightConnections.workspace_id,ws),eq(s.insightConnections.channel_id,ids[0]));
const fetcher=vi.fn<import("./types").InsightsConnector["fetch"]>();
const postFetcher=vi.fn<import("./types").InsightPostsCapability["fetch"]>();
const noPosts=async()=>({posts:[],observations:[],cursor:null,usage:{percent:null,regainAfterSeconds:null}});
let revision:string;
beforeAll(async()=>{
  process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;
  process.env.ENCRYPTION_KEY="test-insights-encryption-passphrase-32characters";
  process.env.JWT_SECRET="test-jwt-secret-at-least-32-characters";
  process.env.APP_URL="http://localhost:3000";
  Object.assign(process.env,{CRON_SECRET:"test-cron-secret-at-least-32-characters-long",GOOGLE_CLIENT_ID:"test-client",GOOGLE_CLIENT_SECRET:"test-secret"});
  ({db}=await import("@/lib/db"));s=await import("@/db/schema");sync=await import("./sync");schedule=await import("./schedule");service=await import("./service");
  ({encryptTokens:encrypt}=await import("@/lib/crypto"));
  revision=(await import("./credentials")).insightCredentialRevision("facebook","test-user-token");
  const {instagramInsightsConnector}=await import("./instagram/transport");
  vi.spyOn(instagramInsightsConnector,"fetch").mockImplementation(fetcher);
  vi.spyOn(instagramInsightsConnector.posts!,"fetch").mockImplementation(postFetcher);
  await db.insert(s.workspaces).values({id:ws,name:"Worker",slug:ws});
  await db.insert(s.channels).values(ids.map((id,i)=>({id,workspace_id:ws,platform:"instagram" as const,platform_id:`account${i}`,webhook_secret:"test",token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"test-user-token"})})));
});
beforeEach(async()=>{
  const {requireFeature}=await import("@/lib/license/gate");vi.mocked(requireFeature).mockReset();
  fetcher.mockReset().mockResolvedValue({observations:[],usage:{percent:null,regainAfterSeconds:null}});
  postFetcher.mockReset().mockImplementation(noPosts);
  await db.delete(s.insightPosts).where(eq(s.insightPosts.workspace_id,ws));
  await db.delete(s.insightConnections).where(eq(s.insightConnections.workspace_id,ws));
  await db.delete(s.insightObservations).where(eq(s.insightObservations.workspace_id,ws));
  await db.execute(sql`select graphile_worker.remove_job(key) from graphile_worker._private_jobs where payload->>'workspaceId' = ${ws}`);
  await db.update(s.channels).set({status:"active",deleted_at:null,token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"test-user-token"})}).where(eq(s.channels.workspace_id,ws));
  for(const channelId of ids) await service.setCollectionMode({workspaceId:ws,channelId},"on");
});
afterAll(async()=>{await db.delete(s.workspaces).where(eq(s.workspaces.id,ws));vi.restoreAllMocks();});
it("deduplicates concurrent refresh and carries only reference/revision in a low priority lane",async()=>{
  await Promise.all([schedule.enqueueInsights(ref,"refresh"),schedule.enqueueInsights(ref,"refresh")]);
  const jobs=await db.execute(sql`select * from graphile_worker._private_jobs where payload->>'workspaceId'=${ws}`);
  expect(jobs.rows).toHaveLength(1);
  expect(jobs.rows[0]).toMatchObject({priority:100});
  expect(Object.keys(jobs.rows[0].payload as object).sort()).toEqual(["channelId","credentialRevision","workspaceId"]);
  expect(await schedule.enqueueInsights(ref,"refresh")).toMatchObject({queued:false});
});
it("counts 120 failed and successful attempts together across related channels",async()=>{
  const recent=new Date().toISOString();
  await db.update(s.insightConnections).set({budget_key:"meta:unidentified-user",usage_budget:{version:1,requestTimes:Array(119).fill(recent),nextSafeAt:null}}).where(scope());
  fetcher.mockRejectedValue({kind:"rate_limited",retryAfterSeconds:120});
  await sync.processInsightsSync(ref);
  await sync.processInsightsSync({workspaceId:ws,channelId:ids[1]});
  expect(fetcher).toHaveBeenCalledTimes(1);
  const rows=await db.select().from(s.insightConnections).where(eq(s.insightConnections.workspace_id,ws));
  expect(rows.flatMap(r=>r.usage_budget.requestTimes)).toHaveLength(120);
  expect(rows.find(r=>r.channel_id===ids[1])?.next_due_at.getTime()).toBeGreaterThan(Date.now());
});
it("serializes one channel and stops after collection is switched off in flight",async()=>{
  let release!:()=>void;let started!:()=>void;
  const entered=new Promise<void>(r=>{started=r;});const wait=new Promise<void>(r=>{release=r;});
  fetcher.mockImplementation(async()=>{started();await wait;return {observations:[],usage:{percent:null,regainAfterSeconds:null}};});
  const first=sync.processInsightsSync(ref);await entered;
  await sync.processInsightsSync(ref);
  await service.setCollectionMode(ref,"off");release();await first;
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [row]=await db.select().from(s.insightConnections).where(scope());
  expect(row).toMatchObject({collection_mode:"off",access_state:"unknown",claim_token:null});
});
it.each(["paused","deleted","free","permission"])("does no HTTP after queued channel becomes %s",async(kind)=>{
  await schedule.enqueueInsights(ref,"enable");
  if(kind==="paused") await db.update(s.channels).set({status:"paused"}).where(eq(s.channels.id,ids[0]));
  if(kind==="deleted") await db.update(s.channels).set({deleted_at:new Date()}).where(eq(s.channels.id,ids[0]));
  if(kind==="free") {const {requireFeature}=await import("@/lib/license/gate");vi.mocked(requireFeature).mockRejectedValue(new Error("locked"));}
  if(kind==="permission") await db.update(s.insightConnections).set({access_state:"missing_permission",credential_revision:revision}).where(scope());
  await sync.processInsightsSync(ref);expect(fetcher).not.toHaveBeenCalled();
});
it.each(["reconnect","downgrade"])("discards an in-flight response after %s and sends no next request",async(kind)=>{
  fetcher.mockImplementationOnce(async()=>{
    if(kind==="reconnect") await db.update(s.channels).set({token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"changed-user-token"})}).where(and(eq(s.channels.workspace_id,ws),eq(s.channels.id,ids[0])));
    else {const {requireFeature}=await import("@/lib/license/gate");vi.mocked(requireFeature).mockRejectedValue(new Error("locked"));}
    return {observations:[],usage:{percent:null,regainAfterSeconds:null}};
  });
  await sync.processInsightsSync(ref);expect(fetcher).toHaveBeenCalledTimes(1);
  const [row]=await db.select().from(s.insightConnections).where(scope());expect(row.access_state).toBe("unknown");expect(row.fb_grants.revision).toBeNull();expect(row.ig_grants.revision).toBeNull();
});
it("limits each job, resumes durable history, and recovers an expired claim via the sweep",async()=>{
  await sync.processInsightsSync(ref);expect(fetcher).toHaveBeenCalledTimes(10);
  const [first]=await db.select().from(s.insightConnections).where(scope());
  expect(first.checkpoint.cursor).toBeDefined();
  await db.update(s.insightConnections).set({next_due_at:new Date(0),claim_token:randomUUID(),claim_until:new Date(0)}).where(scope());
  await schedule.sweepInsights();
  await sync.processInsightsSync(ref);
  expect(fetcher.mock.calls[16][1].to).toBe(schedule.readSyncCursor(first.checkpoint).before);
  expect(fetcher).toHaveBeenCalledTimes(20);
});
const queuedChannels=async()=>(await db.execute(sql`select payload->>'channelId' as channel from graphile_worker._private_jobs where payload->>'workspaceId'=${ws} order by id`)).rows.map(r=>r.channel);
const dueSince=(channelId:string,ms:number)=>db.update(s.insightConnections).set({next_due_at:new Date(ms)}).where(and(eq(s.insightConnections.workspace_id,ws),eq(s.insightConnections.channel_id,channelId)));
async function clearQueue() {
  await db.execute(sql`select graphile_worker.remove_job(key) from graphile_worker._private_jobs where payload->>'workspaceId' = ${ws}`);
}
it("queues the channels that have waited longest first",async()=>{
  await clearQueue();
  await dueSince(ids[0],3000);await dueSince(ids[1],2000);await dueSince(ids[2],1000);
  await schedule.sweepInsights();
  expect(await queuedChannels()).toEqual([ids[2],ids[1],ids[0]]);
});
it("logs a channel that cannot be queued and continues with the next one",async()=>{
  await clearQueue();
  await dueSince(ids[0],1000);await dueSince(ids[1],2000);await dueSince(ids[2],3000);
  const {requireFeature}=await import("@/lib/license/gate");
  vi.mocked(requireFeature).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("queue unavailable"));
  const log=vi.spyOn(console,"error").mockImplementation(()=>{});
  await schedule.sweepInsights();
  expect(await queuedChannels()).toEqual([ids[1],ids[2]]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining(ids[0]));
  log.mockRestore();
});
it("usage eighty stops the next request and preserves at least a fifteen minute floor",async()=>{
  fetcher.mockResolvedValue({observations:[],usage:{percent:80,regainAfterSeconds:120}});
  const before=Date.now();await sync.processInsightsSync(ref);expect(fetcher).toHaveBeenCalledTimes(1);
  const [row]=await db.select().from(s.insightConnections).where(scope());expect(row.next_due_at.getTime()).toBeGreaterThanOrEqual(before+900000);
});
it("bounds automatic unknown failures to three without resetting refresh backoff",async()=>{
  fetcher.mockRejectedValue({kind:"unknown",retryAfterSeconds:null});
  for(let n=0;n<4;n++) {
    await db.update(s.insightConnections).set({next_due_at:new Date(0),backoff_until:null,usage_budget:sql`jsonb_set(${s.insightConnections.usage_budget}, '{nextSafeAt}', 'null'::jsonb)`}).where(scope());
    await sync.processInsightsSync(ref);
  }
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it("remembers unsupported singleton recipes for the selected revision",async()=>{
  const {instagramInsightsConnector}=await import("./instagram/transport");
  const original=instagramInsightsConnector.catalog();
  const catalog=vi.spyOn(instagramInsightsConnector,"catalog").mockReturnValue([...original,{...original[0],key:"test_metric"}]);
  fetcher.mockImplementation(async(_credential,query)=>{
    if(query.metrics.includes("test_metric")) throw {kind:"unsupported_metric",retryAfterSeconds:null};
    return {observations:[],usage:{percent:null,regainAfterSeconds:null}};
  });
  try {
    await sync.processInsightsSync(ref);
    const [row]=await db.select().from(s.insightConnections).where(scope());
    expect(schedule.readSyncCursor(row.checkpoint).unsupported).toEqual(["test_metric"]);
    expect(row.access_state).toBe("ready");
    fetcher.mockClear();
    await db.update(s.insightConnections).set({next_due_at:new Date(0)}).where(scope());
    await sync.processInsightsSync(ref);
    expect(fetcher.mock.calls.every(([,q])=>!q.metrics.includes("test_metric"))).toBe(true);
  } finally {catalog.mockRestore();}
});
it("runs two background lanes across worker runners and serializes each lane",async()=>{
  const {run}=await import("graphile-worker");
  const {addJobTx}=await import("@/lib/queue/client");
  let active=0,peak=0;const byChannel=new Map<string,number>();
  let release!:()=>void;const hold=new Promise<void>(r=>{release=r;});
  let two!:()=>void;const entered=new Promise<void>(r=>{two=r;});
  fetcher.mockImplementation(async(credential)=>{
    active++;peak=Math.max(peak,active);byChannel.set(credential.accountKey,(byChannel.get(credential.accountKey)??0)+1);
    if(active===2) two();
    await hold;
    active--;
    return {observations:[],usage:{percent:90,regainAfterSeconds:null}};
  });
  for(let i=0;i<ids.length;i++) await addJobTx(db,"insights-sync",{workspaceId:ws,channelId:ids[i]},{jobKey:`lanes:${ws}:${i}`,queueName:`insights:${i%2}`,priority:100});
  const options={connectionString:process.env.TEST_DATABASE_URL!,concurrency:4,pollInterval:50,noHandleSignals:true,taskList:{"insights-sync":(p:unknown)=>sync.processInsightsSync(p as import("@/lib/queue/types").InsightsSyncJob)}};
  const runners=await Promise.all([run(options),run(options)]);
  try {
    await entered;expect(peak).toBe(2);expect([...byChannel.values()].every(n=>n===1)).toBe(true);
    release();
    await vi.waitFor(async()=>{
      const jobs=await db.execute(sql`select id from graphile_worker._private_jobs where payload->>'workspaceId'=${ws}`);
      expect(jobs.rows).toHaveLength(0);
    });
    expect(peak).toBe(2);
  } finally {release();await Promise.all(runners.map(r=>r.stop()));}
});
it("applies singleton usage before attempting the next metric",async()=>{
  const {instagramInsightsConnector}=await import("./instagram/transport");
  const original=instagramInsightsConnector.catalog();
  const catalog=vi.spyOn(instagramInsightsConnector,"catalog").mockReturnValue([...original,{...original[0],key:"test_metric"}]);
  fetcher.mockImplementation(async(_credential,query)=>{
    if(query.metrics.length>1) throw {kind:"unsupported_metric",retryAfterSeconds:null};
    return {observations:[],usage:{percent:90,regainAfterSeconds:null}};
  });
  try {await sync.processInsightsSync(ref);expect(fetcher).toHaveBeenCalledTimes(2);}
  finally {catalog.mockRestore();}
});
async function documentedBatch():Promise<import("./types").InsightBatch> {
  const fixture=await import("./__fixtures__/instagram/account-series.json");
  const {parseInsightJson}=await import("./instagram/json");
  const {parseInstagramInsights}=await import("./instagram/parser");
  const {instagramCatalog}=await import("./instagram/catalog");
  const query={level:"account" as const,subjectKey:"account0",grain:"day" as const,metrics:["reach"],from:"2018-01-10T08:00:00Z",to:"2018-01-12T08:00:00Z"};
  return {usage:{percent:null,regainAfterSeconds:null},observations:parseInstagramInsights(parseInsightJson(fixture.responseText),query,{platform:"instagram",level:"account",subjectKey:"account0",grain:"day",period:"day",metricType:"time_series",windowStart:query.from,windowEnd:query.to,snapshotDay:"2018-01-10",fetchedAt:new Date().toISOString(),providerDay:null,boundaryBasis:"provider_end_time",transport:"facebook",apiVersion:"v26.0",queryParams:{metric:"reach"},definitionVersion:instagramCatalog[0].definitionVersion,coverageBasis:instagramCatalog[0].coverageBasis})};
}
it("commits documented observations and checkpoint together and preserves progress during retention",async()=>{
  const batch=await documentedBatch();const claim=randomUUID();
  await db.update(s.insightConnections).set({transport:"facebook",credential_revision:revision,claim_token:claim,claim_until:new Date(Date.now()+180000)}).where(scope());
  await expect(service.storeInsightBatch(ref,revision,batch,claim,{checkpoint:{version:1,cursor:""},next_due_at:new Date()})).rejects.toThrow();
  expect(await db.select().from(s.insightObservations).where(eq(s.insightObservations.workspace_id,ws))).toHaveLength(0);
  const checkpoint=schedule.syncCheckpoint({version:1},"2018-01-10T08:00:00Z",revision,[]);
  expect(await service.storeInsightBatch(ref,revision,batch,claim,{checkpoint,next_due_at:new Date()})).toBe(2);
  const {pruneInsights}=await import("./repository");
  expect(await pruneInsights(ws,new Date())).toBe(2);
  const [row]=await db.select().from(s.insightConnections).where(scope());expect(row.checkpoint).toEqual(checkpoint);
});
it("shares source budget across derived channels",async()=>{
  const sourceId=randomUUID();
  await db.insert(s.accountSources).values({id:sourceId,workspace_id:ws,provider:"meta",provider_account_id:sourceId,kind:"user",token_encrypted:encrypt({access_token:"test-user-token"})});
  await db.update(s.channels).set({source_id:sourceId}).where(eq(s.channels.workspace_id,ws));
  try {
    await schedule.enqueueInsights(ref,"enable");
    await schedule.enqueueInsights({workspaceId:ws,channelId:ids[1]},"enable");
    fetcher.mockRejectedValue({kind:"rate_limited",retryAfterSeconds:172800});
    await sync.processInsightsSync(ref);
    await sync.processInsightsSync({workspaceId:ws,channelId:ids[1]});
    expect(fetcher).toHaveBeenCalledTimes(1);
    const rows=await db.select().from(s.insightConnections).where(eq(s.insightConnections.workspace_id,ws));
    expect(rows.filter(r=>r.budget_key===`meta-source:${sourceId}`)).toHaveLength(2);
    expect(rows.find(r=>r.channel_id===ids[1])?.backoff_until?.getTime()).toBeGreaterThan(Date.now()+86400000);
  } finally {
    await db.update(s.channels).set({source_id:null}).where(eq(s.channels.workspace_id,ws));
    await db.delete(s.accountSources).where(and(eq(s.accountSources.workspace_id,ws),eq(s.accountSources.id,sourceId)));
  }
});
it("returns the shared retry floor for a manual refresh on another derived channel",async()=>{
  const until=new Date(Date.now()+172800000);
  await db.update(s.insightConnections).set({budget_key:"meta:unidentified-user",backoff_until:until}).where(scope());
  expect(await schedule.enqueueInsights({workspaceId:ws,channelId:ids[1]},"refresh")).toEqual({queued:false,nextRetryAt:until.toISOString()});
  expect(fetcher).not.toHaveBeenCalled();
});
it("keeps a newly selected login when consent changes before the worker claim",async()=>{
  const credentials=await import("./credentials");const original=credentials.resolveInsightCredential;
  const lifecycle=await import("./lifecycle");const reconcileOriginal=lifecycle.reconcileInsightCredentials;
  const selected=credentials.insightCredentialRevision("instagram_business","test-ig-token");
  // The consent change lands after the credential reconcile transaction commits: writing the rows it
  // holds from inside that transaction's own resolver call would wait on itself.
  let reconciled=false, changed=false;
  const reconcile=vi.spyOn(lifecycle,"reconcileInsightCredentials").mockImplementation(async(...args)=>{const value=await reconcileOriginal(...args);reconciled=true;return value;});
  const resolver=vi.spyOn(credentials,"resolveInsightCredential").mockImplementation(async(...args)=>{
    const value=await original(...args);
    if(!reconciled || changed) return value;
    changed=true;
    await db.update(s.channels).set({token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"test-user-token",messaging_token:"test-ig-token"})}).where(and(eq(s.channels.workspace_id,ws),eq(s.channels.id,ids[0])));
    await db.update(s.insightConnections).set({transport:"instagram_business",credential_revision:selected,access_state:"unknown"}).where(scope());
    return value;
  });
  try {
    await sync.processInsightsSync(ref);expect(changed).toBe(true);expect(fetcher).not.toHaveBeenCalled();
    const [row]=await db.select().from(s.insightConnections).where(scope());
    expect(row).toMatchObject({transport:"instagram_business",credential_revision:selected});
  } finally {resolver.mockRestore();reconcile.mockRestore();}
});
it("enqueues the selected login when both credentials are present",async()=>{
  const selected=(await import("./credentials")).insightCredentialRevision("instagram_business","test-ig-token");
  await db.update(s.channels).set({token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"test-user-token",messaging_token:"test-ig-token"})}).where(and(eq(s.channels.workspace_id,ws),eq(s.channels.id,ids[0])));
  await db.update(s.insightConnections).set({transport:"instagram_business",credential_revision:selected}).where(scope());
  await schedule.enqueueInsights(ref,"consent");
  const jobs=await db.execute(sql`select payload from graphile_worker._private_jobs where payload->>'workspaceId'=${ws}`);
  expect(jobs.rows[0].payload).toMatchObject({credentialRevision:selected});
});
it("starts a queued sync when the app clock runs ahead of the database clock",async()=>{
  vi.useFakeTimers({toFake:["Date"],now:Date.now()+30_000});
  try {
    expect(await schedule.enqueueInsights(ref,"refresh")).toMatchObject({queued:true});
    await sync.processInsightsSync(ref);
    expect(fetcher).toHaveBeenCalled();
  } finally {vi.useRealTimers();}
});
it.each(["new","same"])("defers re-consent with exhausted unknown attempts for a %s credential",async(kind)=>{
  for(const channelId of ids.slice(1)) await service.setCollectionMode({workspaceId:ws,channelId},"off");
  fetcher.mockRejectedValue({kind:"unknown",retryAfterSeconds:null});
  for(let n=0;n<3;n++) {
    await db.update(s.insightConnections).set({next_due_at:new Date(0),backoff_until:null,usage_budget:sql`jsonb_set(${s.insightConnections.usage_budget}, '{nextSafeAt}', 'null'::jsonb)`}).where(scope());
    await sync.processInsightsSync(ref);
  }
  expect(fetcher).toHaveBeenCalledTimes(3);
  const [failed]=await db.select().from(s.insightConnections).where(scope());
  if(kind==="new") await db.update(s.channels).set({token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"new-consent-token"})}).where(and(eq(s.channels.workspace_id,ws),eq(s.channels.id,ids[0])));
  const until=new Date(Date.now()+1000);
  const budget={...failed.usage_budget,nextSafeAt:until.toISOString()};
  await db.update(s.insightConnections).set({credential_revision:null,access_state:"unknown",failure_count:3,next_due_at:new Date(0),backoff_until:until,usage_budget:budget}).where(scope());
  expect(await schedule.enqueueInsights(ref,"consent")).toEqual({queued:false,nextRetryAt:until.toISOString()});
  await schedule.sweepInsights();
  const [deferred]=await db.select().from(s.insightConnections).where(scope());
  expect(deferred.usage_budget).toEqual(budget);expect(deferred.backoff_until).toEqual(until);expect(deferred.failure_count).toBe(3);
  expect(fetcher).toHaveBeenCalledTimes(3);
  await vi.waitFor(()=>expect(Date.now()).toBeGreaterThanOrEqual(until.getTime()),{interval:25,timeout:5000});
  fetcher.mockClear().mockResolvedValue({observations:[],usage:{percent:80,regainAfterSeconds:null}});
  await schedule.sweepInsights();
  const jobs=await db.execute(sql`select payload from graphile_worker._private_jobs where payload->>'workspaceId'=${ws} and payload->>'channelId'=${ids[0]}`);
  expect(jobs.rows).toHaveLength(kind==="new"?1:0);
  await sync.processInsightsSync(ref);
  expect(fetcher).toHaveBeenCalledTimes(kind==="new"?1:0);
  const [after]=await db.select().from(s.insightConnections).where(scope());
  expect(after.usage_budget.requestTimes.slice(0,3)).toEqual(budget.requestTimes);
  if(kind==="new") expect(after).toMatchObject({access_state:"ready",failure_count:0});
});

it("persists an HTTP permission denial and stops subsequent sync attempts",async()=>{
  const {instagramInsightsConnector}=await import("./instagram/transport");
  const real=vi.mocked(instagramInsightsConnector.fetch).getMockImplementation();
  vi.mocked(instagramInsightsConnector.fetch).mockRestore();
  const http=vi.fn().mockImplementation(async()=>new Response(JSON.stringify({error:{code:10,type:"IGApiException",message:"Application does not have permission for this action"}}),{status:403}));
  vi.stubGlobal("fetch",http);
  try {
    await db.update(s.channels).set({token_encrypted:encrypt({access_token:"test-ig-token",messaging_token:"test-ig-token"})}).where(and(eq(s.channels.workspace_id,ws),eq(s.channels.id,ids[0])));
    await sync.processInsightsSync(ref);
    const [row]=await db.select().from(s.insightConnections).where(scope());
    expect(row).toMatchObject({access_state:"missing_permission",reason:"permission_required",failure_count:1});
    expect(await service.getInsightStatus(ref)).toMatchObject({displayStatus:"additional_access_required",state:"missing_permission"});
    await db.update(s.insightConnections).set({next_due_at:new Date(0),backoff_until:null,usage_budget:sql`jsonb_set(${s.insightConnections.usage_budget}, '{nextSafeAt}', 'null'::jsonb)`}).where(scope());
    expect(await schedule.enqueueInsights(ref,"refresh")).toEqual({queued:false,nextRetryAt:null});
    await sync.processInsightsSync(ref);
    expect(http).toHaveBeenCalledTimes(1);
    expect(row.ig_grants).toEqual({version:1,names:[],checkedAt:null,revision:null});
  } finally {
    vi.unstubAllGlobals();
    vi.spyOn(instagramInsightsConnector,"fetch").mockImplementation(real!);
  }
});

it.each([
  ["facebook", ["instagram_basic", "instagram_manage_insights", "pages_read_engagement"]],
  ["instagram_business", ["instagram_business_basic", "instagram_business_manage_insights"]],
] as const)("records independent %s grant evidence after a successful Insights request",async(transport,names)=>{
  const {insightCredentialRevision}=await import("./credentials");
  const other={version:1 as const,names:["other_permission"],checkedAt:new Date().toISOString(),revision:insightCredentialRevision(transport==="facebook"?"instagram_business":"facebook",transport==="facebook"?"test-ig-token":"test-user-token")};
  await db.update(s.channels).set({token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"test-user-token",messaging_token:"test-ig-token"})}).where(and(eq(s.channels.workspace_id,ws),eq(s.channels.id,ids[0])));
  await db.update(s.insightConnections).set({transport,...(transport==="facebook"?{ig_grants:other}:{fb_grants:other})}).where(scope());
  fetcher.mockResolvedValue({observations:[],usage:{percent:80,regainAfterSeconds:null}});
  const before=Date.now();
  await sync.processInsightsSync(ref);
  const [row]=await db.select().from(s.insightConnections).where(scope());
  const evidence=transport==="facebook"?row.fb_grants:row.ig_grants;
  expect(row.access_state).toBe("ready");
  expect(evidence).toMatchObject({version:1,names:[...names],revision:insightCredentialRevision(transport,transport==="facebook"?"test-user-token":"test-ig-token")});
  expect(Date.parse(evidence.checkedAt!)).toBeGreaterThanOrEqual(before);
  expect(evidence.checkedAt).toBe(row.access_checked_at?.toISOString());
  expect(transport==="facebook"?row.ig_grants:row.fb_grants).toEqual(other);
});
it("keeps daily collection available when a range recipe is unavailable",async()=>{
  fetcher.mockImplementation(async(_credential,query)=>{
    if(query.grain==="range") throw {kind:"unsupported_metric",retryAfterSeconds:null};
    return {observations:[],usage:{percent:null,regainAfterSeconds:null}};
  });
  await sync.processInsightsSync(ref);
  expect(fetcher).toHaveBeenCalledTimes(10);
  expect(fetcher.mock.calls.filter(([,q])=>q.grain==="range")).toHaveLength(2);
  const [row]=await db.select().from(s.insightConnections).where(scope());
  expect(row.access_state).toBe("ready");
  expect(schedule.readSyncCursor(row.checkpoint).unsupported).toEqual([]);
});
it("applies the shared usage floor before moving from ranges to history",async()=>{
  fetcher.mockImplementation(async(_credential,query)=>({observations:[],usage:{percent:query.grain==="range"?90:null,regainAfterSeconds:null}}));
  await sync.processInsightsSync(ref);
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(fetcher.mock.calls.at(-1)![1].grain).toBe("range");
  const [row]=await db.select().from(s.insightConnections).where(scope());
  expect(schedule.readSyncCursor(row.checkpoint).before).toBeUndefined();
  expect(row.reason).toBe("none");
  expect(row.backoff_until!.getTime()).toBeGreaterThan(Date.now()+3590000);
});

/** A provider page built by the real parser: one entry per [post id, age in days, views]. */
async function postPage(entries:[string,number,number?][],cursor:string|null=null,transport="facebook") {
  const {parseInstagramPosts}=await import("./instagram/posts");
  const now=new Date();
  const data=entries.map(([id,age,views])=>({id,media_type:"IMAGE",media_product_type:"FEED",timestamp:new Date(now.getTime()-age*86400000).toISOString().slice(0,19)+"+0000",caption:`post ${id}`,permalink:`https://www.instagram.com/p/${id}/`,
    insights:{data:views===undefined?[]:[{name:"views",period:"lifetime",values:[{value:String(views)}]}]}}));
  return {...parseInstagramPosts({data,...(cursor?{paging:{cursors:{after:cursor},next:"https://elsewhere.example/"}}:{})},{transport,apiVersion:"v26.0",now}),usage:{percent:null,regainAfterSeconds:null}};
}
const storedPosts=async(channelId=ids[0])=>(await db.select().from(s.insightPosts).where(and(eq(s.insightPosts.workspace_id,ws),eq(s.insightPosts.channel_id,channelId)))).map(p=>p.subject_key).sort();
const postValues=async()=>(await db.select().from(s.insightObservations).where(and(eq(s.insightObservations.workspace_id,ws),eq(s.insightObservations.level,"post")))).map(o=>[o.subject_key,o.metric_key,o.scalar]).sort();
const connectionRow=async()=>(await db.select().from(s.insightConnections).where(scope()))[0];
const runAgain=async()=>{await db.update(s.insightConnections).set({next_due_at:new Date(0)}).where(scope());await sync.processInsightsSync(ref);};

it("reads posts after the current days and ranges, before history, and keeps history as before",async()=>{
  const order:string[]=[];
  fetcher.mockImplementation(async(_c,query)=>{order.push(query.grain);return {observations:[],usage:{percent:null,regainAfterSeconds:null}};});
  postFetcher.mockImplementation(async(_c,cursor)=>{order.push("posts");return postPage(cursor?[["b",2,0]]:[["a",1,7]],cursor?null:"next");});
  await sync.processInsightsSync(ref);
  expect(order).toEqual([..."day,day,day,day,range,range".split(","),"posts","posts","day","day","day","day"]);
  expect(postFetcher.mock.calls.map(c=>[c[1],c[2]])).toEqual([[null,true],["next",true]]);
  expect(await storedPosts()).toEqual(["a","b"]);
  expect(await postValues()).toEqual([["a","views","7"],["b","views","0"]]);
  expect((await connectionRow()).usage_budget.requestTimes).toHaveLength(12);
});
it("stops after four pages",async()=>{
  let n=0;
  postFetcher.mockImplementation(async()=>{n++;return postPage([[`p${n}`,n]],`c${n}`);});
  await sync.processInsightsSync(ref);
  expect(postFetcher).toHaveBeenCalledTimes(4);expect(fetcher).toHaveBeenCalledTimes(10);
});
it("ends at the first page reaching past 90 days and keeps only the newer posts",async()=>{
  postFetcher.mockImplementation(async()=>postPage([["inside",89,1],["outside",91,1]],"more"));
  await sync.processInsightsSync(ref);
  expect(postFetcher).toHaveBeenCalledTimes(1);
  expect(await storedPosts()).toEqual(["inside"]);
  expect(await postValues()).toEqual([["inside","views","1"]]);
});
it("refreshes the same day's row on a second read and keeps the value when the provider sends none",async()=>{
  postFetcher.mockImplementation(async()=>postPage([["a",1,7]]));
  await sync.processInsightsSync(ref);
  const [first]=await db.select().from(s.insightPosts).where(eq(s.insightPosts.workspace_id,ws));
  postFetcher.mockImplementation(async()=>postPage([["a",1,9]]));
  await runAgain();
  expect(await postValues()).toEqual([["a","views","9"]]);
  postFetcher.mockImplementation(async()=>postPage([["a",1]]));
  await runAgain();
  expect(await postValues()).toEqual([["a","views","9"]]);
  const [last]=await db.select().from(s.insightPosts).where(eq(s.insightPosts.workspace_id,ws));
  expect(last.last_seen_at.getTime()).toBeGreaterThan(first.last_seen_at.getTime());
});
it("keeps the same provider post id apart in two workspaces",async()=>{
  const other=randomUUID(),channelId=randomUUID(),otherRef={workspaceId:other,channelId};
  await db.insert(s.workspaces).values({id:other,name:"Other",slug:other});
  try {
    await db.insert(s.channels).values({id:channelId,workspace_id:other,platform:"instagram",platform_id:"other-account",webhook_secret:"test",token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"test-user-token"})});
    await service.setCollectionMode(otherRef,"on");
    postFetcher.mockImplementation(async()=>postPage([["a",1,7]]));
    await sync.processInsightsSync(ref);
    postFetcher.mockImplementation(async()=>postPage([["a",1,3]]));
    await sync.processInsightsSync(otherRef);
    expect(await postValues()).toEqual([["a","views","7"]]);
    const rows=await db.select().from(s.insightObservations).where(and(eq(s.insightObservations.workspace_id,other),eq(s.insightObservations.level,"post")));
    expect(rows.map(r=>r.scalar)).toEqual(["3"]);
    expect(await db.select().from(s.insightPosts).where(eq(s.insightPosts.workspace_id,other))).toHaveLength(1);
  } finally {
    await db.execute(sql`select graphile_worker.remove_job(key) from graphile_worker._private_jobs where payload->>'workspaceId' = ${other}`);
    await db.delete(s.workspaces).where(eq(s.workspaces.id,other));
  }
});
it("counts post requests against the shared daily limit and stops at it",async()=>{
  // Six account requests and one post page fit under the limit.
  await db.update(s.insightConnections).set({budget_key:"meta:unidentified-user",usage_budget:{version:1,requestTimes:Array(113).fill(new Date().toISOString()),nextSafeAt:null}}).where(scope());
  postFetcher.mockImplementation(async()=>postPage([["a",1,7]],"more"));
  await sync.processInsightsSync(ref);
  expect(fetcher).toHaveBeenCalledTimes(6);expect(postFetcher).toHaveBeenCalledTimes(1);
  expect(await storedPosts()).toEqual(["a"]);
  const row=await connectionRow();
  expect(row).toMatchObject({reason:"rate_limited",access_state:"ready",claim_token:null});
  expect(row.usage_budget.requestTimes).toHaveLength(120);
});
it("defers after a post page that reports high usage",async()=>{
  postFetcher.mockImplementation(async()=>({...await postPage([["a",1,7]],"more"),usage:{percent:90,regainAfterSeconds:null}}));
  await sync.processInsightsSync(ref);
  expect(postFetcher).toHaveBeenCalledTimes(1);expect(fetcher).toHaveBeenCalledTimes(6);
  expect((await connectionRow()).backoff_until!.getTime()).toBeGreaterThan(Date.now()+3590000);
  expect(await storedPosts()).toEqual(["a"]);
});
it.each(["unsupported_metric","unknown"] as const)("asks once more without metrics after an %s page",async(kind)=>{
  postFetcher.mockImplementation(async(_c,_cursor,withMetrics)=>{
    if(withMetrics) throw {kind,retryAfterSeconds:null};
    return postPage([["a",1]]);
  });
  await sync.processInsightsSync(ref);
  expect(postFetcher.mock.calls.map(c=>c[2])).toEqual([true,false]);
  expect(await storedPosts()).toEqual(["a"]);
});
it.each(["unknown","unsupported_metric","transient"] as const)("leaves account statistics and the connection untouched when posts fail with %s",async(kind)=>{
  postFetcher.mockRejectedValue({kind,retryAfterSeconds:null});
  const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {await sync.processInsightsSync(ref);} finally {warn.mockRestore();}
  expect(postFetcher).toHaveBeenCalledTimes(kind==="transient"?1:2);
  expect(fetcher).toHaveBeenCalledTimes(10);
  const row=await connectionRow();
  expect(row).toMatchObject({access_state:"ready",reason:"none",failure_count:0,backoff_until:null});
  // Daily read: 5–35 minutes into the next Pacific day, never later than a day and an hour ahead.
  const {providerDayStart,providerToday,shiftInsightDay}=await import("./calendar");
  const nextDay=Date.parse(providerDayStart(shiftInsightDay(providerToday("America/Los_Angeles"),1),"America/Los_Angeles"));
  expect(row.next_due_at.getTime()).toBeGreaterThan(Date.now());
  expect(row.next_due_at.getTime()).toBeLessThanOrEqual(nextDay+35*60000);
});
it.each([["invalid_token","needs_reauth"],["missing_permission","missing_permission"],["rate_limited","ready"]] as const)("handles %s on posts like on account statistics",async(kind,state)=>{
  postFetcher.mockRejectedValue({kind,retryAfterSeconds:null});
  await sync.processInsightsSync(ref);
  expect(postFetcher).toHaveBeenCalledTimes(1);expect(fetcher).toHaveBeenCalledTimes(6);
  expect(await connectionRow()).toMatchObject({access_state:state,failure_count:1});
});
it.each(["off","token"])("stores nothing from a post page when %s changes in flight",async(kind)=>{
  postFetcher.mockImplementation(async()=>{
    if(kind==="off") await service.setCollectionMode(ref,"off");
    else await db.update(s.channels).set({token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"changed-user-token"})}).where(and(eq(s.channels.workspace_id,ws),eq(s.channels.id,ids[0])));
    return postPage([["a",1,7]],"more");
  });
  await sync.processInsightsSync(ref);
  expect(postFetcher).toHaveBeenCalledTimes(1);expect(fetcher).toHaveBeenCalledTimes(6);
  expect(await storedPosts()).toEqual([]);expect(await postValues()).toEqual([]);
});

describe("YouTube",()=>{
  const yt=randomUUID(), yt2=randomUUID();
  const [first,second,third,instagram]=[randomUUID(),randomUUID(),randomUUID(),randomUUID()];
  const ytRef={workspaceId:yt,channelId:first};
  const SOON=()=>Math.floor(Date.now()/1000)+3600;
  const token=(refresh="refresh-1",expires=SOON())=>encrypt({access_token:"access-1",refresh_token:refresh,expires_at:expires});
  const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status});
  const refused=(reason:string,status=403)=>json({error:{code:status,message:"refused",errors:[{reason}]}},status);
  const http=vi.fn<typeof fetch>();
  /** Answers by resource, as the documented fixtures; `respond` overrides single resources. */
  async function provider(respond:Partial<Record<"channels"|"playlistItems"|"videos"|"token",()=>Response>>={}) {
    const channel=(await import("./__fixtures__/youtube/channel.json")).default;
    const uploads=(await import("./__fixtures__/youtube/uploads.json")).default;
    const videos=(await import("./__fixtures__/youtube/videos.json")).default;
    http.mockReset().mockImplementation(async input=>{
      const url=new URL(String(input));
      const resource=url.pathname.split("/").at(-1) as "channels"|"playlistItems"|"videos"|"token";
      if(respond[resource]) return respond[resource]!();
      if(resource==="channels") return json(channel);
      if(resource==="videos") return json(videos);
      return json(url.searchParams.has("pageToken")?{items:[]}:uploads);
    });
    vi.stubGlobal("fetch",http);
  }
  const row=async(channelId=first)=>(await db.select().from(s.insightConnections).where(eq(s.insightConnections.channel_id,channelId)))[0];
  const stored=async(workspaceId=yt,level:"account"|"post"="account")=>(await db.select().from(s.insightObservations).where(and(eq(s.insightObservations.workspace_id,workspaceId),eq(s.insightObservations.level,level)))).map(o=>[o.subject_key,o.metric_key,o.scalar]).sort();
  const due=(channelId=first)=>db.update(s.insightConnections).set({next_due_at:new Date(0),backoff_until:null,usage_budget:sql`jsonb_set(${s.insightConnections.usage_budget}, '{nextSafeAt}', 'null'::jsonb)`}).where(eq(s.insightConnections.channel_id,channelId));
  const jobs=async()=>(await db.execute(sql`select key from graphile_worker._private_jobs where payload->>'channelId'=${first}`)).rows;
  beforeAll(async()=>{
    await db.insert(s.workspaces).values([{id:yt,name:"YT",slug:yt},{id:yt2,name:"YT2",slug:yt2}]);
    const base={platform:"youtube" as const,webhook_secret:"test"};
    await db.insert(s.channels).values([
      {...base,id:first,workspace_id:yt,platform_id:"UCchannel0",token_encrypted:token()},
      {...base,id:second,workspace_id:yt,platform_id:"UCchannel1",token_encrypted:token("refresh-2")},
      {...base,id:third,workspace_id:yt2,platform_id:"UCchannel2",token_encrypted:token("refresh-3")},
      {...base,id:instagram,workspace_id:yt,platform:"instagram",platform_id:"account9",token_encrypted:encrypt({access_token:"test-page-token",user_access_token:"test-user-token"})},
    ]);
  });
  beforeEach(async()=>{
    for(const workspaceId of [yt,yt2]) for(const table of [s.insightPosts,s.insightConnections,s.insightObservations]) await db.delete(table).where(eq(table.workspace_id,workspaceId));
    await db.update(s.channels).set({token_encrypted:token(),metadata:{}}).where(eq(s.channels.id,first));
    await db.update(s.channels).set({status:"active",needs_reauth_at:null}).where(eq(s.channels.workspace_id,yt));
    await service.setCollectionMode(ytRef,"on");
    await provider();
  });
  afterEach(()=>{vi.unstubAllGlobals();});
  afterAll(async()=>{for(const workspaceId of [yt,yt2]) await db.delete(s.workspaces).where(eq(s.workspaces.id,workspaceId));});

  it("collects channel totals and video results in a pool of its own",async()=>{
    await schedule.enqueueInsights(ytRef,"enable");
    await sync.processInsightsSync(ytRef);
    expect(await stored()).toEqual([["UCchannel0","subscribers","12300"],["UCchannel0","views","90123456789012345678"]]);
    expect(await stored(yt,"post")).toHaveLength(4);
    expect((await db.select().from(s.insightPosts).where(eq(s.insightPosts.workspace_id,yt))).map(p=>p.subject_key).sort()).toEqual(["video-public","video-unlisted"]);
    const connection=await row();
    expect(connection).toMatchObject({transport:"youtube",access_state:"ready",reason:"none",budget_key:"youtube:project",claim_token:null});
    // channel, then two pages of one list request each; the second page is empty.
    expect(connection.usage_budget.requestTimes).toHaveLength(5);
    // Next reading: 5 to 35 minutes into the next UTC day.
    const nextDay=Date.parse(new Date(Date.now()+86400000).toISOString().slice(0,10));
    expect(connection.next_due_at.getTime()-nextDay).toBeGreaterThanOrEqual(300000);
    expect(connection.next_due_at.getTime()-nextDay).toBeLessThanOrEqual(2100000);
    expect(await service.getInsightStatus(ytRef)).toMatchObject({source:"youtube",displayStatus:"connected"});
  });
  it("collects with the token of a comments connection, whose only scope is force-ssl",async()=>{
    await db.update(s.channels).set({metadata:{granted_scopes:["https://www.googleapis.com/auth/youtube.force-ssl"]}}).where(eq(s.channels.id,first));
    await sync.processInsightsSync(ytRef);
    expect((await row()).access_state).toBe("ready");
  });
  it("keeps what an empty channel shows",async()=>{
    await provider({playlistItems:()=>refused("playlistNotFound",404)});
    await sync.processInsightsSync(ytRef);
    expect(await stored()).toHaveLength(2);
    expect((await row()).access_state).toBe("ready");
  });
  it("asks for access after Google refuses the scope, until the channel is connected again",async()=>{
    await provider({channels:()=>refused("insufficientPermissions")});
    await sync.processInsightsSync(ytRef);
    expect(await service.getInsightStatus(ytRef)).toMatchObject({state:"missing_permission",displayStatus:"additional_access_required",reason:"permission_required"});
    await due();
    await sync.processInsightsSync(ytRef);
    expect(http).toHaveBeenCalledTimes(1);
    await db.update(s.channels).set({token_encrypted:token("refresh-new")}).where(eq(s.channels.id,first));
    const {scheduleInsightCredentialCheck}=await import("./lifecycle");
    await scheduleInsightCredentialCheck(ytRef);
    expect(await jobs()).not.toHaveLength(0);
    await provider();await due();
    await sync.processInsightsSync(ytRef);
    expect((await row()).access_state).toBe("ready");
  });
  it("keeps the connection state across an hourly access token refresh",async()=>{
    await db.update(s.channels).set({token_encrypted:token("refresh-1",1)}).where(eq(s.channels.id,first));
    await provider({token:()=>json({access_token:"access-2",expires_in:3600})});
    await sync.processInsightsSync(ytRef);
    const before=await row();
    expect(before.access_state).toBe("ready");
    expect(http.mock.calls[1][1]?.headers).toEqual({Authorization:"Bearer access-2"});
    expect(await service.getInsightStatus(ytRef)).toMatchObject({state:"ready",credentialRevision:before.credential_revision});
  });
  it("needs sign-in again when the refresh token is revoked",async()=>{
    await db.update(s.channels).set({token_encrypted:token("refresh-1",1)}).where(eq(s.channels.id,first));
    await provider({token:()=>json({error:"invalid_grant"},400)});
    await sync.processInsightsSync(ytRef);
    expect(await row()).toMatchObject({access_state:"needs_reauth",reason:"token_required"});
    expect(http).toHaveBeenCalledTimes(1);
  });
  it("treats an exhausted quota as a limit for every YouTube channel of the workspace, not as lost access",async()=>{
    await service.setCollectionMode({workspaceId:yt,channelId:second},"on");
    await schedule.enqueueInsights({workspaceId:yt,channelId:second},"enable");
    await provider({channels:()=>refused("quotaExceeded")});
    await sync.processInsightsSync(ytRef);
    const connection=await row();
    expect(connection).toMatchObject({access_state:"unknown",reason:"rate_limited"});
    expect(connection.backoff_until!.getTime()).toBeGreaterThan(Date.now());
    expect((await row(second)).backoff_until).toEqual(connection.backoff_until);
    await sync.processInsightsSync({workspaceId:yt,channelId:second});
    expect(http).toHaveBeenCalledTimes(1);
  });
  it("counts YouTube and Instagram requests of one workspace apart",async()=>{
    const full={version:1 as const,requestTimes:Array(120).fill(new Date().toISOString()),nextSafeAt:null};
    const igRef={workspaceId:yt,channelId:instagram};
    await service.setCollectionMode(igRef,"on");
    await db.update(s.insightConnections).set({budget_key:"meta:unidentified-user",usage_budget:full}).where(eq(s.insightConnections.channel_id,instagram));
    await sync.processInsightsSync(ytRef);
    expect((await row()).access_state).toBe("ready");
    await db.update(s.insightConnections).set({usage_budget:full}).where(eq(s.insightConnections.channel_id,first));
    await db.update(s.insightConnections).set({usage_budget:{...full,requestTimes:[]}}).where(eq(s.insightConnections.channel_id,instagram));
    await sync.processInsightsSync(igRef);
    expect(fetcher).toHaveBeenCalled();
  });
  it("keeps the same video ids apart in two workspaces",async()=>{
    const otherRef={workspaceId:yt2,channelId:third};
    await service.setCollectionMode(otherRef,"on");
    const channel=(await import("./__fixtures__/youtube/channel.json")).default;
    await sync.processInsightsSync(ytRef);
    expect(await stored(yt2)).toEqual([]);
    await provider({channels:()=>json({...channel,items:[{...channel.items[0],id:"UCchannel2",statistics:{viewCount:"5",hiddenSubscriberCount:true}}]}),playlistItems:()=>json({items:[]})});
    await sync.processInsightsSync(otherRef);
    expect(await stored(yt2)).toEqual([["UCchannel2","views","5"]]);
    expect(await stored()).toHaveLength(2);
    await expect(service.getInsightStatus({workspaceId:yt2,channelId:first})).rejects.toThrow();
  });
});
