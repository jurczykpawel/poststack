import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { JobHelpers } from "graphile-worker";
import docs from "../../../../../../tests/fixtures/provider-docs/tiktok.json";

const { hasFeature } = vi.hoisted(() => ({ hasFeature: vi.fn<(feature: string) => Promise<boolean>>(async () => true) }));
vi.mock("@/lib/license/gate", async original => ({ ...await original<typeof import("@/lib/license/gate")>(), hasFeature }));
const WS = randomUUID(), KEY = "sk_live_tiktok_manual_integration", WRONG = "sk_live_tiktok_wrong_scope";
const input = { platform: "tiktok", access_token: "pasted-access", refresh_token: "pasted-refresh", client_key: "issuer-key", client_secret: "issuer-secret" };
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let crypto: typeof import("@/lib/crypto");
let app: ReturnType<typeof import("@/server/app").buildApp>;
let http: ReturnType<typeof vi.fn>;
const logInfo = vi.fn();
const helpers = { logger: { info: logInfo } } as unknown as JobHelpers;
const read = () => db.query.channels.findFirst({ where: eq(s.channels.workspace_id, WS) });
const connect = (body: unknown = input, key = KEY) => app.request("/api/v1/channels/connect-token", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });

beforeAll(async () => {
  Object.assign(process.env, { DATABASE_URL: process.env.TEST_DATABASE_URL, JWT_SECRET: "tiktok-test-jwt-secret-at-least-32-chars", ENCRYPTION_KEY: "tiktok-test-encryption-at-least-32-chars", CRON_SECRET: "tiktok-test-cron-secret-at-least-32-chars", APP_URL: "http://localhost:3000" });
  ({ db } = await import("@/lib/db")); s = await import("@/db/schema"); crypto = await import("@/lib/crypto");
  app = (await import("@/server/app")).buildApp();
  await db.insert(s.workspaces).values({ id: WS, name: "TikTok", slug: WS });
  await db.insert(s.apiKeys).values([KEY, WRONG].map(key => ({ workspace_id: WS, name: "test", key_hash: createHash("sha256").update(key).digest("hex"), key_prefix: key.slice(0, 12), scopes: key === KEY ? ["channels:write", "channels:read"] : ["channels:read"] })));
});
beforeEach(async () => {
  await db.delete(s.channels).where(eq(s.channels.workspace_id, WS));
  vi.clearAllMocks(); hasFeature.mockResolvedValue(true);
  http = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/oauth/token/")) return Response.json(docs.refresh.ok);
    if (url.includes("/user/info/")) return Response.json(docs.userInfo.ok.body);
    throw new Error(`Unexpected HTTP request: ${init?.method}`);
  });
  vi.stubGlobal("fetch", http);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(async () => { await db.delete(s.workspaces).where(eq(s.workspaces.id, WS)); await (await import("@/lib/queue/client")).closeQueue(); });

it("connects, scans and rotates the issuing app token through the worker", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const res = await connect();
  expect(res.status).toBe(201); expect(await res.json()).toEqual({ data: { connected: 1 }, error: null });
  const ch = (await read())!;
  expect(ch).toMatchObject({ platform: "tiktok", platform_id: docs.userInfo.ok.body.data.user.open_id, connection_mode: "manual_token", status: "active" });
  const secret = { issuerClientKey: input.client_key, issuerClientSecret: input.client_secret };
  expect(crypto.decryptTokens(ch.token_encrypted)).toMatchObject(secret);
  expect(ch.token_encrypted).not.toContain(input.client_secret);
  expect(ch.metadata).not.toHaveProperty("issuerClientSecret");
  const list = await app.request("/api/v1/channels", { headers: { authorization: `Bearer ${KEY}` } });
  const output = await list.text();
  for (const value of Object.values(input).filter(v => v !== "tiktok")) expect(output).not.toContain(value);
  await db.update(s.channels).set({ token_expires_at: new Date(Date.now() + 1800_000) }).where(eq(s.channels.id, ch.id));
  const { scanExpiringTokens } = await import("@/lib/workers/token-refresh-scan");
  await scanExpiringTokens();
  const { sql } = await import("drizzle-orm");
  const jobs = await db.execute(sql`SELECT payload FROM graphile_worker._private_jobs WHERE key = ${`token-refresh-${ch.id}`}`);
  expect(jobs.rows).toEqual([expect.objectContaining({ payload: { channelId: ch.id } })]);
  http.mockImplementation(async () => Response.json({ ...docs.refresh.ok, access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 7200 }));
  const { processTokenRefresh } = await import("@/lib/workers/token-refresh-worker");
  await processTokenRefresh({ channelId: ch.id }, helpers);
  expect(new URLSearchParams(String(http.mock.calls.at(-1)![1].body)).get("client_secret")).toBe(input.client_secret);
  const updated = (await read())!;
  expect(crypto.decryptTokens(updated.token_encrypted)).toMatchObject({ ...secret, access_token: "rotated-access", refresh_token: "rotated-refresh" });
  expect(updated.token_expires_at!.getTime()).toBeGreaterThan(Date.now() + 7100_000);
  expect(JSON.stringify([log.mock.calls, logInfo.mock.calls])).not.toContain(input.client_secret);
  const audits = await db.query.auditLogs.findMany({ where: eq(s.auditLogs.workspace_id, WS) });
  expect(JSON.stringify(audits)).not.toContain(input.client_secret);
});
it("recovers an expired pasted access token", async () => {
  http.mockImplementation(async (url: string, init?: RequestInit) => url.includes("/oauth/token/") ? Response.json(docs.refresh.ok) : new Headers(init?.headers).get("authorization") === `Bearer ${input.access_token}` ? Response.json(docs.userInfo.tokenInvalid.body, { status: 401 }) : Response.json(docs.userInfo.ok.body));
  expect((await connect()).status).toBe(201);
  expect((await read())!.token_expires_at).not.toBeNull();
});
it("rejects rejected credentials with a fixed response and no channel", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  http.mockImplementation(async () => Response.json({ error: input.client_secret, error_description: input.refresh_token }, { status: 401 }));
  const res = await connect(); expect(res.status).toBe(400);
  expect(await res.text()).not.toContain(input.client_secret);
  expect(JSON.stringify(log.mock.calls)).not.toContain(input.client_secret);
  expect(await read()).toBeUndefined();
});
it("uses the existing license gate", async () => {
  hasFeature.mockImplementation(async feature => feature === "api_access");
  expect((await connect()).status).toBe(402);
  expect(hasFeature).toHaveBeenCalledWith("non_meta_channels");
  expect(await read()).toBeUndefined();
});
it.each(["access_token", "refresh_token", "client_key", "client_secret"])("requires %s", async field => {
  const res = await connect({ ...input, [field]: "" }); expect(res.status).toBe(422); expect(http).not.toHaveBeenCalled();
});
it("requires channels:write before contacting TikTok", async () => {
  expect((await connect(input, WRONG)).status).toBe(403); expect(http).not.toHaveBeenCalled();
});

it("validates Discord URLs locally and reconnects one PRO webhook", async () => {
  const log = vi.spyOn(console,"error").mockImplementation(()=>{});
  const token = "https://ptb.discordapp.com/api/webhooks/123456789012345678/privateSecretToken123456789";
  const add = (value:string)=>connect({platform:"discord",token:value});
  for(const url of [token.replace("ptb.discordapp.com","example.org"),token+"/extra"]) {
    const res = await add(url);
    expect(res.status).toBe(422);
    expect(await res.text()).not.toContain("privateSecret");
  }
  expect(http).not.toHaveBeenCalled();
  http.mockImplementation(async ()=>Response.json({id:"123456789012345678",guild_id:"4",channel_id:"5",name:"News"}));
  hasFeature.mockImplementation(async f=>f==="api_access");
  expect((await add(token)).status).toBe(402);
  expect(await read()).toBeUndefined();
  hasFeature.mockResolvedValue(true);
  for(const url of [token,token+"B"]) expect((await add(url)).status).toBe(201);
  expect(http.mock.calls.at(-1)?.[0]).toBe(token.replace("ptb.discordapp","discord")+"B");
  const rows = await db.select().from(s.channels).where(eq(s.channels.workspace_id,WS));
  expect(rows).toHaveLength(1);

  expect(JSON.stringify([rows,log.mock.calls])).not.toContain("privateSecret");
  expect(crypto.decryptTokens(rows[0].token_encrypted).access_token).toBe(token.split("/webhooks/")[1]+"B");
  http.mockImplementation(async () => Response.json({code:10015,message:token},{status:404}));
  const {runHealthCheck} = await import("@/lib/channels/service");
  expect(await runHealthCheck(WS,rows[0].id)).toBe("needs_reauth");
  expect(JSON.stringify([await read(),log.mock.calls])).not.toContain("privateSecret");
  const replacement = token.replace("123456789012345678", "123456789012345679") + "C";
  http.mockImplementation(async () => Response.json({ id: "123456789012345679", guild_id: "4", channel_id: "5", name: "News" }));
  expect((await add(replacement)).status).toBe(201);
  const updated = await db.select().from(s.channels).where(eq(s.channels.workspace_id, WS));
  expect(updated).toHaveLength(1);
  expect(updated[0]).toMatchObject({ id: rows[0].id, platform_id: "5", status: "active" });
  expect(crypto.decryptTokens(updated[0].token_encrypted).access_token).toBe(replacement.split("/webhooks/")[1]);
});

import zernio from "../../../../../../tests/fixtures/provider-docs/zernio.json";

const ZKEY = "zk_secret_workspace_key";
const zernioInput = { platform: "tiktok", zernio_api_key: ZKEY };
const zernioServer = (account: object = zernio.account) => http.mockImplementation(async (url: string) => {
  if (url.includes("/publishing-limits")) return Response.json(zernio.limits);
  if (url.includes("/accounts?")) return Response.json(url.includes("cursor=") ? zernio.accountsPage2 : zernio.accountsPage1);
  if (url.includes("/accounts/")) return Response.json(account);
  throw new Error(`Unexpected HTTP request: ${url}`);
});
const zernioRows = () => db.query.channels.findMany({ where: eq(s.channels.workspace_id, WS), orderBy: s.channels.platform_id });

it("connects each Zernio TikTok account as a channel, keeps the key encrypted and refreshes on a second paste", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  zernioServer();
  const res = await connect(zernioInput);
  expect(res.status).toBe(201); expect(await res.json()).toEqual({ data: { connected: 2 }, error: null });
  const rows = await zernioRows();
  expect(rows.map(r => [r.platform, r.platform_id, r.connection_mode])).toEqual([["tiktok", zernio.account.id, "manual_token"], ["tiktok", "66b2e19d8c3f5a7e9d0b1c02", "manual_token"]]);
  expect(rows[0]!.metadata).toMatchObject({ via: "zernio", zernioProfileId: zernio.account.profileId, tiktokUserId: zernio.account.platformUserId });
  expect(crypto.decryptTokens(rows[0]!.token_encrypted)).toMatchObject({ access_token: ZKEY, zernio_account_id: zernio.account.id });
  expect(JSON.stringify(rows)).not.toContain(ZKEY);
  expect((await connect(zernioInput)).status).toBe(201);
  expect((await zernioRows()).map(r => r.id)).toEqual(rows.map(r => r.id));
  const listed = await (await app.request("/api/v1/channels", { headers: { authorization: `Bearer ${KEY}` } })).text();
  const audits = await db.query.auditLogs.findMany({ where: eq(s.auditLogs.workspace_id, WS) });
  expect(JSON.stringify([listed, audits, log.mock.calls, logInfo.mock.calls])).not.toContain(ZKEY);
  const creator = await app.request(`/api/v1/channels/${rows[0]!.id}/tiktok/creator-info`, { headers: { authorization: `Bearer ${KEY}` } });
  const info = await creator.text();
  expect(info).toContain("PUBLIC_TO_EVERYONE"); expect(info).not.toContain(ZKEY);
});
it("refuses a Zernio key on the free plan like a pasted token", async () => {
  zernioServer();
  hasFeature.mockImplementation(async feature => feature === "api_access");
  expect((await connect(zernioInput)).status).toBe(402);
  expect(await zernioRows()).toEqual([]);
});
it("explains a rejected key and never echoes it", async () => {
  http.mockImplementation(async () => Response.json(zernio.badKey, { status: 401 }));
  const res = await connect(zernioInput);
  const body = await res.text();
  expect(res.status).toBe(400); expect(body).toContain("API key"); expect(body).not.toContain(ZKEY);
  expect((await connect({ platform: "tiktok", zernio_api_key: "" })).status).toBe(422);
});
it.each([1, 2])("connects only free TikTok accounts with %i taken", async (taken) => {
  zernioServer();
  expect((await connect(zernioInput)).status).toBe(201);
  if (taken === 1) await db.delete(s.channels).where(eq(s.channels.id, (await zernioRows())[1]!.id));
  const before = await zernioRows();
  const other = randomUUID(), otherKey = `sk_live_zernio_other_${other}`;
  await db.insert(s.workspaces).values({ id: other, name: "Other", slug: other });
  await db.insert(s.apiKeys).values({ workspace_id: other, name: "other", key_hash: createHash("sha256").update(otherKey).digest("hex"), key_prefix: otherKey.slice(0, 12), scopes: ["channels:write"] });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const res = await connect(zernioInput, otherKey);
  expect(res.status).toBe(taken === 1 ? 201 : 409);
  const body = await res.json();
  if (taken === 1) {
    expect(body.data).toEqual({ connected: 1, skipped: [before[0]!.display_name] });
    const audit = await db.query.auditLogs.findFirst({ where: eq(s.auditLogs.workspace_id, other) });
    expect(audit?.metadata).toMatchObject({ connected: 1 });
  } else {
    expect(body.error.message).toContain(before[0]!.display_name);
    expect(body.error.message).toContain("another workspace on this instance");
  }
  expect(await zernioRows()).toEqual(before);
  expect(await db.query.channels.findMany({ where: eq(s.channels.workspace_id, other) })).toHaveLength(2 - taken);
  expect(JSON.stringify(log.mock.calls)).not.toContain(ZKEY);
  await db.delete(s.workspaces).where(eq(s.workspaces.id, other));
});
it("marks a Zernio channel for reconnection from its account state, and recovers it", async () => {
  zernioServer();
  await connect(zernioInput);
  const [channel] = await zernioRows();
  const { runHealthCheck } = await import("@/lib/channels/service");
  zernioServer({ ...zernio.account, needsReconnection: true });
  expect(await runHealthCheck(WS, channel!.id)).toBe("needs_reauth");
  expect((await zernioRows())[0]!.needs_reauth_reason).toContain("Reconnect TikTok in Zernio");
  http.mockImplementation(async () => Response.json({}, { status: 502 }));
  expect(await runHealthCheck(WS, channel!.id)).toBe("needs_reauth");
  zernioServer();
  expect(await runHealthCheck(WS, channel!.id)).toBe("active");
  http.mockImplementation(async () => Response.json(zernio.badKey, { status: 401 }));
  const { sweepChannelHealth } = await import("@/lib/channels/health-sweep");
  await sweepChannelHealth();
  expect((await zernioRows())[0]).toMatchObject({ status: "needs_reauth", needs_reauth_reason: expect.stringMatching(/new.*key/i) });
});
it("passes the token refresh scan without any TikTok call", async () => {
  zernioServer();
  await connect(zernioInput);
  const [channel] = await zernioRows();
  http.mockClear();
  const { scanExpiringTokens } = await import("@/lib/workers/token-refresh-scan");
  await scanExpiringTokens();
  const { processTokenRefresh } = await import("@/lib/workers/token-refresh-worker");
  await processTokenRefresh({ channelId: channel!.id }, helpers);
  expect(http).not.toHaveBeenCalled();
  expect((await zernioRows())[0]).toMatchObject({ status: "active", token_encrypted: expect.any(String) });
  expect(crypto.decryptTokens((await zernioRows())[0]!.token_encrypted)).toMatchObject({ access_token: ZKEY, zernio_account_id: zernio.account.id });
});
