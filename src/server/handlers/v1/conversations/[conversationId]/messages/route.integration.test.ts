import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import { createHash } from "crypto";
import { eq, sql } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

// Mock the queue client so we can drive an enqueue failure; the DB is real.
const addJobTx = vi.fn(async (..._args: unknown[]): Promise<void> => {});
const addJob = vi.fn(async (..._args: unknown[]): Promise<void> => {});
vi.mock("@/lib/queue/client", () => ({
  addJob: (...a: unknown[]) => addJob(...a),
  addJobTx: (...a: unknown[]) => addJobTx(...a),
  closeQueue: async () => {},
}));

const TEST_DB = process.env.TEST_DATABASE_URL;
const RAW_KEY = "sk_live_aud21_manual_reply_key_0123456";

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let POST: typeof import("./route").POST;
let GET: typeof import("./route").GET;

const WS = "cccccccc-0000-0000-0000-0000000000e1";
const CH = "cccccccc-0000-0000-0000-0000000000e2";
const CONTACT = "cccccccc-0000-0000-0000-0000000000e3";
const CONV = "cccccccc-0000-0000-0000-0000000000e4";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  ({ POST, GET } = await import("./route"));
  // Conversation messages (read + manual reply) are the PRO contacts-CRM surface.
  await licenseInstance();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  vi.clearAllMocks();
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "M", slug: `m-${WS}` });
  await db.insert(s.channels).values({ id: CH, workspace_id: WS, platform: "facebook", platform_id: "PG-M", token_encrypted: "x", webhook_secret: "s" });
  await db.insert(s.contacts).values({ id: CONTACT, workspace_id: WS });
  await db.insert(s.contactChannels).values({ contact_id: CONTACT, channel_id: CH, platform_sender_id: "PSID-M" });
  await db.insert(s.conversations).values({ id: CONV, workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook", needs_manual_reply: true, last_inbound_at: new Date() });
  await db.insert(s.apiKeys).values({ workspace_id: WS, name: "k", key_hash: createHash("sha256").update(RAW_KEY).digest("hex"), key_prefix: "sk_live_aud21" });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.instanceLicense);
});

const ctx = { params: Promise.resolve({ conversationId: CONV }) };
function postReq(text = "thanks!") {
  return new Request(`http://x/api/v1/conversations/${CONV}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${RAW_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
}
async function flag() {
  const [c] = await db.select().from(s.conversations).where(eq(s.conversations.id, CONV));
  return c.needs_manual_reply;
}

describe("manual reply — clear-flag + enqueue is atomic", () => {
  it("keeps needs_manual_reply set when the enqueue fails (nothing went out)", async () => {
    if (!TEST_DB) return;
    addJobTx.mockRejectedValueOnce(new Error("queue down"));
    await expect(POST(postReq(), ctx)).rejects.toThrow();
    expect(await flag()).toBe(true);
  });

  it("keeps the flag until the queued reply is delivered", async () => {
    if (!TEST_DB) return;
    const res = await POST(postReq(), ctx);
    expect(res.status).toBe(201);
    expect(addJobTx).toHaveBeenCalledTimes(1);
    expect(await flag()).toBe(true);
  });

  // an over-long Idempotency-Key would overflow graphile's 512-char job_key cap and
  // surface as a 500; bound it to a clean 400.
  it("rejects an over-long Idempotency-Key with 400 (not 500)", async () => {
    if (!TEST_DB) return;
    const req = new Request(`http://x/api/v1/conversations/${CONV}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${RAW_KEY}`, "content-type": "application/json", "Idempotency-Key": "k".repeat(1000) },
      body: JSON.stringify({ text: "thanks!" }),
    });
    const res = await POST(req, ctx);
    expect(res.status).toBe(400);
    expect(addJobTx).not.toHaveBeenCalled();
  });

  // clearing the flag must advance last_message_at NOW (the resolution marker), so a
  // stale old-inbound final-retry can't re-raise the flag before the outgoing job runs.
  it("keeps the last activity unchanged while a manual reply is queued", async () => {
    if (!TEST_DB) return;
    const past = new Date("2020-01-01T00:00:00.000Z");
    await db.update(s.conversations).set({ last_message_at: past }).where(eq(s.conversations.id, CONV));
    const res = await POST(postReq(), ctx);
    expect(res.status).toBe(201);
    const [c] = await db.select().from(s.conversations).where(eq(s.conversations.id, CONV));
    expect(c.needs_manual_reply).toBe(true);
    expect(c.last_message_at!.getTime()).toBe(past.getTime());
  });
});

// a non-ISO cursor is a client error (400), not an Invalid Date that throws when the query
// param is serialized (which surfaced as a 500).
describe("messages GET — cursor validation", () => {
  const getReq = (qs: string) =>
    new Request(`http://x/api/v1/conversations/${CONV}/messages${qs}`, { headers: { authorization: `Bearer ${RAW_KEY}` } });

  it("returns a validation error for a non-ISO cursor (not a 500)", async () => {
    if (!TEST_DB) return;
    const res = await GET(getReq("?cursor=garbage"), ctx);
    expect(res.status).toBe(422); // ApiErrors.validationError — a clean client error, not Invalid-Date 500
  });

  it("accepts a valid ISO cursor", async () => {
    if (!TEST_DB) return;
    const res = await GET(getReq(`?cursor=${encodeURIComponent(new Date().toISOString())}`), ctx);
    expect(res.status).toBe(200);
  });
});

// Manual (human) reply is a PRO feature (manual_reply): free relies on rule auto-replies and handles
// a needs-reply in the native app. Runs LAST + re-seeds PRO so it doesn't starve other suites.
describe("manual reply — PRO gate (manual_reply)", () => {
  it("blocks sending a manual reply without a PRO license (402)", async () => {
    if (!TEST_DB) return;
    const { invalidateLicenseCache } = await import("@/lib/license/gate");
    await db.delete(s.instanceLicense);
    invalidateLicenseCache();
    try {
      await expect(POST(postReq(), ctx)).rejects.toMatchObject({ feature: "api_access" });
      const userId = WS.slice(0, -1) + "f";
      await db.insert(s.users).values({ id: userId, email: "manual-session@example.test" }).onConflictDoNothing();
      await db.insert(s.workspaceMembers).values({ workspace_id: WS, user_id: userId });
      const token = await (await import("@/lib/auth")).signSession(userId, WS);
      const request = new Request(postReq(), { headers: { cookie: `session=${token}`, "content-type": "application/json" } });
      const res = await POST(request, ctx);
      expect(res.status).toBe(402);
      expect((await res.json()).error).toMatchObject({ code: "pro_required", details: { feature: "manual_reply" } });
      expect(addJobTx).not.toHaveBeenCalled(); // nothing was sent
    } finally {
      await db.delete(s.users).where(eq(s.users.id, WS.slice(0, -1) + "f"));
      await licenseInstance(); // restore PRO for any later work
      invalidateLicenseCache();
    }
  });
});

describe("manual reply — Meta 24h window closed (Human Agent not approved)", () => {
  const closeWindow = (hoursAgo: number) =>
    db.update(s.conversations).set({ last_inbound_at: new Date(Date.now() - hoursAgo * 3600_000) }).where(eq(s.conversations.id, CONV));

  it.skipIf(!TEST_DB)("422 with a readable message, nothing queued, flag kept", async () => {
    await closeWindow(30);
    const res = await POST(postReq(), ctx);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error.code).toBe("messaging_window_closed");
    expect(body.error.message).toMatch(/24 ?h/i);
    expect(addJobTx).not.toHaveBeenCalled();
    const [row] = await db.select().from(s.conversations).where(eq(s.conversations.id, CONV));
    expect(row.needs_manual_reply).toBe(true);
  });

  it.skipIf(!TEST_DB)("still queues inside the 24h window", async () => {
    await closeWindow(2);
    expect((await POST(postReq(), ctx)).status).toBe(201);
    expect(addJobTx).toHaveBeenCalledTimes(1);
  });
});

for (const platform of ["youtube", "tiktok", "linkedin"] as const) {
  it(`refuses unsupported ${platform} direct messages before enqueue`, async () => {
    await db.update(s.conversations).set({ platform }).where(eq(s.conversations.id, CONV));
    const res = await POST(postReq(), ctx);
    expect(res.status).toBe(422);
    expect(addJobTx).not.toHaveBeenCalled();
    expect(await flag()).toBe(true);
  });
}
it("queues a public reply addressed to the latest comment", async () => {
  await db.update(s.channels).set({ platform: "youtube" }).where(eq(s.channels.id, CH));
  await db.update(s.conversations).set({ platform: "youtube", thread_type: "comment", thread_ref: "video" }).where(eq(s.conversations.id, CONV));
  await db.insert(s.commentLogs).values({ workspace_id: WS, channel_id: CH, conversation_id: CONV, platform_comment_id: "parent-comment", author_id: "PSID-M", comment_text: "Question" });
  expect((await POST(postReq(), ctx)).status).toBe(201);
  expect(addJobTx).toHaveBeenCalledWith(expect.anything(), "outgoing-comment", expect.objectContaining({ commentId: "parent-comment", text: "thanks!", conversationId: CONV }), expect.anything());
  expect(await flag()).toBe(true);
});
it("refuses a comment reply without its parent context", async () => {
  await db.update(s.conversations).set({ platform: "youtube", thread_type: "comment" }).where(eq(s.conversations.id, CONV));
  expect((await POST(postReq(), ctx)).status).toBe(422);
  expect(addJobTx).not.toHaveBeenCalled();
});

it.each(["sent", "failed", "new inbound"])("keeps attention aligned with a public reply: %s", async (outcome) => {
  const { encryptTokens } = await import("@/lib/crypto");
  const { YouTubeProvider } = await import("@/lib/platforms/youtube");
  const { processOutgoingComment } = await import("@/lib/workers/outgoing-comment-worker");
  await db.update(s.channels).set({ platform: "youtube", token_encrypted: encryptTokens({ access_token: "test" }) }).where(eq(s.channels.id, CH));
  await db.update(s.conversations).set({ platform: "youtube", thread_type: "comment", thread_ref: "video" }).where(eq(s.conversations.id, CONV));
  await db.insert(s.commentLogs).values({ workspace_id: WS, channel_id: CH, conversation_id: CONV, platform_comment_id: "delivery-parent", author_id: "PSID-M", comment_text: "Question" });
  expect((await POST(postReq(), ctx)).status).toBe(201);
  const job = addJobTx.mock.calls[0][2] as import("@/lib/queue/types").OutgoingCommentJob;
  const send = vi.spyOn(YouTubeProvider.prototype, "sendComment");
  if (outcome === "failed") send.mockRejectedValueOnce(new Error("Provider unavailable"));
  else send.mockImplementationOnce(async () => {
    if (outcome === "new inbound") await db.update(s.conversations).set({ last_message_at: new Date(Date.parse(job.manualReplyAt!) + 1000) }).where(eq(s.conversations.id, CONV));
    return { platformMessageId: "public-sent" };
  });
  const delivery = processOutgoingComment(job, { job: { id: "481", attempts: 1, max_attempts: 3 }, logger: { info() {}, error() {}, warn() {} } } as unknown as import("graphile-worker").JobHelpers);
  try {
    if (outcome === "failed") await expect(delivery).rejects.toThrow("Provider unavailable"); else await delivery;
    expect(send).toHaveBeenCalledWith(expect.anything(), "delivery-parent", "thanks!", expect.any(String));
    expect(await flag()).toBe(outcome !== "sent");
    const sent = await db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV) });
    expect(sent.map((m) => m.status)).toEqual([outcome === "failed" ? "pending" : "sent"]);
  } finally { send.mockRestore(); }
});

describe("public reply that never goes out", () => {
  const secretError = () => new Error("Comment is gone: access_token=hush-123 rejected");
  const run = async (job: unknown, attempts: number) => {
    const { processOutgoingComment } = await import("@/lib/workers/outgoing-comment-worker");
    const helpers = { job: { id: "483", attempts, max_attempts: 3 }, logger: { info() {}, error() {}, warn() {} } };
    return processOutgoingComment(job as import("@/lib/queue/types").OutgoingCommentJob, helpers as unknown as import("graphile-worker").JobHelpers);
  };
  const thread = () => db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV) });
  async function setup() {
    const { encryptTokens } = await import("@/lib/crypto");
    const { YouTubeProvider } = await import("@/lib/platforms/youtube");
    await db.update(s.channels).set({ platform: "youtube", token_encrypted: encryptTokens({ access_token: "test" }) }).where(eq(s.channels.id, CH));
    await db.update(s.conversations).set({ platform: "youtube", thread_type: "comment", thread_ref: "video" }).where(eq(s.conversations.id, CONV));
    await db.insert(s.commentLogs).values({ workspace_id: WS, channel_id: CH, conversation_id: CONV, platform_comment_id: "refused-parent", author_id: "PSID-M", comment_text: "Question" });
    expect((await POST(postReq(), ctx)).status).toBe(201);
    return { job: addJobTx.mock.calls[0][2] as object, send: vi.spyOn(YouTubeProvider.prototype, "sendComment").mockReset() };
  }
  /** The same key sent again queues the same job: its payload already names the entry. */
  const again = run;

  it.skipIf(!TEST_DB)("stays in the thread as one failed message, then turns into the sent one", async () => {
    const { job, send } = await setup();
    send.mockRejectedValue(secretError());
    for (const n of [1, 2]) await expect(run(job, n)).rejects.toThrow("Comment is gone");
    expect((await thread()).map((m) => m.status)).toEqual(["pending"]);
    await expect(run(job, 3)).rejects.toThrow("Comment is gone");

    const [failed, ...rest] = await thread();
    expect(rest).toHaveLength(0);
    expect(failed).toMatchObject({ direction: "outbound", status: "failed", text: "thanks!", failure_reason: "Comment is gone: access_token=[REDACTED] rejected" });
    expect(await flag()).toBe(true);
    const listed = await (await GET(new Request(`http://x/api/v1/conversations/${CONV}/messages`, { headers: { authorization: `Bearer ${RAW_KEY}` } }), ctx)).json();
    expect(listed.data).toEqual([expect.objectContaining({ id: failed.id, status: "failed", failure_reason: failed.failure_reason })]);

    await expect(again(job, 3)).rejects.toThrow("Comment is gone");
    expect((await thread()).map((m) => [m.id, m.status])).toEqual([[failed.id, "failed"]]);

    send.mockResolvedValue({ platformMessageId: "public-late" });
    await again(job, 1);
    expect((await thread()).map((m) => [m.id, m.status, m.platform_message_id, m.failure_reason])).toEqual([[failed.id, "sent", "public-late", null]]);
    expect(await flag()).toBe(false);
    send.mockRestore();
  });

  it.skipIf(!TEST_DB)("records a platform policy refusal once", async () => {
    const { MessagingPolicyError } = await import("@/lib/platforms/errors");
    const { job, send } = await setup();
    send.mockRejectedValue(new MessagingPolicyError("Replies are closed"));
    await run(job, 1);
    await run(job, 1);
    expect(await thread()).toEqual([expect.objectContaining({ status: "failed", failure_reason: "Replies are closed" })]);
    expect(await flag()).toBe(true);
    send.mockRestore();
  });

  it.skipIf(!TEST_DB)("keeps one entry when the channel is disabled for every try", async () => {
    const { job, send } = await setup();
    await db.update(s.channels).set({ status: "disabled" }).where(eq(s.channels.id, CH));
    await expect(run(job, 3)).rejects.toThrow("disabled");
    await expect(again(job, 3)).rejects.toThrow("disabled");
    expect((await thread()).map((m) => m.status)).toEqual(["failed"]);
    send.mockRestore();
  });

  it.skipIf(!TEST_DB)("adds one sent message when the first try goes out", async () => {
    const { job, send } = await setup();
    send.mockResolvedValue({ platformMessageId: "public-first" });
    await run(job, 1);
    expect((await thread()).map((m) => [m.status, m.platform_message_id])).toEqual([["sent", "public-first"]]);
    send.mockRestore();
  });

  const entries = async () => (await thread()).map((m) => [m.id, m.status, m.platform_message_id, m.failure_reason]);
  const channelStatus = (status: "needs_reauth" | "active") => db.update(s.channels).set({ status }).where(eq(s.channels.id, CH));
  /** Reconnects the channel and runs what the drain queued. */
  const resume = async (attempts = 1) => {
    const { drainChannel } = await import("@/lib/channels/drain");
    await channelStatus("active");
    addJob.mockClear();
    expect((await drainChannel(CH)).enqueued).toBe(1);
    return run(addJob.mock.calls[0][1], attempts);
  };
  const hold = async () => {
    const context = await setup();
    await channelStatus("needs_reauth");
    await run(context.job, 1);
    const [held, ...rest] = await thread();
    expect(rest).toHaveLength(0);
    expect(held).toMatchObject({ direction: "outbound", status: "held", text: "thanks!", failure_reason: null });
    expect(context.send).not.toHaveBeenCalled();
    expect(await flag()).toBe(true);
    return { ...context, id: held.id };
  };

  it.skipIf(!TEST_DB)("shows a reply to a channel awaiting reconnection as held, then sent on that entry", async () => {
    const { job, send, id } = await hold();
    await run(job, 1);
    expect(await entries()).toEqual([[id, "held", null, null]]);
    send.mockResolvedValue({ platformMessageId: "public-resumed" });
    await resume();
    expect(await entries()).toEqual([[id, "sent", "public-resumed", null]]);
    expect(await flag()).toBe(false);
    send.mockRestore();
  });

  it.skipIf(!TEST_DB)("turns the held entry into the failed one when the platform refuses it", async () => {
    const { MessagingPolicyError } = await import("@/lib/platforms/errors");
    const { send, id } = await hold();
    send.mockRejectedValue(new MessagingPolicyError("Replies are closed"));
    await resume();
    expect(await entries()).toEqual([[id, "failed", null, "Replies are closed"]]);
    expect(await flag()).toBe(true);
    send.mockRestore();
  });

  it.skipIf(!TEST_DB)("holds the reply when the token stops working during the send, keeping a failed entry", async () => {
    const { TokenInvalidError } = await import("@/lib/platforms/errors");
    const { job, send } = await setup();
    send.mockRejectedValue(new TokenInvalidError("Reconnect the channel"));
    await run(job, 1);
    const [held, ...rest] = await thread();
    expect(rest).toHaveLength(0);
    expect(held).toMatchObject({ status: "held", text: "thanks!" });
    expect(await flag()).toBe(true);

    await channelStatus("active");
    send.mockRejectedValue(secretError());
    await expect(resume(3)).rejects.toThrow("Comment is gone");
    expect((await entries()).map(([id, status]) => [id, status])).toEqual([[held.id, "failed"]]);

    await channelStatus("needs_reauth");
    await again(job, 1);
    expect(await entries()).toEqual([[held.id, "held", null, null]]);
    send.mockRestore();
  });

  it.skipIf(!TEST_DB)("adds nothing for a held rule reply", async () => {
    const { send } = await setup();
    await channelStatus("needs_reauth");
    await run({ channelId: CH, contactId: CONTACT, conversationId: CONV, workspaceId: WS, commentId: "refused-parent", text: "auto", idempotencyKey: "rule-held" }, 1);
    expect((await thread()).map((m) => [m.status, m.text])).toEqual([["pending", "thanks!"]]);
    send.mockRestore();
  });

  it.skipIf(!TEST_DB)("adds nothing for a failed rule reply", async () => {
    const { send } = await setup();
    send.mockRejectedValue(secretError());
    await expect(run({ channelId: CH, contactId: CONTACT, conversationId: CONV, workspaceId: WS, commentId: "refused-parent", text: "auto", idempotencyKey: "rule-reply" }, 3)).rejects.toThrow("Comment is gone");
    expect((await thread()).map((m) => [m.status, m.text])).toEqual([["pending", "thanks!"]]);
    send.mockRestore();
  });
});

it.each([false, true])("clears delivered DM attention only without newer activity (newer=%s)", async (newer) => {
  const { encryptTokens } = await import("@/lib/crypto");
  const { FacebookProvider } = await import("@/lib/platforms/facebook");
  const { processOutgoingMessage } = await import("@/lib/workers/outgoing-message-worker");
  await db.update(s.channels).set({ token_encrypted: encryptTokens({ access_token: "test" }) }).where(eq(s.channels.id, CH));
  await db.update(s.conversations).set({ last_message_at: new Date() }).where(eq(s.conversations.id, CONV));
  expect((await POST(postReq(), ctx)).status).toBe(201);
  const job = addJobTx.mock.calls[0][2] as import("@/lib/queue/types").OutgoingMessageJob;
  const send = vi.spyOn(FacebookProvider.prototype, "sendMessage").mockImplementationOnce(async () => {
    if (newer) await db.update(s.conversations).set({ last_message_at: new Date(Date.parse(job.manualReplyAt!) + 1000) }).where(eq(s.conversations.id, CONV));
    return { platformMessageId: "dm-sent" };
  });
  try {
    await processOutgoingMessage(job, { job: { id: "482", attempts: 1, max_attempts: 3 }, logger: { info() {}, error() {}, warn() {} } } as unknown as import("graphile-worker").JobHelpers);
    expect(send).toHaveBeenCalledOnce();
    expect(await flag()).toBe(newer);
  } finally { send.mockRestore(); }
});

it("rejects a reply containing a null character before enqueueing it", async () => {
  const res = await POST(postReq("a\u0000b"), ctx);
  expect(res.status).toBe(422);
  expect(addJobTx).not.toHaveBeenCalled();
});

describe.each(["dm", "comment"] as const)("Idempotency-Key reused (%s)", (kind) => {
  const KEY = "order-42";
  const jobKey = `manual-reply:${WS}:${CONV}:${KEY}`;
  const helpers = (attempts: number) =>
    ({ job: { id: "490", attempts, max_attempts: 3 }, logger: { info() {}, error() {}, warn() {} } }) as unknown as import("graphile-worker").JobHelpers;
  const send = (text: string, conversationId = CONV) => {
    const req = postReq(text);
    req.headers.set("Idempotency-Key", KEY);
    return POST(req, { params: Promise.resolve({ conversationId }) });
  };
  const queued = async () => {
    const { rows } = await db.execute(sql`select coalesce(payload#>>'{content,text}', payload->>'text') as text
      from graphile_worker._private_jobs where key like ${`manual-reply:${WS}:%`} order by id`);
    return rows.map((r) => r.text);
  };
  const clearQueue = () =>
    db.execute(sql`select graphile_worker.remove_job(key) from graphile_worker._private_jobs where key like ${`manual-reply:${WS}:%`}`);
  const comment = (conversationId: string) =>
    db.insert(s.commentLogs).values({ workspace_id: WS, channel_id: CH, conversation_id: conversationId, platform_comment_id: `parent-${conversationId}`, author_id: "PSID-M", comment_text: "Question" });

  /** Runs the queued job the way the worker would, then takes it off the queue. */
  async function deliver(fail: boolean) {
    const { rows } = await db.execute(sql`select payload from graphile_worker._private_jobs where key = ${jobKey}`);
    const { FacebookProvider } = await import("@/lib/platforms/facebook");
    const { YouTubeProvider } = await import("@/lib/platforms/youtube");
    const spy = kind === "dm" ? vi.spyOn(FacebookProvider.prototype, "sendMessage") : vi.spyOn(YouTubeProvider.prototype, "sendComment");
    if (fail) spy.mockRejectedValue(new Error("Provider unavailable"));
    else spy.mockResolvedValue({ platformMessageId: "reused-sent" });
    try {
      const run = kind === "dm"
        ? (await import("@/lib/workers/outgoing-message-worker")).processOutgoingMessage(rows[0].payload as import("@/lib/queue/types").OutgoingMessageJob, helpers(3))
        : (await import("@/lib/workers/outgoing-comment-worker")).processOutgoingComment(rows[0].payload as import("@/lib/queue/types").OutgoingCommentJob, helpers(3));
      if (fail) await expect(run).rejects.toThrow("Provider unavailable"); else await run;
      expect(spy).toHaveBeenCalledOnce();
    } finally { spy.mockRestore(); }
    await clearQueue();
  }

  const expectRefused = async (res: Response) => {
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("idempotency_key_reused");
  };

  beforeEach(async () => {
    if (!TEST_DB) return;
    const real = await vi.importActual<typeof import("@/lib/queue/client")>("@/lib/queue/client");
    addJobTx.mockImplementation(real.addJobTx as typeof addJobTx);
    await clearQueue();
    const { encryptTokens } = await import("@/lib/crypto");
    const platform = kind === "dm" ? "facebook" : "youtube";
    await db.update(s.channels).set({ platform, token_encrypted: encryptTokens({ access_token: "test" }) }).where(eq(s.channels.id, CH));
    if (kind === "comment") {
      await db.update(s.conversations).set({ platform, thread_type: "comment", thread_ref: "video" }).where(eq(s.conversations.id, CONV));
      await comment(CONV);
    }
  });
  afterEach(async () => {
    if (!TEST_DB) return;
    addJobTx.mockImplementation(async () => {});
    await clearQueue();
  });

  it.skipIf(!TEST_DB)("refuses new replies after removal without writing or queuing", async () => {
    await db.update(s.channels).set({ deleted_at: new Date() }).where(eq(s.channels.id, CH));
    for (const res of [await POST(postReq(), ctx), await send("new")]) {
      expect(res.status).toBe(422);
      expect((await res.json()).error).toMatchObject({ code: "reply_unavailable", message: "This channel was removed. Connect it again to reply." });
    }
    expect(await db.select().from(s.messages).where(eq(s.messages.conversation_id, CONV))).toHaveLength(0);
    expect(addJobTx).not.toHaveBeenCalled();
    expect(await queued()).toEqual([]);
  });

  it.skipIf(!TEST_DB)("recognizes a reply accepted before removal", async () => {
    expect((await send("first")).status).toBe(201);
    await db.update(s.channels).set({ deleted_at: new Date() }).where(eq(s.channels.id, CH));
    expect((await send("first")).status).toBe(201);
    await expectRefused(await send("other"));
    expect(await queued()).toEqual(["first"]);
    expect(await db.select().from(s.messages).where(eq(s.messages.conversation_id, CONV))).toHaveLength(1);
  });

  it.skipIf(!TEST_DB)("refuses other text while the first is queued, and keeps the first", async () => {
    expect((await send("first")).status).toBe(201);
    await expectRefused(await send("second"));
    expect(await queued()).toEqual(["first"]);
  });

  it.skipIf(!TEST_DB).each([["sent", false], ["failed", true]])("refuses other text after the first was %s", async (_, fail) => {
    expect((await send("first")).status).toBe(201);
    await deliver(fail);
    await expectRefused(await send("second"));
    expect(await queued()).toEqual([]);
  });

  it.skipIf(!TEST_DB)("accepts exactly one of two parallel requests with different text", async () => {
    const results = await Promise.all([send("first"), send("second")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    expect(await queued()).toEqual([results[0].status === 201 ? "first" : "second"]);
  });

  it.skipIf(!TEST_DB)("repeats the first result for the same text, sending once", async () => {
    const repeats = await Promise.all([send("first"), send(" first ")]);
    expect(repeats.map((r) => r.status)).toEqual([201, 201]);
    expect(await queued()).toEqual(["first"]);
    await deliver(false);
    const again = await send("first");
    expect([again.status, (await again.json()).data]).toEqual([201, { queued: true }]);
  });

  it.skipIf(!TEST_DB)("retries a failed reply with the same text on one entry", async () => {
    expect((await send("first")).status).toBe(201);
    await deliver(true);
    expect((await send("first")).status).toBe(201);
    expect(await queued()).toEqual(["first"]);
  });

  it.skipIf(!TEST_DB)("keeps the key scoped to one conversation", async () => {
    const other = CONV.slice(0, -1) + "9";
    await db.insert(s.conversations).values({
      id: other, workspace_id: WS, channel_id: CH, contact_id: CONTACT, last_inbound_at: new Date(), thread_ref: "other",
      platform: kind === "dm" ? "facebook" : "youtube", ...(kind === "comment" ? { thread_type: "comment" as const } : {}),
    });
    if (kind === "comment") await comment(other);
    expect((await send("first")).status).toBe(201);
    expect((await send("second", other)).status).toBe(201);
    expect(await queued()).toEqual(["first", "second"]);
  });
});

describe("manual reply — in the thread from the moment it is queued", () => {
  const helpers = (attempts = 1) => ({ job: { id: "490", attempts, max_attempts: 3 }, logger: { info() {}, error() {}, warn() {} } }) as unknown as import("graphile-worker").JobHelpers;
  const thread = () => db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV), orderBy: s.messages.created_at });
  const entries = async () => (await thread()).map((m) => [m.id, m.status]);
  const keyed = (key: string, text = "thanks!") => {
    const req = postReq(text);
    req.headers.set("Idempotency-Key", key);
    return POST(req, ctx);
  };
  const jobs = async () => (await db.execute<{ payload: Record<string, unknown> }>(sql`select payload from graphile_worker._private_jobs order by id`)).rows.map((r) => r.payload);
  const dropJobs = () => db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  type DmJob = import("@/lib/queue/types").OutgoingMessageJob;
  const deliver = async (payload: unknown, attempts = 1) =>
    (await import("@/lib/workers/outgoing-message-worker")).processOutgoingMessage(payload as DmJob, helpers(attempts));

  async function facebook() {
    const { encryptTokens } = await import("@/lib/crypto");
    const { FacebookProvider } = await import("@/lib/platforms/facebook");
    await db.update(s.channels).set({ token_encrypted: encryptTokens({ access_token: "test" }) }).where(eq(s.channels.id, CH));
    return vi.spyOn(FacebookProvider.prototype, "sendMessage").mockReset().mockResolvedValue({ platformMessageId: "dm-out" });
  }
  /** Queue into the real graphile tables, so a repeated key meets the job it already queued. */
  async function realQueue() {
    const actual = await vi.importActual<typeof import("@/lib/queue/client")>("@/lib/queue/client");
    addJobTx.mockImplementation((...a: unknown[]) => actual.addJobTx(...(a as Parameters<typeof actual.addJobTx>)));
    await dropJobs();
  }
  afterEach(async () => {
    addJobTx.mockReset();
    vi.restoreAllMocks();
    await dropJobs();
  });

  it.skipIf(!TEST_DB)("stores a DM reply as pending with its job, then marks that entry sent", async () => {
    const send = await facebook();
    expect((await POST(postReq(), ctx)).status).toBe(201);
    const [entry, ...rest] = await thread();
    expect(rest).toHaveLength(0);
    expect(entry).toMatchObject({ direction: "outbound", status: "pending", text: "thanks!" });
    expect(addJobTx.mock.calls[0][2]).toMatchObject({ heldMessageId: entry.id });
    const [conv] = await db.select().from(s.conversations).where(eq(s.conversations.id, CONV));
    expect([conv.needs_manual_reply, conv.last_message_preview]).toEqual([true, null]);
    const listed = await (await GET(new Request(`http://x/api/v1/conversations/${CONV}/messages`, { headers: { authorization: `Bearer ${RAW_KEY}` } }), ctx)).json();
    expect(listed.data).toEqual([expect.objectContaining({ id: entry.id, status: "pending" })]);
    await deliver(addJobTx.mock.calls[0][2]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await entries()).toEqual([[entry.id, "sent"]]);
    expect(await flag()).toBe(false);
  });

  it.skipIf(!TEST_DB)("stores a public reply as pending with its job", async () => {
    await db.update(s.channels).set({ platform: "youtube" }).where(eq(s.channels.id, CH));
    await db.update(s.conversations).set({ platform: "youtube", thread_type: "comment", thread_ref: "video" }).where(eq(s.conversations.id, CONV));
    await db.insert(s.commentLogs).values({ workspace_id: WS, channel_id: CH, conversation_id: CONV, platform_comment_id: "pending-parent", author_id: "PSID-M", comment_text: "Question" });
    expect((await POST(postReq(), ctx)).status).toBe(201);
    const [entry, ...rest] = await thread();
    expect(rest).toHaveLength(0);
    expect(entry).toMatchObject({ direction: "outbound", status: "pending", text: "thanks!" });
    expect(addJobTx.mock.calls[0][2]).toMatchObject({ heldMessageId: entry.id });
  });

  it.skipIf(!TEST_DB)("leaves no entry when the job cannot be queued", async () => {
    addJobTx.mockRejectedValueOnce(new Error("queue down"));
    await expect(POST(postReq(), ctx)).rejects.toThrow("queue down");
    expect(await thread()).toHaveLength(0);
  });

  it.skipIf(!TEST_DB)("uses one entry for parallel requests with the same key", async () => {
    await realQueue();
    const results = await Promise.all(Array.from({ length: 5 }, () => keyed("parallel")));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    const [entry, ...rest] = await thread();
    expect(rest).toHaveLength(0);
    expect((await jobs()).map((p) => p.heldMessageId)).toEqual([entry.id]);
  });

  it.skipIf(!TEST_DB)("keeps that entry while the job waits, runs and after it is sent", async () => {
    await realQueue();
    const send = await facebook();
    await keyed("repeat");
    const [[id]] = await entries();
    const [first] = await jobs();
    await keyed("repeat");
    expect(await entries()).toEqual([[id, "pending"]]);
    await db.execute(sql`update graphile_worker._private_jobs set locked_at = now(), locked_by = 'w'`);
    await keyed("repeat");
    await keyed("repeat");
    expect(await entries()).toEqual([[id, "pending"]]);
    expect((await jobs()).map((p) => p.heldMessageId)).toEqual([id, id]);
    await deliver(first);
    await dropJobs();
    await keyed("repeat");
    expect(await entries()).toEqual([[id, "sent"]]);
    await deliver((await jobs())[0]);
    expect(await entries()).toEqual([[id, "sent"]]);
    expect(send).toHaveBeenCalledTimes(1);
    const other = await keyed("repeat", "something else");
    expect(other.status).toBe(422);
    expect(await entries()).toEqual([[id, "sent"]]);
  });

  it.skipIf(!TEST_DB)("keeps that entry after a hold", async () => {
    await realQueue();
    await facebook();
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await keyed("held");
    const [[id]] = await entries();
    await deliver((await jobs())[0]);
    await dropJobs();
    await keyed("held");
    expect(await entries()).toEqual([[id, "held"]]);
    expect((await jobs()).map((p) => p.heldMessageId)).toEqual([id]);
  });

  it.skipIf(!TEST_DB).each(["disabled", "removed"])("fails that entry when the channel is %s after queueing, and a repeat reuses it", async (gone) => {
    await realQueue();
    await keyed("gone");
    const [[id]] = await entries();
    await db.update(s.channels).set(gone === "removed" ? { deleted_at: new Date(), status: "disabled", token_encrypted: "" } : { status: "disabled" }).where(eq(s.channels.id, CH));
    await expect(deliver((await jobs())[0], 3)).rejects.toThrow("disabled");
    expect(await entries()).toEqual([[id, "failed"]]);
    await dropJobs();
    await keyed("gone");
    expect(await entries()).toEqual([[id, "failed"]]);
  });

  it.skipIf(!TEST_DB)("stays pending through a retry and fails when the last try breaks before sending", async () => {
    await facebook();
    await POST(postReq(), ctx);
    const [[id]] = await entries();
    const job = addJobTx.mock.calls[0][2];
    vi.spyOn(db.query.conversations, "findFirst").mockRejectedValueOnce(new Error("Could not load conversation"));
    await expect(deliver(job, 1)).rejects.toThrow("Could not load");
    expect(await entries()).toEqual([[id, "pending"]]);
    vi.spyOn(db.query.conversations, "findFirst").mockRejectedValueOnce(new Error("Could not load conversation"));
    await expect(deliver(job, 3)).rejects.toThrow("Could not load");
    expect((await thread()).map((m) => [m.id, m.status, m.failure_reason])).toEqual([[id, "failed", "Could not load conversation"]]);
  });

  it.skipIf(!TEST_DB)("shows an interrupted send as Delivery unknown on the same entry", async () => {
    const send = await facebook();
    await POST(postReq(), ctx);
    const [[id]] = await entries();
    const job = addJobTx.mock.calls[0][2] as DmJob;
    await db.insert(s.outboundDeliveries).values({ delivery_key: job.idempotencyKey!, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sending", payload: { ...job, claimJobId: "490" } });
    await deliver(job, 2);
    expect(send).not.toHaveBeenCalled();
    expect(await entries()).toEqual([[id, "pending"]]);
    const [row] = await db.select().from(s.outboundDeliveries).where(eq(s.outboundDeliveries.delivery_key, job.idempotencyKey!));
    expect(row.status).toBe("unknown");
  });

  it.skipIf(!TEST_DB)("finishes an entry whose refusal was recorded just before the worker stopped", async () => {
    await facebook();
    await POST(postReq(), ctx);
    const [[id]] = await entries();
    const job = addJobTx.mock.calls[0][2] as DmJob;
    await db.insert(s.outboundDeliveries).values({ delivery_key: job.idempotencyKey!, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "expired", last_error: "Window closed", payload: job });
    await deliver(job, 2);
    expect((await thread()).map((m) => [m.id, m.status, m.failure_reason])).toEqual([[id, "failed", "Window closed"]]);
  });

  it.skipIf(!TEST_DB)("finishes a job queued without an entry as one sent message", async () => {
    await facebook();
    await deliver({ channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: "PSID-M", content: { text: "old" }, isManual: true, idempotencyKey: "queued-before" });
    expect((await thread()).map((m) => [m.status, m.text])).toEqual([["sent", "old"]]);
  });

  it.skipIf(!TEST_DB)("labels a pending reply as Sending, in chat and email threads", async () => {
    const { renderMessages } = await import("@/server/routes/dashboard");
    const item = { kind: "message" as const, id: "m", direction: "outbound" as const, text: "hi", attachments: null, quickReplyPayload: null, postbackPayload: null, createdAt: new Date(), deliveredAt: null, readAt: null, failureReason: null };
    for (const type of ["dm", "email"] as const) {
      expect(String(renderMessages([{ ...item, status: "pending" }], type))).toContain("Sending…");
      expect(String(renderMessages([{ ...item, status: "failed", failureReason: "Nope" }], type))).toContain("Not delivered");
    }
  });
});
