import { createHash, createHmac, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import type { JobHelpers } from "graphile-worker";
import docs from "../../../../../tests/fixtures/provider-docs/zernio.json";

vi.mock("@/lib/license/gate", async original => ({ ...await original<typeof import("@/lib/license/gate")>(), hasFeature: vi.fn(async () => true) }));

const WS = randomUUID(), WS2 = randomUUID(), KEY = `sk_live_zcom_${WS}`, KEY2 = `sk_live_zcom_${WS2}`;
const ZKEY = "zk_secret_comment_key";
const SECRET = `whsec_${Buffer.from("zernio-test-signing-secret").toString("base64")}`;
const ACCOUNT = docs.account.id;
const event = docs.commentReceived;
const helpers = { logger: { info: vi.fn() }, job: { id: "1", attempts: 1, max_attempts: 3 } } as unknown as JobHelpers;

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let app: ReturnType<typeof import("@/server/app").buildApp>;
let http: ReturnType<typeof vi.fn>;
let hooks: object[] = [];
let sent: { url: string; method: string; headers: Headers; body?: Record<string, unknown> }[] = [];
let replies = 0;

const api = (path: string, init: { method?: string; body?: unknown; key?: string } = {}) => app.request(`/api/v1${path}`, {
  method: init.method ?? "GET",
  headers: { authorization: `Bearer ${init.key ?? KEY}`, "content-type": "application/json" },
  ...(init.body ? { body: JSON.stringify(init.body) } : {}),
});
const connect = (key = KEY) => api("/channels/connect-token", { method: "POST", key, body: { platform: "tiktok", zernio_api_key: ZKEY } });
const channelRows = (ws = WS) => db.query.channels.findMany({ where: eq(s.channels.workspace_id, ws), orderBy: s.channels.platform_id });
const channel = async (ws = WS) => (await channelRows(ws)).find(c => c.platform_id === ACCOUNT)!;

type Comment = { comment?: string; message?: string; from?: object; post?: object; account?: string; parentId?: string | null };
function payload({ comment = "7310000000000000000", message = "LINK please", from, post, account = ACCOUNT, parentId = null }: Comment = {}) {
  const video = (post as { platformPostId?: string } | undefined)?.platformPostId ?? event.data.post.platformPostId;
  return { ...event, id: `evt_${comment}`, data: { ...event.data, post: { ...event.data.post, ...post },
    object: { ...event.data.object, id: `${account}:${video}:${comment}`, platformCommentId: comment, message, parentId, from: from ?? event.data.object.from } } };
}
async function deliver(body: object, { secret = SECRET, age = 0 } = {}) {
  const raw = JSON.stringify(body), id = "msg_1", ts = String(Math.floor(Date.now() / 1000) - age);
  const sign = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${ts}.${raw}`).digest("base64");
  return app.request("/api/webhooks/zernio", { method: "POST", body: raw, headers: {
    "content-type": "application/json", "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sign}` } });
}
/** Run queued jobs of the reply path until none is left. */
async function drain() {
  const { processIncomingComment } = await import("@/lib/workers/incoming-comment-worker");
  const { processOutgoingComment } = await import("@/lib/workers/outgoing-comment-worker");
  const tasks = { "incoming-comment": processIncomingComment, "outgoing-comment": processOutgoingComment } as const;
  for (let round = 0; round < 3; round++) {
    const { rows } = await db.execute(sql`delete from graphile_worker._private_jobs j using graphile_worker._private_tasks t
      where t.id = j.task_id and t.identifier in ('incoming-comment', 'outgoing-comment') returning t.identifier, j.payload`);
    for (const job of rows as { identifier: keyof typeof tasks; payload: never }[]) await tasks[job.identifier](job.payload, helpers);
  }
}
const repliesSent = () => sent.filter(c => c.method === "POST" && c.url.endsWith("/replies"));
const rule = async (text: string, extra: object = {}, post_id?: string) => db.insert(s.autoReplyRules).values({
  workspace_id: WS, channel_id: (await channel()).id, name: text, trigger_type: "comment_keyword",
  trigger_config: { keywords: [{ value: "link", match_type: "contains" }], ...(post_id ? { post_id } : {}) },
  response_type: "text", response_config: { comment_reply_text: text, reply_mode: "comment" }, ...extra,
});

beforeAll(async () => {
  Object.assign(process.env, { DATABASE_URL: process.env.TEST_DATABASE_URL, JWT_SECRET: "zernio-test-jwt-secret-at-least-32-chars", ENCRYPTION_KEY: "zernio-test-encryption-at-least-32-chars", CRON_SECRET: "zernio-test-cron-secret-at-least-32-chars", APP_URL: "http://localhost:3000" });
  const { runMigrations } = await import("graphile-worker");
  await runMigrations({ connectionString: process.env.TEST_DATABASE_URL });
  ({ db } = await import("@/lib/db")); s = await import("@/db/schema");
  app = (await import("@/server/app")).buildApp();
  for (const [ws, key] of [[WS, KEY], [WS2, KEY2]] as const) {
    await db.insert(s.workspaces).values({ id: ws, name: "Zernio", slug: ws });
    await db.insert(s.apiKeys).values({ workspace_id: ws, name: "test", key_hash: createHash("sha256").update(key).digest("hex"), key_prefix: key.slice(0, 12),
      scopes: ["channels:write", "channels:read", "rules:write", "conversations:write", "conversations:read"] });
  }
});
beforeEach(async () => {
  await db.delete(s.channels).where(inArray(s.channels.workspace_id, [WS, WS2]));
  await db.delete(s.autoReplyRules).where(inArray(s.autoReplyRules.workspace_id, [WS, WS2]));
  await db.delete(s.webhookEvents);
  await db.execute(sql`delete from graphile_worker._private_jobs`);
  hooks = []; sent = []; replies = 0;
  http = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    sent.push({ url, method, headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("/accounts?")) return Response.json(url.includes("cursor=") ? docs.accountsPage2 : docs.accountsPage1);
    if (url.endsWith("/credentials")) return Response.json({ secret: SECRET, customHeaders: {} });
    if (url.includes("/webhooks") && method === "GET") return Response.json({ data: hooks, pagination: { nextCursor: null, hasMore: false } });
    if (url.endsWith("/webhooks") && method === "POST") { hooks = [docs.webhook]; return Response.json({ ...docs.webhook, secret: SECRET }, { status: 201 }); }
    if (url.includes("/webhooks/") && method === "DELETE") { hooks = []; return Response.json({}); }
    if (url.endsWith("/replies")) return Response.json({ ...docs.commentReply, id: `${ACCOUNT}:7300000000000000000:reply-${++replies}` }, { status: 201 });
    throw new Error(`Unexpected HTTP request: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", http);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(async () => { await db.delete(s.workspaces).where(inArray(s.workspaces.id, [WS, WS2])); await (await import("@/lib/queue/client")).closeQueue(); });

describe("subscribing", () => {
  it("creates one webhook for one key and keeps the secret encrypted on every channel", async () => {
    expect((await connect()).status).toBe(201);
    expect((await connect()).status).toBe(201);
    expect(sent.filter(c => c.method === "POST")).toHaveLength(1);
    expect(sent.find(c => c.method === "POST")!.body).toMatchObject({ url: "http://localhost:3000/api/webhooks/zernio", events: ["comment.received"] });
    const rows = await channelRows();
    expect(rows).toHaveLength(2);
    const { decryptString } = await import("@/lib/crypto");
    expect(rows.map(r => decryptString(r.webhook_secret))).toEqual([SECRET, SECRET]);
    expect(rows.map(r => r.last_error)).toEqual([null, null]);
  });
  it("keeps publishing and shows the missing subscription when it cannot be created", async () => {
    const answer = http.getMockImplementation() as typeof fetch;
    http.mockImplementation(async (url: string, init: RequestInit = {}) => url.includes("/webhooks") ? Response.json({ error: { message: "no" } }, { status: 403 }) : answer(url, init));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await connect()).status).toBe(201);
    const { SUBSCRIBE_FAILED_ERROR } = await import("@/lib/channels/subscribe");
    expect((await channel())).toMatchObject({ status: "active", last_error: SUBSCRIBE_FAILED_ERROR });
    http.mockImplementation(answer);
    expect((await connect()).status).toBe(201);
    expect((await channel()).last_error).toBeNull();
  });
  it("keeps a live webhook when another workspace connects during the last removal", async () => {
    await connect();
    const [first, last] = await channelRows();
    await api(`/channels/${first!.id}`, { method: "DELETE" });
    const answer = http.getMockImplementation() as typeof fetch;
    const deleting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    http.mockImplementation(async (url: string, init: RequestInit = {}) => {
      if (init.method === "DELETE") {
        deleting.resolve();
        await release.promise;
      }
      return answer(url, init);
    });
    const removal = api(`/channels/${last!.id}`, { method: "DELETE" });
    await deleting.promise;
    let finished = false;
    const connecting = Promise.resolve(connect(KEY2)).finally(() => { finished = true; });
    try {
      // Let B finish or reach the lock held by A before completing the provider DELETE.
      await vi.waitFor(async () => {
        if (finished) return;
        const { rows } = await db.execute(sql`select 1 from pg_locks where locktype = 'advisory' and not granted`);
        expect(rows.length).toBeGreaterThan(0);
      }, { timeout: 3000 });
    } finally {
      release.resolve();
    }
    expect((await removal).ok).toBe(true);
    expect((await connecting).status).toBe(201);
    const id = ((await channel(WS2)).metadata as { zernioWebhookId: string }).zernioWebhookId;
    expect(hooks).toContainEqual(expect.objectContaining({ id }));
  });
  it("disconnects even if the provider refuses webhook removal", async () => {
    await connect();
    const answer = http.getMockImplementation() as typeof fetch;
    http.mockImplementation(async (url: string, init: RequestInit = {}) =>
      init.method === "DELETE" ? Response.json({}, { status: 403 }) : answer(url, init));
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const row of await channelRows()) expect((await api(`/channels/${row.id}`, { method: "DELETE" })).ok).toBe(true);
    expect((await channelRows()).every(row => row.deleted_at)).toBe(true);
  });
  it("removes the webhook with the last channel of the key", async () => {
    await connect();
    const [first, second] = await channelRows();
    await api(`/channels/${first!.id}`, { method: "DELETE" });
    expect(sent.filter(c => c.method === "DELETE")).toHaveLength(0);
    await api(`/channels/${second!.id}`, { method: "DELETE" });
    expect(sent.filter(c => c.method === "DELETE").map(c => c.url)).toEqual([`https://api.zernio.com/v2/webhooks/${docs.webhook.id}`]);
  });
  it("keeps the webhook while another channel of the same Zernio account uses it with an older key", async () => {
    await connect();
    const [first, second] = await channelRows();
    const { encryptTokens } = await import("@/lib/crypto");
    await db.update(s.channels).set({ token_encrypted: encryptTokens({ access_token: "zk_newer_key" }) }).where(eq(s.channels.id, first!.id));
    await api(`/channels/${first!.id}`, { method: "DELETE" });
    expect(sent.filter(c => c.method === "DELETE")).toEqual([]);
    await api(`/channels/${second!.id}`, { method: "DELETE" });
    expect(sent.filter(c => c.method === "DELETE")).toHaveLength(1);
  });
  it("a health check repairs a missing subscription instead of hiding it", async () => {
    const answer = http.getMockImplementation() as typeof fetch;
    const noWebhooks = async (url: string, init: RequestInit = {}) => url.includes("/webhooks") ? Response.json({ error: { message: "no" } }, { status: 403 })
      : url.includes("/accounts/") ? Response.json(docs.account) : answer(url, init);
    http.mockImplementation(noWebhooks);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connect();
    const { SUBSCRIBE_FAILED_ERROR } = await import("@/lib/channels/subscribe");
    const { runHealthCheck } = await import("@/lib/channels/service");
    expect(await runHealthCheck(WS, (await channel()).id)).toBe("active");
    expect((await channel()).last_error).toBe(SUBSCRIBE_FAILED_ERROR);
    http.mockImplementation(async (url: string, init: RequestInit = {}) => url.includes("/webhooks") ? answer(url, init) : noWebhooks(url, init));
    await runHealthCheck(WS, (await channel()).id);
    expect((await channel()).last_error).toBeNull();
    expect((await channel()).webhook_secret).toBeTruthy();
  });
});

describe("comments", () => {
  beforeEach(async () => { expect((await connect()).status).toBe(201); await rule("Sent!"); });

  it("replies once under a comment with the word, also when delivered twice", async () => {
    expect((await deliver(payload())).status).toBe(200);
    expect((await deliver(payload())).status).toBe(200);
    await drain();
    expect((await deliver(payload())).status).toBe(200);
    await drain();
    expect(repliesSent()).toHaveLength(1);
    expect(repliesSent()[0]!.url).toBe(`https://api.zernio.com/v2/comments/${encodeURIComponent(payload().data.object.id)}/replies`);
    expect(repliesSent()[0]!.body).toEqual({ text: "Sent!" });
    expect(repliesSent()[0]!.headers.get("idempotency-key")).toBeTruthy();
    const logged = await db.query.commentLogs.findMany({ where: eq(s.commentLogs.workspace_id, WS) });
    expect(logged).toMatchObject([{ comment_text: "LINK please", author_name: "sample_customer", reply_sent: true, post_id: event.data.post.id, post_title: event.data.post.content, post_url: event.data.post.permalink }]);
  });
  it("sends nothing for a wrong signature, an old timestamp or an unknown account", async () => {
    expect((await deliver(payload(), { secret: `whsec_${Buffer.from("other").toString("base64")}` })).status).toBe(401);
    expect((await deliver(payload(), { age: 400 })).status).toBe(401);
    expect((await deliver(payload({ account: "000000000000000000000000" }))).status).toBe(200);
    await drain();
    expect(repliesSent()).toEqual([]);
    expect(await db.query.commentLogs.findMany({ where: eq(s.commentLogs.workspace_id, WS) })).toEqual([]);
  });
  it.each([
    ["the owner flag", { id: "someone", isOwner: true }],
    ["the account's TikTok id", { id: docs.account.platformUserId }],
  ])("ignores the account's own comment, recognised by %s", async (_, from) => {
    await deliver(payload({ from }));
    await drain();
    expect(repliesSent()).toEqual([]);
  });
  it("does not answer its own reply coming back without the author", async () => {
    await deliver(payload());
    await drain();
    await deliver(payload({ comment: "reply-1", message: "Sent! link", from: {}, parentId: payload().data.object.id }));
    await drain();
    expect(repliesSent()).toHaveLength(1);
  });
  it("does not answer its own reply that returns before the send is recorded", async () => {
    await deliver(payload());
    await drain();
    await db.update(s.outboundDeliveries).set({ platform_message_id: null, status: "sending" }).where(eq(s.outboundDeliveries.workspace_id, WS));
    await rule("echo", { trigger_config: { keywords: [{ value: "sent", match_type: "contains" }] }, priority: 9 });
    await deliver(payload({ comment: "other-id", message: "Sent!", from: {}, parentId: payload().data.object.id }));
    await drain();
    expect(repliesSent()).toHaveLength(1);
  });
  it("gives each video its own reply, whether the rule names the Zernio post or the TikTok video", async () => {
    await db.delete(s.autoReplyRules).where(eq(s.autoReplyRules.workspace_id, WS));
    await rule("first video", {}, "post-a");
    await rule("second video", {}, "video-b");
    await deliver(payload({ comment: "c1", post: { id: "post-a", platformPostId: "video-a" } }));
    await deliver(payload({ comment: "c2", post: { id: "post-b", platformPostId: "video-b" } }));
    await drain();
    expect(repliesSent().map(c => [c.url.includes("c1"), c.body!.text]).sort()).toEqual([[false, "second video"], [true, "first video"]]);
  });
  it("keeps the comment in the workspace that owns the channel now", async () => {
    await db.update(s.channels).set({ status: "disabled", deleted_at: new Date() }).where(eq(s.channels.workspace_id, WS));
    expect((await connect(KEY2)).status).toBe(201);
    await deliver(payload());
    await drain();
    expect(repliesSent()).toEqual([]);
    expect((await db.query.commentLogs.findMany({ where: inArray(s.commentLogs.workspace_id, [WS, WS2]) })).map(c => c.workspace_id)).toEqual([WS2]);
  });
  it("completes a shortened event by reading the comment", async () => {
    const answer = http.getMockImplementation() as typeof fetch;
    const full = payload();
    http.mockImplementation(async (url: string, init: RequestInit = {}) => url.includes("/comments?")
      ? Response.json({ data: [full.data.object], pagination: { nextCursor: null } }) : answer(url, init));
    await deliver({ ...full, dataTruncated: true, data: { ...full.data, object: { id: full.data.object.id, type: "comment" } } });
    await drain();
    expect(repliesSent()).toHaveLength(1);
  });
  it("asks for the shortened comment again when it cannot be read yet", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = http.getMockImplementation() as typeof fetch;
    http.mockImplementation(async (url: string, init: RequestInit = {}) => url.includes("/comments?") ? Response.json({ data: [], pagination: { nextCursor: null } }) : answer(url, init));
    const full = payload();
    expect((await deliver({ ...full, dataTruncated: true, data: { ...full.data, object: { id: full.data.object.id } } })).status).toBe(500);
    await drain();
    expect(await db.query.commentLogs.findMany({ where: eq(s.commentLogs.workspace_id, WS) })).toEqual([]);
  });
  it("keeps a viewer's comment that repeats a reply being sent", async () => {
    await rule("LINK", { priority: 9 });
    await deliver(payload());
    await drain();
    await db.update(s.outboundDeliveries).set({ platform_message_id: null, status: "sending" }).where(eq(s.outboundDeliveries.workspace_id, WS));
    await deliver(payload({ comment: "c2", message: "LINK", from: { id: "viewer-2" }, post: { id: "post-b", platformPostId: "video-b" } }));
    await drain();
    expect(repliesSent()).toHaveLength(2);
  });
  it("never posts a private reply publicly: rules that send a DM do not run on TikTok", async () => {
    await db.delete(s.autoReplyRules).where(eq(s.autoReplyRules.workspace_id, WS));
    await rule("private", { channel_id: null, response_config: { text: "secret offer", reply_mode: "dm" }, priority: 9 });
    await rule("default mode", { channel_id: null, response_config: { text: "secret offer" }, priority: 8, requires_approval: true });
    await deliver(payload());
    await drain();
    expect(repliesSent()).toEqual([]);
    expect(await db.query.pendingApprovals.findMany({ where: eq(s.pendingApprovals.workspace_id, WS) })).toEqual([]);
    await rule("public");
    await deliver(payload({ comment: "c2" }));
    await drain();
    expect(repliesSent().map(c => c.body!.text)).toEqual(["public"]);
  });
  it("asks for a public reply when a rule for a TikTok channel would send a DM", async () => {
    const body = { name: "dm", channel_id: (await channel()).id, trigger_type: "comment_keyword", trigger_config: { keywords: [{ value: "a", match_type: "contains" }] }, response_type: "text", response_config: { text: "secret offer", reply_mode: "dm" } };
    const refused = await api("/rules", { method: "POST", body });
    expect([refused.status, (await refused.text()).includes("Public comment")]).toEqual([422, true]);
  });
  it("answers a database failure with 500 so it is delivered again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db.query.channels, "findMany").mockRejectedValueOnce(new Error("down"));
    expect((await deliver(payload())).status).toBe(500);
  });
  it("sends a manual reply from the inbox and refuses one over TikTok's limit", async () => {
    await deliver(payload({ message: "nothing to match" }));
    await drain();
    const [conversation] = await db.query.conversations.findMany({ where: eq(s.conversations.workspace_id, WS) });
    const send = (text: string) => api(`/conversations/${conversation!.id}/messages`, { method: "POST", body: { text } });
    expect((await send("x".repeat(151))).status).toBe(422);
    expect((await send("Thanks!")).status).toBeLessThan(300);
    await drain();
    expect(repliesSent().map(c => c.body!.text)).toEqual(["Thanks!"]);
  });
  it("refuses a rule reply over TikTok's limit", async () => {
    const body = { name: "long", channel_id: (await channel()).id, trigger_type: "comment_keyword", trigger_config: { keywords: [{ value: "a", match_type: "contains" }] }, response_type: "text",
      response_config: { text: "ok", comment_reply_text: "x".repeat(151), reply_mode: "comment" } };
    const refused = await api("/rules", { method: "POST", body });
    expect([refused.status, (await refused.text()).includes("150 characters")]).toEqual([422, true]);
    const ok = await api("/rules", { method: "POST", body: { ...body, response_config: { comment_reply_text: "x".repeat(150), text: "ok", reply_mode: "comment" } } });
    expect([ok.status, ok.status === 201 ? '' : await ok.clone().text()]).toEqual([201, '']);
    const { data } = await ok.json() as { data: { id: string } };
    expect((await api(`/rules/${data.id}`, { method: "PATCH", body: { response_config: body.response_config } })).status).toBe(422);
  });
});

describe("limits of a reply set on a post", () => {
  it("refuses a TikTok post whose automatic reply is too long", async () => {
    const { createPost } = await import("@/lib/content/service");
    const autoReply = { keywords: [{ value: "a", matchType: "contains" as const }], dmText: "x".repeat(151), version: 1, responseType: "text" as const, replyMode: "comment" as const };
    await expect(createPost({ platform: "tiktok", autoReply }, WS)).rejects.toThrow("150 characters");
    const post = await createPost({ platform: "tiktok", autoReply: { ...autoReply, dmText: "ok" } }, WS);
    // The DM text of a reply that is not public never reaches TikTok, so its length does not matter.
    expect(await createPost({ platform: "tiktok", autoReply: { ...autoReply, replyMode: "dm" } }, WS)).toBeTruthy();
    const { patchPost } = await import("@/lib/content/service");
    await expect(patchPost(post.id, WS, { autoReply })).rejects.toThrow("150 characters");
    expect(await patchPost(post.id, WS, { autoReply: { ...autoReply, dmText: "x".repeat(150) } })).toBeTruthy();
  });
});

describe("channels without comments", () => {
  it("leaves a TikTok channel connected through OAuth as publishing only", async () => {
    const { channelCapabilities } = await import("@/lib/channels/capabilities");
    expect(channelCapabilities({ platform: "tiktok" })).toEqual(channelCapabilities({ platform: "tiktok", metadata: {} }));
    expect(channelCapabilities({ platform: "tiktok" })).not.toContain("comment_reply");
    expect(channelCapabilities({ platform: "tiktok", metadata: { via: "zernio" } })).toEqual(expect.arrayContaining(["publish", "comment_reply", "receive_webhooks"]));
    expect(channelCapabilities({ platform: "tiktok", metadata: { via: "zernio" } })).not.toContain("dm");
  });
});
