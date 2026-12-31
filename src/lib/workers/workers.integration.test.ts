import xDocs from "../../../tests/fixtures/provider-docs/publish-responses.json";
import recordedWebhook from "../../../tests/fixtures/webhook-consumer.json";
import { onTestFinished, describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { createHash } from "crypto";
import { drainQueue, settledJobs } from "../../../tests/helpers/drain-queue";

// Mock the network/crypto boundary; the DB is real.
const provider = {
  requiresTokenRefresh: vi.fn(() => false),
  refreshBufferSeconds: vi.fn(() => 0),
  sendMessage: vi.fn(async () => ({ platformMessageId: "PMID-1" })),
  sendComment: vi.fn(async () => ({ platformMessageId: "CMT-PMID" })),
  commentOnPost: vi.fn(async () => ({ platformMessageId: "FIRST-PMID" })),
  sendPrivateReply: vi.fn<import("@/lib/platforms/facebook").FacebookProvider["sendPrivateReply"]>(async () => ({ platformMessageId: "PR-PMID" })),
  checkFollowsBusiness: vi.fn(async () => true),
  getPostUrl: vi.fn(async (_t: unknown, postId: string) => `https://www.instagram.com/reel/${postId}/`),
  getUserProfile: vi.fn(async () => ({ name: "Jan Testowy", profilePicture: "https://x/a.jpg" })),
  refreshToken: vi.fn(async (t: unknown) => t),
};
vi.mock("@/lib/platforms/registry", async (orig) => {
  const actual = await orig<typeof import("@/lib/platforms/registry")>();
  // The API routes ask a provider what its platform can do; that part stays real.
  const inbound = { inboundCapabilities: () => actual.getProvider("facebook").inboundCapabilities() };
  return { ...actual, getProvider: () => Object.assign(provider, inbound) };
});
// decryptTokens is a vi.fn so a test can make it throw (a corrupt token / rotated key); the
// channel-token wrapper that the workers use is NOT mocked, so it maps that throw to a re-auth.
const decryptTokens = vi.fn(() => ({ access_token: "x" }));
vi.mock("@/lib/crypto", () => ({ decryptTokens, encryptTokens: () => "enc", encryptString: () => "enc", decryptString: (s: string) => s }));
const health = { markChannelNeedsReauth: vi.fn<typeof import("@/lib/channels/health").markChannelNeedsReauth>(async () => {}), markChannelHealthy: vi.fn(async () => {}) };
vi.mock("@/lib/channels/health", () => health);
// dispatchAlert delivers via safeFetchWebhook (node:http(s) pinned connector — NOT globalThis.fetch),
// so the alert-trigger block below captures the POSTs through this primitive, not a global fetch stub.
const { safeFetchWebhookMock } = vi.hoisted(() => ({ safeFetchWebhookMock: vi.fn() }));
vi.mock("@/lib/webhooks/safe-target", async (orig) => {
  const actual = await orig<typeof import("@/lib/webhooks/safe-target")>();
  return { ...actual, safeFetchWebhook: safeFetchWebhookMock };
});

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let w: {
  processIncomingMessage: typeof import("./incoming-message-worker").processIncomingMessage;
  processIncomingComment: typeof import("./incoming-comment-worker").processIncomingComment;
  processIncomingReaction: typeof import("./incoming-reaction-worker").processIncomingReaction;
  processOutgoingMessage: typeof import("./outgoing-message-worker").processOutgoingMessage;
  processOutgoingComment: typeof import("./outgoing-comment-worker").processOutgoingComment;
  processOutgoingFirstComment: typeof import("./outgoing-first-comment-worker").processOutgoingFirstComment;
  processOutgoingPrivateReply: typeof import("./outgoing-private-reply-worker").processOutgoingPrivateReply;
  processFollowGate: typeof import("./follow-gate-worker").processFollowGate;
  processSequenceStep: typeof import("./sequence-step-worker").processSequenceStep;
  processTokenRefresh: typeof import("./token-refresh-worker").processTokenRefresh;
  processIncomingEcho: typeof import("./incoming-echo-worker").processIncomingEcho;
  processIncomingReceipt: typeof import("./incoming-receipt-worker").processIncomingReceipt;
};
let TokenInvalidError: typeof import("@/lib/platforms/errors").TokenInvalidError;
let MessagingPolicyError: typeof import("@/lib/platforms/errors").MessagingPolicyError;
let RateLimitError: typeof import("@/lib/platforms/errors").RateLimitError;
let closeQueue: typeof import("@/lib/queue/client").closeQueue;

const WS = "eeeeeeee-0000-0000-0000-0000000000f1";
const CH = "eeeeeeee-0000-0000-0000-0000000000f2";
const CONTACT = "eeeeeeee-0000-0000-0000-0000000000f3";
const CONV = "eeeeeeee-0000-0000-0000-0000000000f4";
const PAGE = "PAGE-W";
const PSID = "PSID-W";
const helpers = { logger: { info: () => {} }, job: { id: "job-test" } } as never;

async function useRealReauth() {
  const real = await vi.importActual<typeof import("@/lib/channels/health")>("@/lib/channels/health");
  health.markChannelNeedsReauth.mockImplementationOnce(real.markChannelNeedsReauth);
}

async function jobCount(task: string) {
  const r = await db.execute(sql`select count(*)::int as n from graphile_worker.jobs where task_identifier = ${task}`);
  return Number((r.rows[0] as { n: number }).n);
}

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.META_HUMAN_AGENT_APPROVED = "true"; // the HUMAN_AGENT-tag tests below assume Meta approved it
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  w = {
    processIncomingMessage: (await import("./incoming-message-worker")).processIncomingMessage,
    processIncomingComment: (await import("./incoming-comment-worker")).processIncomingComment,
    processIncomingReaction: (await import("./incoming-reaction-worker")).processIncomingReaction,
    processOutgoingMessage: (await import("./outgoing-message-worker")).processOutgoingMessage,
    processOutgoingComment: (await import("./outgoing-comment-worker")).processOutgoingComment,
    processOutgoingFirstComment: (await import("./outgoing-first-comment-worker")).processOutgoingFirstComment,
    processOutgoingPrivateReply: (await import("./outgoing-private-reply-worker")).processOutgoingPrivateReply,
    processFollowGate: (await import("./follow-gate-worker")).processFollowGate,
    processSequenceStep: (await import("./sequence-step-worker")).processSequenceStep,
    processTokenRefresh: (await import("./token-refresh-worker")).processTokenRefresh,
    processIncomingEcho: (await import("./incoming-echo-worker")).processIncomingEcho,
    processIncomingReceipt: (await import("./incoming-receipt-worker")).processIncomingReceipt,
  };
  ({ TokenInvalidError, MessagingPolicyError, RateLimitError } = await import("@/lib/platforms/errors"));
  ({ closeQueue } = await import("@/lib/queue/client"));
});

beforeEach(async () => {
  if (!TEST_DB) return;
  vi.clearAllMocks();
  decryptTokens.mockReturnValue({ access_token: "x" });
  provider.requiresTokenRefresh.mockReturnValue(false);
  provider.sendMessage.mockResolvedValue({ platformMessageId: "PMID-1" });
  provider.refreshToken.mockImplementation(async (t: unknown) => t);
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  // The webhook_events log is a shared store (channel_id is SET NULL, not cascade); clear it so
  // event keys / dedup claims don't survive into a re-run of this suite. (Outbound delivery rows
  // are cleared by the workspace cascade below.)
  await db.delete(s.webhookEvents);
  // sequence_enrollments.channel_id has no cascade — remove before the workspace.
  await db.delete(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.channel_id, CH));
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "W", slug: `w-${WS}` });
  await db.insert(s.channels).values({
    id: CH, workspace_id: WS, platform: "facebook", platform_id: PAGE, token_encrypted: "x", webhook_secret: "s", status: "active",
  });
  await db.insert(s.contacts).values({ id: CONTACT, workspace_id: WS });
  await db.insert(s.contactChannels).values({ contact_id: CONTACT, channel_id: CH, platform_sender_id: PSID });
  await db.insert(s.conversations).values({ id: CONV, workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook", status: "open" });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.delete(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.channel_id, CH));
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  if (closeQueue) await closeQueue();
});

const ts = () => Math.floor(Date.now() / 1000);

describe("incoming-message worker (real Postgres)", () => {
  it("stores an inbound message for a new sender and dedups by mid", async () => {
    if (!TEST_DB) return;
    const job = { platform: "facebook", pageId: PAGE, senderId: "NEW-PSID", recipientId: PAGE, mid: "mid-w1", text: "hi", timestamp: ts() };
    await w.processIncomingMessage(job, helpers);
    await w.processIncomingMessage(job, helpers); // dedup
    const msgs = await db.select().from(s.messages).where(eq(s.messages.platform_message_id, "mid-w1"));
    expect(msgs.length).toBe(1);
    expect(msgs[0].direction).toBe("inbound");
  });

  const inbound = (mid: string, timestamp: number) =>
    ({ platform: "facebook", pageId: PAGE, senderId: PSID, recipientId: PAGE, mid, text: mid, timestamp });
  const thread = () => db.select().from(s.messages).where(eq(s.messages.conversation_id, CONV)).orderBy(s.messages.created_at);

  it("records a message processed late at the time it was sent; a redelivery keeps it", async () => {
    if (!TEST_DB) return;
    const sent = ts() - 45;
    await w.processIncomingMessage(inbound("late", sent), helpers);
    await w.processIncomingMessage(inbound("late", sent), helpers);
    const rows = await thread();
    expect(rows.map((m) => m.created_at.getTime())).toEqual([sent * 1000]);
    const conv = await db.query.conversations.findFirst({ where: eq(s.conversations.id, CONV), columns: { last_inbound_at: true } });
    expect(conv?.last_inbound_at?.getTime()).toBe(sent * 1000);
  });

  it("records a promptly processed message at the database time, so a quick reply follows it", async () => {
    if (!TEST_DB) return;
    const sent = ts() - 2;
    await w.processIncomingMessage(inbound("prompt", sent), helpers);
    await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "reply" });
    const rows = await thread();
    expect(rows.map((m) => m.text)).toEqual(["prompt", "reply"]);
    expect(rows[0]!.created_at.getTime()).toBeGreaterThan(sent * 1000 + 1000);
  });

  it("records a message with an implausible timestamp at the database time", async () => {
    if (!TEST_DB) return;
    await w.processIncomingMessage(inbound("absurd", 1), helpers);
    const [row] = await thread();
    expect(Math.abs(row!.created_at.getTime() - Date.now())).toBeLessThan(30_000);
  });

  it("gives late messages from the same second distinct, ascending times", async () => {
    if (!TEST_DB) return;
    const sent = ts() - 45;
    for (const mid of ["one", "two", "three"]) await w.processIncomingMessage(inbound(mid, sent), helpers);
    await Promise.all(["four", "five"].map((mid) => w.processIncomingMessage(inbound(mid, sent), helpers)));
    const rows = await thread();
    expect(rows.slice(0, 3).map((m) => m.text)).toEqual(["one", "two", "three"]);
    expect(rows.map((m) => m.created_at.getTime() - sent * 1000)).toEqual([0, 1, 2, 3, 4]);
  });

  // a new inbound message's counters (unread_count, last_inbound_at, status:open) now commit
  // ATOMICALLY with the message insert, so a crash between can't permanently skip them. Here we verify
  // they're applied for a new DM (last_inbound_at is the drain's 24h-window anchor) and that a
  // redelivery doesn't double-count (preserved — the insert conflicts inside the tx).
  it("applies unread_count + last_inbound_at atomically for a new DM; a redelivery doesn't double them", async () => {
    if (!TEST_DB) return;
    const job = { platform: "facebook", pageId: PAGE, senderId: "t167-SENDER", recipientId: PAGE, mid: "mid-167", text: "hi", timestamp: ts() };
    await w.processIncomingMessage(job, helpers);
    const cc = await db.query.contactChannels.findFirst({
      where: and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, "t167-SENDER")),
      columns: { contact_id: true },
    });
    const conv = () => db.query.conversations.findFirst({
      where: and(eq(s.conversations.channel_id, CH), eq(s.conversations.contact_id, cc!.contact_id)),
      columns: { unread_count: true, last_inbound_at: true, status: true },
    });
    const c1 = await conv();
    expect(c1?.unread_count).toBe(1);
    expect(c1?.last_inbound_at).not.toBeNull(); // drain 24h-window anchor — must not be skipped
    expect(c1?.status).toBe("open");
    await w.processIncomingMessage(job, helpers); // redelivery
    expect((await conv())?.unread_count).toBe(1);
  });

  it("resolves a new contact's Meta profile name/avatar (inbox shows a nick, not the PSID)", async () => {
    if (!TEST_DB) return;
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "profile-SENDER", recipientId: PAGE, mid: "mid-prof", text: "hi", timestamp: ts() }, helpers);
    const cc = await db.query.contactChannels.findFirst({
      where: and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, "profile-SENDER")),
      columns: { contact_id: true },
    });
    const contact = await db.query.contacts.findFirst({ where: eq(s.contacts.id, cc!.contact_id), columns: { display_name: true, avatar_url: true } });
    expect(provider.getUserProfile).toHaveBeenCalled();
    expect(contact?.display_name).toBe("Jan Testowy");
    expect(contact?.avatar_url).toBe("https://x/a.jpg");
  });

  it("deduplicates per conversation, not globally — the same id in two conversations is stored once each", async () => {
    if (!TEST_DB) return;
    // Two different senders on the same page resolve to two different
    // conversations. A message id only deduplicates within its own conversation,
    // so a shared id must not let one conversation suppress another's message.
    const SHARED = "shared-message-id";
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "SENDER-A", recipientId: PAGE, mid: SHARED, text: "a", timestamp: ts() }, helpers);
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "SENDER-B", recipientId: PAGE, mid: SHARED, text: "b", timestamp: ts() }, helpers);
    const msgs = await db.select().from(s.messages).where(eq(s.messages.platform_message_id, SHARED));
    expect(msgs.length).toBe(2);
  });

  it("skips when no channel matches the page", async () => {
    if (!TEST_DB) return;
    await expect(
      w.processIncomingMessage({ platform: "facebook", pageId: "NOPE", senderId: "x", recipientId: "y", mid: "m", text: "t", timestamp: ts() }, helpers),
    ).resolves.toBeUndefined();
  });

  // the DM path's contact find-or-create must be race-hardened like the shared resolver
  //: two parallel first DMs from a NEW sender converge on ONE contact, with neither job
  // failing on a 23505 (which previously dead-lettered the loser + forced a retry).
  it("two concurrent first DMs from a new sender create exactly one contact, no failure", async () => {
    if (!TEST_DB) return;
    const SENDER = "DM-RACE-SENDER";
    await Promise.all([
      w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: SENDER, recipientId: PAGE, mid: "dm-race-1", text: "hi", timestamp: ts() }, helpers),
      w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: SENDER, recipientId: PAGE, mid: "dm-race-2", text: "yo", timestamp: ts() }, helpers),
    ]);
    const links = await db.select().from(s.contactChannels).where(and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, SENDER)));
    expect(links.length).toBe(1);
    // Both messages still landed (different mids), proving neither job aborted on the race.
    const msgs = await db.select().from(s.messages).where(eq(s.messages.platform_message_id, "dm-race-1"));
    const msgs2 = await db.select().from(s.messages).where(eq(s.messages.platform_message_id, "dm-race-2"));
    expect(msgs.length).toBe(1);
    expect(msgs2.length).toBe(1);
  });

  it("updates conversation activity for two messages recorded together", async () => {
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "ACTIVITY-SENDER", recipientId: PAGE, mid: "activity-seed", text: "hi", timestamp: ts() }, helpers);
    const seeded = (await db.query.messages.findFirst({ where: eq(s.messages.platform_message_id, "activity-seed") }))!;
    const conversation = { id: seeded.conversation_id };
    const { updateConversation } = await import("@/lib/conversations/update");
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const results = await Promise.allSettled(["one", "two"].map(mid => db.transaction(async tx => {
      await tx.insert(s.messages).values({ conversation_id: conversation.id, direction: "inbound", platform_message_id: mid, text: mid });
      if (++arrived === 2) release();
      await gate;
      return updateConversation(tx, WS, conversation.id, { last_message_preview: mid });
    })));
    expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await db.query.messages.findMany({ where: eq(s.messages.conversation_id, conversation.id) })).toHaveLength(3);
  });

  it("retries a DM rule whose first reply enqueue failed — not lost to the message dedup", async () => {
    if (!TEST_DB) return;
    await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "DM", trigger_type: "default", is_active: true, cooldown_seconds: 0,
      trigger_config: {}, response_type: "text", response_config: { text: "hi back" },
    });
    const qc = await import("@/lib/queue/client");
    const spy = vi.spyOn(qc, "addJobTx").mockRejectedValueOnce(new Error("enqueue down"));
    try {
      const job = { platform: "facebook", pageId: PAGE, senderId: "DM-RETRY", recipientId: PAGE, mid: "mid-dmretry", text: "hello", timestamp: ts() };
      // First delivery: message is stored, then the reply enqueue fails. The worker must
      // surface the error (retry) instead of swallowing it behind the committed message.
      await expect(w.processIncomingMessage(job, helpers)).rejects.toThrow();
      expect(await jobCount("outgoing-message")).toBe(0);
      // Retry: the message is already stored (deduped), but the rule must still fire once.
      await w.processIncomingMessage(job, helpers);
      expect(await jobCount("outgoing-message")).toBe(1);
      // Redelivery after success: no duplicate reply.
      await w.processIncomingMessage(job, helpers);
      expect(await jobCount("outgoing-message")).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  // a permanently-lost DM auto-reply must surface to the operator.
  const helpersJob = (attempts: number, max_attempts: number) =>
    ({ logger: { info: () => {} }, job: { attempts, max_attempts } } as never);
  async function convFlag(sender: string) {
    const [cc] = await db.select().from(s.contactChannels).where(eq(s.contactChannels.platform_sender_id, sender));
    const [conv] = await db.select().from(s.conversations).where(eq(s.conversations.contact_id, cc.contact_id));
    return conv.needs_manual_reply;
  }
  async function seedDefaultDmRule() {
    await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "DM", trigger_type: "default", is_active: true, cooldown_seconds: 0,
      trigger_config: {}, response_type: "text", response_config: { text: "hi" },
    });
  }

  it("flags the conversation for manual reply when a DM auto-reply fails on its final attempt", async () => {
    if (!TEST_DB) return;
    await seedDefaultDmRule();
    const qc = await import("@/lib/queue/client");
    // Fail the reply enqueue, but stay transparent to the contact.created fan-out (WHOUT1: emitting
    // an event now enqueues event-dispatch via addJobTx — that must not be the failure under test).
    const spy = vi.spyOn(qc, "addJobTx").mockImplementation(async (_tx, task) => {
      if (task !== "event-dispatch") throw new Error("permanent");
    });
    try {
      const job = { platform: "facebook", pageId: PAGE, senderId: "DM-LAST", recipientId: PAGE, mid: "mid-last", text: "hello", timestamp: ts() };
      await expect(w.processIncomingMessage(job, helpersJob(3, 3))).rejects.toThrow();
      expect(await convFlag("DM-LAST")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not flag the conversation on a non-final failed attempt (still retrying)", async () => {
    if (!TEST_DB) return;
    await seedDefaultDmRule();
    const qc = await import("@/lib/queue/client");
    const spy = vi.spyOn(qc, "addJobTx").mockImplementation(async (_tx, task) => {
      if (task !== "event-dispatch") throw new Error("transient"); // transparent to the contact.created fan-out
    });
    try {
      const job = { platform: "facebook", pageId: PAGE, senderId: "DM-MID", recipientId: PAGE, mid: "mid-mid", text: "hello", timestamp: ts() };
      await expect(w.processIncomingMessage(job, helpersJob(1, 3))).rejects.toThrow();
      expect(await convFlag("DM-MID")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("leaves the manual-reply flag false when a transient DM failure then succeeds on retry", async () => {
    if (!TEST_DB) return;
    await seedDefaultDmRule();
    const qc = await import("@/lib/queue/client");
    const spy = vi.spyOn(qc, "addJobTx").mockRejectedValueOnce(new Error("transient"));
    try {
      const job = { platform: "facebook", pageId: PAGE, senderId: "DM-OK", recipientId: PAGE, mid: "mid-ok", text: "hello", timestamp: ts() };
      await expect(w.processIncomingMessage(job, helpersJob(1, 3))).rejects.toThrow(); // attempt 1 fails
      await w.processIncomingMessage(job, helpersJob(2, 3)); // attempt 2 succeeds
      expect(await jobCount("outgoing-message")).toBe(1);
      expect(await convFlag("DM-OK")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  // a no-match / paused event is terminally claimed, so a later redelivery
  // (after a rule is added or after unpause) does not produce a late reply to an old event.
  it("a no-match DM is terminally claimed — adding a rule then redelivering does not reply late", async () => {
    if (!TEST_DB) return;
    const job = { platform: "facebook", pageId: PAGE, senderId: "t17-NM", recipientId: PAGE, mid: "mid-nm", text: "hello", timestamp: ts() };
    await w.processIncomingMessage(job, helpers); // no rule yet → no-match, claimed
    expect(await jobCount("outgoing-message")).toBe(0);
    await seedDefaultDmRule(); // operator adds a matching rule
    await w.processIncomingMessage(job, helpers); // redelivery of the SAME event
    expect(await jobCount("outgoing-message")).toBe(0);
  });

  it("a paused DM is terminally claimed — unpausing then redelivering does not reply late", async () => {
    if (!TEST_DB) return;
    await seedDefaultDmRule();
    const CONTACT_P = "eeeeeeee-0000-0000-0000-0000000aa001";
    await db.insert(s.contacts).values({ id: CONTACT_P, workspace_id: WS });
    await db.insert(s.contactChannels).values({ contact_id: CONTACT_P, channel_id: CH, platform_sender_id: "t17-PAUSE" });
    await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: CONTACT_P, platform: "facebook", is_automation_paused: true });
    const job = { platform: "facebook", pageId: PAGE, senderId: "t17-PAUSE", recipientId: PAGE, mid: "mid-pause", text: "hello", timestamp: ts() };
    await w.processIncomingMessage(job, helpers); // paused → claim + skip
    expect(await jobCount("outgoing-message")).toBe(0);
    await db.update(s.conversations).set({ is_automation_paused: false }).where(eq(s.conversations.contact_id, CONTACT_P));
    await w.processIncomingMessage(job, helpers); // redelivery after unpause
    expect(await jobCount("outgoing-message")).toBe(0);
  });

  // two parallel deliveries of the same new DM: the worker that loses the claim
  // race must read "already handled" (not no-match) and not flag a conversation the winner
  // just auto-replied to.
  it("two parallel deliveries of the same DM → exactly one reply and needs_manual_reply stays false", async () => {
    if (!TEST_DB) return;
    await seedDefaultDmRule();
    const CONTACT_R = "eeeeeeee-0000-0000-0000-0000000aa002";
    // Pre-seed identity so both deliveries race only on the message/claim, not contact creation.
    await db.insert(s.contacts).values({ id: CONTACT_R, workspace_id: WS });
    await db.insert(s.contactChannels).values({ contact_id: CONTACT_R, channel_id: CH, platform_sender_id: "t18-RACE" });
    await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: CONTACT_R, platform: "facebook" });
    const job = { platform: "facebook", pageId: PAGE, senderId: "t18-RACE", recipientId: PAGE, mid: "mid-race", text: "hello", timestamp: ts() };
    await Promise.all([
      w.processIncomingMessage(job, helpers),
      w.processIncomingMessage(job, helpers),
    ]);
    expect(await jobCount("outgoing-message")).toBe(1);
    expect(await convFlag("t18-RACE")).toBe(false);
  });

  // a stale final-failure of an old message must not re-raise the flag on a
  // conversation a newer message already resolved.
  it("an old DM's final-failure does not overwrite a conversation a newer message resolved", async () => {
    if (!TEST_DB) return;
    await seedDefaultDmRule();
    const SENDER = "t19";
    const OLD_TS = 1_770_000_900;
    const NEW_TS = 1_770_001_000;
    const qc = await import("@/lib/queue/client");
    // Script applies to the REAL (reply) enqueues only; the contact.created fan-out (event-dispatch)
    // is transparent so it doesn't consume a step (WHOUT1: emit now enqueues event-dispatch).
    const spy = vi.spyOn(qc, "addJobTx");
    const script = [
      () => { throw new Error("transient"); }, // old msg, attempt 1: fails (non-final)
      () => undefined, // newer msg: auto-reply succeeds, resolves the conversation
    ];
    let step = 0;
    spy.mockImplementation(async (_tx, task) => {
      if (task === "event-dispatch") return;
      const fn = script[step] ?? (() => { throw new Error("permanent"); }); // old msg, final attempt: fails for good
      step++;
      return fn();
    });
    try {
      const oldJob = { platform: "facebook", pageId: PAGE, senderId: SENDER, recipientId: PAGE, mid: "mid-old", text: "hello", timestamp: OLD_TS };
      await expect(w.processIncomingMessage(oldJob, helpersJob(1, 3))).rejects.toThrow();
      const newJob = { ...oldJob, mid: "mid-new", timestamp: NEW_TS };
      await w.processIncomingMessage(newJob, helpers); // newer message resolves it → flag false
      expect(await convFlag(SENDER)).toBe(false);
      await expect(w.processIncomingMessage(oldJob, helpersJob(3, 3))).rejects.toThrow(); // old final fail
      expect(await convFlag(SENDER)).toBe(false); // not re-raised by the stale retry
    } finally {
      spy.mockRestore();
    }
  });

  // the durable event claim (in webhook_events) must outlive the ephemeral TTL prune (cooldowns,
  // rate-limit windows, the token denylist), so an old webhook redelivery can't fire a
  // second/late reply after maintenance runs. The webhook_events log is NOT auto-pruned (its
  // retention is owner-driven via the prune endpoint), so a maintenance run leaves the claim — and
  // thus dedup — intact while clearing the short-lived stores.
  it("a processed event stays deduped after the operational TTL stores are pruned", async () => {
    if (!TEST_DB) return;
    await seedDefaultDmRule();
    const { pruneExpired } = await import("@/lib/maintenance");
    const job = { platform: "facebook", pageId: PAGE, senderId: "t22", recipientId: PAGE, mid: "mid-22", text: "hello", timestamp: ts() };
    await w.processIncomingMessage(job, helpers); // fires + durably records the event
    expect(await jobCount("outgoing-message")).toBe(1);
    // Maintenance prunes the ephemeral TTL stores (seconds-to-hours lived); two days out is
    // well past them but the webhook_events log is untouched by maintenance.
    await pruneExpired(new Date(Date.now() + 2 * 86_400_000));
    expect((await db.select().from(s.webhookEvents)).length).toBeGreaterThan(0); // event claim survives
    // Redelivery after the prune must not reply again.
    await w.processIncomingMessage(job, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
  });

  // an out-of-order older message must not move conversation activity backwards.
  it("an out-of-order older message does not move conversation activity backwards", async () => {
    if (!TEST_DB) return;
    const T2 = ts();
    const T1 = T2 - 3600; // an hour older, but ingested second
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "t23", recipientId: PAGE, mid: "m-t2", text: "newer", timestamp: T2 }, helpers);
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "t23", recipientId: PAGE, mid: "m-t1", text: "older", timestamp: T1 }, helpers);
    const [cc] = await db.select().from(s.contactChannels).where(eq(s.contactChannels.platform_sender_id, "t23"));
    const [conv] = await db.select().from(s.conversations).where(eq(s.conversations.contact_id, cc.contact_id));
    expect(conv.last_message_at?.getTime()).toBe(T2 * 1000);
    expect(conv.last_inbound_at?.getTime()).toBe(T2 * 1000);
    expect(conv.last_message_preview).toBe("newer");
  });

  // a duplicate DM must dedup before mutating lifecycle (no reopen / no reorder).
  it("a duplicate DM does not reopen or reorder a closed conversation", async () => {
    if (!TEST_DB) return;
    const job = { platform: "facebook", pageId: PAGE, senderId: "t24-DM", recipientId: PAGE, mid: "m-dup", text: "hi", timestamp: ts() };
    await w.processIncomingMessage(job, helpers); // creates conversation
    const [cc] = await db.select().from(s.contactChannels).where(eq(s.contactChannels.platform_sender_id, "t24-DM"));
    const past = new Date("2020-01-01T00:00:00.000Z");
    await db.update(s.conversations).set({ status: "closed", last_message_at: past }).where(eq(s.conversations.contact_id, cc.contact_id));
    await w.processIncomingMessage(job, helpers); // redelivery of the SAME message
    const [conv] = await db.select().from(s.conversations).where(eq(s.conversations.contact_id, cc.contact_id));
    expect(conv.status).toBe("closed");
    expect(conv.last_message_at?.getTime()).toBe(past.getTime());
  });

  // a new DM that arrives while automation is paused must surface for a human.
  it("a new DM on a paused conversation flags it for manual attention", async () => {
    if (!TEST_DB) return;
    await seedDefaultDmRule();
    const CONTACT_P = "eeeeeeee-0000-0000-0000-0000000aa026";
    await db.insert(s.contacts).values({ id: CONTACT_P, workspace_id: WS });
    await db.insert(s.contactChannels).values({ contact_id: CONTACT_P, channel_id: CH, platform_sender_id: "t26" });
    await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: CONTACT_P, platform: "facebook", is_automation_paused: true });
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "t26", recipientId: PAGE, mid: "m-26", text: "hello", timestamp: ts() }, helpers);
    expect(await jobCount("outgoing-message")).toBe(0); // paused → no auto-reply
    expect(await convFlag("t26")).toBe(true); // but surfaced for a human
  });

  // a manually paused CHANNEL ingests to the inbox but runs no automation.
  it("a manually paused channel ingests a DM but runs no automation", async () => {
    if (!TEST_DB) return;
    await seedDefaultDmRule();
    await db.update(s.channels).set({ status: "paused" }).where(eq(s.channels.id, CH));
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "t40", recipientId: PAGE, mid: "m-40", text: "hello", timestamp: ts() }, helpers);
    const msgs = await db.select().from(s.messages).where(eq(s.messages.platform_message_id, "m-40"));
    expect(msgs.length).toBe(1); // still ingested to the inbox
    expect(await jobCount("outgoing-message")).toBe(0); // but no auto-reply
    expect(await convFlag("t40")).toBe(true); // surfaced for a human
  });
});

describe("incoming-comment worker", () => {
  const comment = (commentId: string, timestamp?: number) =>
    ({ platform: "facebook" as const, pageId: PAGE, commentId, postId: "p-time", senderId: "TIME-C", senderName: "T", text: commentId, timestamp });
  async function commentThread() {
    const [conv] = await db.select().from(s.conversations).where(eq(s.conversations.thread_ref, "p-time"));
    const [contact] = await db.select().from(s.contacts).where(eq(s.contacts.id, conv!.contact_id));
    const logs = await db.select().from(s.commentLogs).where(eq(s.commentLogs.conversation_id, conv!.id)).orderBy(s.commentLogs.created_at);
    return { conv: conv!, contact: contact!, logs };
  }

  it("records a comment processed late at the time it was sent; a redelivery changes nothing", async () => {
    if (!TEST_DB) return;
    const sent = ts() - 3600;
    await w.processIncomingComment(comment("cmt-late", sent), helpers);
    const first = await commentThread();
    expect(first.logs.map((c) => c.created_at.getTime())).toEqual([sent * 1000]);
    expect(first.conv.last_message_at?.getTime()).toBe(sent * 1000);
    expect(first.contact.last_interaction_at?.getTime()).toBe(sent * 1000);
    expect(first.conv.unread_count).toBe(1);
    await w.processIncomingComment(comment("cmt-late", sent), helpers);
    expect(await commentThread()).toEqual(first);
  });

  it("an older comment arriving after a newer one only adds to the unread count", async () => {
    if (!TEST_DB) return;
    await w.processIncomingComment(comment("cmt-newer", ts() - 60), helpers);
    const { conv, contact } = await commentThread();
    await db.update(s.conversations).set({ status: "closed" }).where(eq(s.conversations.id, conv.id));
    await w.processIncomingComment(comment("cmt-older", ts() - 3600), helpers);
    const after = await commentThread();
    expect(after.logs.map((c) => c.comment_text)).toEqual(["cmt-older", "cmt-newer"]);
    expect(after.conv).toMatchObject({ status: "closed", last_message_preview: "cmt-newer", last_message_at: conv.last_message_at, unread_count: 2 });
    expect(after.contact.last_interaction_at).toEqual(contact.last_interaction_at);
  });

  it.each([["without a platform time", undefined], ["with an implausible time", 1]])(
    "records a comment %s at the processing time and reopens the conversation", async (_name, timestamp) => {
      if (!TEST_DB) return;
      await w.processIncomingComment(comment("cmt-first"), helpers);
      const { conv } = await commentThread();
      const ahead = new Date(Date.now() + 3_600_000);
      await db.update(s.conversations).set({ status: "closed", last_message_at: ahead }).where(eq(s.conversations.id, conv.id));
      await w.processIncomingComment(comment("cmt-untimed", timestamp), helpers);
      const after = await commentThread();
      expect(Math.abs(after.logs.at(-1)!.created_at.getTime() - Date.now())).toBeLessThan(30_000);
      expect(Math.abs(after.conv.last_message_at!.getTime() - Date.now())).toBeLessThan(30_000);
      expect(after.conv).toMatchObject({ status: "open", last_message_preview: "cmt-untimed" });
    });

  it("gives late comments from the same second distinct, ascending times", async () => {
    if (!TEST_DB) return;
    const sent = ts() - 45;
    for (const id of ["c-one", "c-two", "c-three"]) await w.processIncomingComment(comment(id, sent), helpers);
    const { logs } = await commentThread();
    expect(logs.map((c) => [c.comment_text, c.created_at.getTime() - sent * 1000])).toEqual([["c-one", 0], ["c-two", 1], ["c-three", 2]]);
  });

  it("logs a comment and dedups by (channel, comment id)", async () => {
    if (!TEST_DB) return;
    const job = { platform: "facebook", pageId: PAGE, commentId: "cmt-w1", postId: "post-1", senderId: PSID, senderName: "A", text: "hello", timestamp: ts() };
    await w.processIncomingComment(job, helpers);
    await w.processIncomingComment(job, helpers);
    const logs = await db.select().from(s.commentLogs).where(eq(s.commentLogs.platform_comment_id, "cmt-w1"));
    expect(logs.length).toBe(1);
  });

  it("resolves and stores the post permalink, reusing it for later comments on the same post", async () => {
    if (!TEST_DB) return;
    provider.getPostUrl.mockClear();
    const IG_CH = "eeeeeeee-0000-0000-0000-0000000000fd";
    const IG_PAGE = "IG-PURL";
    await db.insert(s.channels).values({ id: IG_CH, workspace_id: WS, platform: "instagram", platform_id: IG_PAGE, token_encrypted: "x", webhook_secret: "spurl", status: "active" });
    const post = "media-purl";
    await w.processIncomingComment({ platform: "instagram", pageId: IG_PAGE, commentId: "cmt-purl-1", postId: post, senderId: "PURL-A", senderName: "A", text: "hi", timestamp: ts() }, helpers);
    await w.processIncomingComment({ platform: "instagram", pageId: IG_PAGE, commentId: "cmt-purl-2", postId: post, senderId: "PURL-B", senderName: "B", text: "hi", timestamp: ts() }, helpers);
    const logs = await db.select().from(s.commentLogs).where(eq(s.commentLogs.post_id, post));
    expect(logs.length).toBe(2);
    expect(logs.every((l) => l.post_url === `https://www.instagram.com/reel/${post}/`)).toBe(true);
    // Second comment on the same post reuses the stored permalink instead of calling the API again.
    expect(provider.getPostUrl).toHaveBeenCalledTimes(1);
  });

  // a comment on a fresh conversation is unread work for the operator; the inbox badge
  // must reflect it. A redelivery of the same comment must not double-count.
  it("shows the latest comment of a thread in the preview, not a redelivered older one", async () => {
    if (!TEST_DB) return;
    const job = (id: string, text: string) => ({ platform: "facebook" as const, pageId: PAGE, commentId: id, postId: "post-prev", senderId: "PREV-U", senderName: "Prev", text, timestamp: ts() });
    const preview = async () => {
      const cc = (await db.query.contactChannels.findFirst({ where: eq(s.contactChannels.platform_sender_id, "PREV-U") }))!;
      return (await db.query.conversations.findFirst({ where: and(eq(s.conversations.contact_id, cc.contact_id), eq(s.conversations.thread_ref, "post-prev")) }))?.last_message_preview;
    };
    await w.processIncomingComment(job("cmt-prev-1", "first comment"), helpers);
    await w.processIncomingComment(job("cmt-prev-2", "second comment"), helpers);
    expect(await preview()).toBe("second comment");
    await w.processIncomingComment(job("cmt-prev-1", "first comment"), helpers);
    expect(await preview()).toBe("second comment");
  });

  it("increments unread_count for a new comment, not on redelivery", async () => {
    if (!TEST_DB) return;
    const job = { platform: "facebook", pageId: PAGE, commentId: "cmt-unread", postId: "p1", senderId: "UNREAD-COMMENTER", senderName: "U", text: "hello", timestamp: ts() };
    await w.processIncomingComment(job, helpers);
    const cc = await db.query.contactChannels.findFirst({
      where: and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, "UNREAD-COMMENTER")),
      columns: { contact_id: true },
    });
    const unread = async () =>
      (await db.query.conversations.findFirst({
        where: and(eq(s.conversations.channel_id, CH), eq(s.conversations.contact_id, cc!.contact_id)),
        columns: { unread_count: true },
      }))?.unread_count;
    expect(await unread()).toBe(1);
    await w.processIncomingComment(job, helpers); // redelivery
    expect(await unread()).toBe(1);
  });

  it("routes to the channel matching the event platform, not a same-id channel on another platform", async () => {
    if (!TEST_DB) return;
    const IG_CH = "eeeeeeee-0000-0000-0000-0000000000fc";
    await db.insert(s.channels).values({ id: IG_CH, workspace_id: WS, platform: "instagram", platform_id: PAGE, token_encrypted: "x", webhook_secret: "s2", status: "active" });
    const job = { platform: "instagram", pageId: PAGE, commentId: "cmt-ig", postId: "m1", senderId: "IG-COMMENTER", senderName: "Iga", text: "hi", timestamp: ts() };
    await w.processIncomingComment(job, helpers);
    const onIg = await db.select().from(s.contactChannels).where(and(eq(s.contactChannels.channel_id, IG_CH), eq(s.contactChannels.platform_sender_id, "IG-COMMENTER")));
    expect(onIg.length).toBe(1);
    const onFb = await db.select().from(s.contactChannels).where(and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, "IG-COMMENTER")));
    expect(onFb.length).toBe(0);
  });

  async function seedCommentRule(responseConfig: Record<string, unknown>) {
    await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "C", trigger_type: "comment_keyword", is_active: true, cooldown_seconds: 0,
      trigger_config: { keywords: [{ value: "info", match_type: "contains" }] },
      response_type: "text", response_config: responseConfig,
    });
  }

  it("first-touch: a brand-new commenter gets a contact, conversation, public reply + private reply (both)", async () => {
    if (!TEST_DB) return;
    await seedCommentRule({ text: "DM!", reply_mode: "both", comment_reply_text: "replied!" });
    const job = { platform: "facebook", pageId: PAGE, commentId: "cmt-new", postId: "p1", senderId: "NEW-COMMENTER", senderName: "Jane", text: "info please", timestamp: ts() };
    await w.processIncomingComment(job, helpers);

    const cc = await db.select().from(s.contactChannels).where(and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, "NEW-COMMENTER")));
    expect(cc.length).toBe(1);
    expect(await jobCount("outgoing-comment")).toBe(1);
    expect(await jobCount("outgoing-private-reply")).toBe(1);
  });

  it("reply_mode comment → public reply only, no private reply", async () => {
    if (!TEST_DB) return;
    await seedCommentRule({ text: "x", reply_mode: "comment", comment_reply_text: "public!" });
    const job = { platform: "facebook", pageId: PAGE, commentId: "cmt-pub", postId: "p1", senderId: "C2", senderName: "B", text: "info", timestamp: ts() };
    await w.processIncomingComment(job, helpers);
    expect(await jobCount("outgoing-comment")).toBe(1);
    expect(await jobCount("outgoing-private-reply")).toBe(0);
  });

  it("reply_mode dm → private reply only, no public reply", async () => {
    if (!TEST_DB) return;
    await seedCommentRule({ text: "dm only", reply_mode: "dm" });
    const job = { platform: "facebook", pageId: PAGE, commentId: "cmt-dm", postId: "p1", senderId: "C3", senderName: "B", text: "info", timestamp: ts() };
    await w.processIncomingComment(job, helpers);
    expect(await jobCount("outgoing-comment")).toBe(0);
    expect(await jobCount("outgoing-private-reply")).toBe(1);
  });

  // an unmatched comment is unhandled work: raise the attention badge, mirroring the DM worker.
  it("flags needs_manual_reply on a comment that matches no rule", async () => {
    if (!TEST_DB) return;
    const job = { platform: "facebook", pageId: PAGE, commentId: "cmt-nomatch", postId: "p1", senderId: "NOMATCH-C", senderName: "Z", text: "totally unrelated", timestamp: ts() };
    await w.processIncomingComment(job, helpers);
    const cc = await db.query.contactChannels.findFirst({
      where: and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, "NOMATCH-C")),
      columns: { contact_id: true },
    });
    const conv = await db.query.conversations.findFirst({ where: eq(s.conversations.contact_id, cc!.contact_id) });
    expect(conv?.needs_manual_reply).toBe(true);
  });

  // two concurrent first events from the same new sender converge on ONE contact without a
  // unique-violation failing a job (the loser's link insert is a no-op, not a thrown 23505).
  it("two concurrent first events from a new sender create exactly one contact, no failure", async () => {
    if (!TEST_DB) return;
    const { resolveContactConversation } = await import("./resolve-contact");
    const ch = { id: CH, workspace_id: WS, platform: "facebook" as const };
    const [a, b] = await Promise.all([
      resolveContactConversation(ch, "RACE-SENDER", "A", "hi"),
      resolveContactConversation(ch, "RACE-SENDER", "A", "hi"),
    ]);
    expect(a.contactId).toBe(b.contactId);
    const links = await db.select().from(s.contactChannels).where(and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, "RACE-SENDER")));
    expect(links.length).toBe(1);
  });

  // the new-comment log must not contain the commenter's raw platform author-id (PSID-class
  // PII that sits outside the GDPR erasure boundary); it logs the internal comment-log id instead.
  it("does not log the raw commenter author-id", async () => {
    if (!TEST_DB) return;
    const lines: string[] = [];
    const spyHelpers = { logger: { info: (m: string) => lines.push(m) }, job: { id: "job-test" } } as never;
    const SENDER = "PSID-142";
    await w.processIncomingComment(
      { platform: "facebook", pageId: PAGE, commentId: "cmt-pii", postId: "p1", senderId: SENDER, senderName: "Z", text: "hi", timestamp: ts() },
      spyHelpers,
    );
    const loggedLine = lines.find((m) => m.includes("Logged comment="));
    expect(loggedLine).toBeDefined();
    expect(loggedLine).not.toContain(SENDER);
  });

  it("retries a comment rule whose first reply enqueue failed — not lost to the comment-log dedup", async () => {
    if (!TEST_DB) return;
    await seedCommentRule({ text: "DM!", reply_mode: "dm" });
    const qc = await import("@/lib/queue/client");
    const spy = vi.spyOn(qc, "addJobTx").mockRejectedValueOnce(new Error("enqueue down"));
    try {
      const job = { platform: "facebook", pageId: PAGE, commentId: "cmt-retry", postId: "p1", senderId: "CMT-RETRY", senderName: "Bob", text: "info please", timestamp: ts() };
      // First delivery: the comment is logged, then the reply enqueue fails → surface it.
      await expect(w.processIncomingComment(job, helpers)).rejects.toThrow();
      expect(await jobCount("outgoing-private-reply")).toBe(0);
      // Retry: the comment is already logged (deduped), but the rule must still fire once.
      await w.processIncomingComment(job, helpers);
      expect(await jobCount("outgoing-private-reply")).toBe(1);
      // Redelivery after success: no duplicate reply.
      await w.processIncomingComment(job, helpers);
      expect(await jobCount("outgoing-private-reply")).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not reply when no rule matches (but still logs)", async () => {
    if (!TEST_DB) return;
    await seedCommentRule({ text: "x", reply_mode: "both", comment_reply_text: "y" });
    const job = { platform: "facebook", pageId: PAGE, commentId: "cmt-nomatch", postId: "p1", senderId: "C4", senderName: "B", text: "unrelated chatter", timestamp: ts() };
    await w.processIncomingComment(job, helpers);
    expect(await jobCount("outgoing-comment")).toBe(0);
    expect(await jobCount("outgoing-private-reply")).toBe(0);
  });

  // the page's OWN public reply is redelivered by Meta as a fresh comment with
  // from.id === page id. Without a from-is-page guard it re-logs, re-matches a post_id-only rule
  // (which matches every comment on the post), and posts yet another reply → unbounded self-loop.
  // It must be dropped: zero log, zero match, zero reply enqueue. A real fan's comment on the same
  // post is still processed.
  it("drops a comment authored by the page itself (self-loop guard), but still processes a fan's", async () => {
    if (!TEST_DB) return;
    // The unconditional-loop config: a rule scoped to the post with NO keywords matches EVERY comment.
    await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "PostLoop", trigger_type: "comment_keyword", is_active: true, cooldown_seconds: 0,
      trigger_config: { post_id: "p-loop" },
      response_type: "text", response_config: { text: "x", reply_mode: "comment", comment_reply_text: "auto!" },
    });
    // The page's own reply, redelivered as a fresh comment (senderId === channel.platform_id === PAGE).
    const selfJob = { platform: "facebook", pageId: PAGE, commentId: "cmt-self", postId: "p-loop", senderId: PAGE, senderName: "Our Page", text: "auto!", timestamp: ts() };
    await w.processIncomingComment(selfJob, helpers);
    expect((await db.select().from(s.commentLogs).where(eq(s.commentLogs.platform_comment_id, "cmt-self"))).length).toBe(0);
    expect(await jobCount("outgoing-comment")).toBe(0);
    // A genuine fan's comment on the same post IS processed: logged + public reply enqueued.
    const fanJob = { platform: "facebook", pageId: PAGE, commentId: "cmt-fan", postId: "p-loop", senderId: "FAN-1", senderName: "Fan", text: "anything", timestamp: ts() };
    await w.processIncomingComment(fanJob, helpers);
    expect((await db.select().from(s.commentLogs).where(eq(s.commentLogs.platform_comment_id, "cmt-fan"))).length).toBe(1);
    expect(await jobCount("outgoing-comment")).toBe(1);
  });

  // a redelivered comment resolves identity but must not bump activity/status.
  it("a redelivered comment does not reopen or reorder a closed conversation", async () => {
    if (!TEST_DB) return;
    await seedCommentRule({ text: "x", reply_mode: "dm" });
    const job = { platform: "facebook", pageId: PAGE, commentId: "cmt-reopen", postId: "p1", senderId: "CMT-REOPEN", senderName: "Z", text: "info", timestamp: ts() };
    await w.processIncomingComment(job, helpers); // first delivery: logs + fires DM
    expect(await jobCount("outgoing-private-reply")).toBe(1);
    // Operator closes the conversation; record an old last_message_at.
    const [cc] = await db.select().from(s.contactChannels).where(eq(s.contactChannels.platform_sender_id, "CMT-REOPEN"));
    const past = new Date("2020-01-01T00:00:00.000Z");
    await db.update(s.conversations).set({ status: "closed", last_message_at: past }).where(eq(s.conversations.contact_id, cc.contact_id));
    // Redelivery of the SAME comment: identity resolves, but status/order are untouched.
    await w.processIncomingComment(job, helpers);
    const [conv] = await db.select().from(s.conversations).where(eq(s.conversations.contact_id, cc.contact_id));
    expect(conv.status).toBe("closed");
    expect(conv.last_message_at?.getTime()).toBe(past.getTime());
    expect(await jobCount("outgoing-private-reply")).toBe(1); // no duplicate reply
  });
});

describe("incoming-reaction worker", () => {
  async function seedReactionRule(over: Record<string, unknown> = {}) {
    const [row] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "React", trigger_type: "reaction", is_active: true, cooldown_seconds: 0,
      trigger_config: {}, response_type: "text", response_config: { text: "thanks for the reaction!" }, ...over,
    }).returning({ id: s.autoReplyRules.id });
    return row.id;
  }

  it("routes to the channel matching the event platform, not a same-id channel on another platform", async () => {
    if (!TEST_DB) return;
    const IG_CH = "eeeeeeee-0000-0000-0000-0000000000fb";
    await db.insert(s.channels).values({ id: IG_CH, workspace_id: WS, platform: "instagram", platform_id: PAGE, token_encrypted: "x", webhook_secret: "s3", status: "active" });
    await seedReactionRule();
    await w.processIncomingReaction({ platform: "instagram", pageId: PAGE, senderId: "IG-REACTOR", reactedMid: "m-ig", reactionType: "love", emoji: "❤️", timestamp: ts() }, helpers);
    const onIg = await db.select().from(s.contactChannels).where(and(eq(s.contactChannels.channel_id, IG_CH), eq(s.contactChannels.platform_sender_id, "IG-REACTOR")));
    expect(onIg.length).toBe(1);
    const onFb = await db.select().from(s.contactChannels).where(and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, "IG-REACTOR")));
    expect(onFb.length).toBe(0);
  });

  it("fires a reaction rule and DMs the reactor (new contact materialised)", async () => {
    if (!TEST_DB) return;
    await seedReactionRule();
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "REACTOR-1", reactedMid: "m-1", reactionType: "love", emoji: "❤️", timestamp: ts() }, helpers);
    const cc = await db.select().from(s.contactChannels).where(and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, "REACTOR-1")));
    expect(cc.length).toBe(1);
    expect(await jobCount("outgoing-message")).toBe(1);
  });

  it("records the reaction for the thread even with no rule, upserting on re-react", async () => {
    if (!TEST_DB) return;
    // No reaction rule seeded: the reaction is still recorded for visibility.
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "REACTOR-VIS", reactedMid: "m-vis", reactionType: "love", emoji: "❤️", timestamp: ts() }, helpers);
    const mine = () => db.select().from(s.messageReactions).where(eq(s.messageReactions.reacted_mid, "m-vis"));
    let rows = await mine();
    expect(rows.length).toBe(1);
    expect(rows[0].reaction_type).toBe("love");
    expect(rows[0].emoji).toBe("❤️");
    // A changed reaction (new timestamp) updates the same row instead of duplicating.
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "REACTOR-VIS", reactedMid: "m-vis", reactionType: "angry", emoji: "😠", timestamp: ts() + 1 }, helpers);
    rows = await mine();
    expect(rows.length).toBe(1);
    expect(rows[0].reaction_type).toBe("angry");
  });

  // a reaction whose sender is the page itself (senderId === channel.platform_id) must be
  // dropped: it would otherwise materialise the page as a self-contact (before rule eval, so
  // unconditionally) and fire a doomed self-DM. The reaction-path analog of the comment self-guard
  // / the DM is_echo skip.
  it("drops a reaction authored by the page itself (no self-contact, no self-DM)", async () => {
    if (!TEST_DB) return;
    await seedReactionRule();
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: PAGE, reactedMid: "m-self", reactionType: "love", emoji: "❤️", timestamp: ts() }, helpers);
    const self = await db.select().from(s.contactChannels).where(and(eq(s.contactChannels.channel_id, CH), eq(s.contactChannels.platform_sender_id, PAGE)));
    expect(self.length).toBe(0);
    expect(await jobCount("outgoing-message")).toBe(0);
  });

  // a reaction is a low-signal event; it must NOT resurface a conversation the operator
  // deliberately closed (which would return it to the inbox with no unread/attention signal).
  it("does not reopen a closed conversation on a reaction", async () => {
    if (!TEST_DB) return;
    await seedReactionRule();
    const SENDER = "REACTOR-CLOSED";
    const [c] = await db.insert(s.contacts).values({ workspace_id: WS }).returning({ id: s.contacts.id });
    await db.insert(s.contactChannels).values({ contact_id: c.id, channel_id: CH, platform_sender_id: SENDER });
    await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: c.id, platform: "facebook", status: "closed" });
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: SENDER, reactedMid: "m-closed", reactionType: "love", emoji: "❤️", timestamp: ts() }, helpers);
    const conv = await db.query.conversations.findFirst({
      where: and(eq(s.conversations.channel_id, CH), eq(s.conversations.contact_id, c.id)),
      columns: { status: true },
    });
    expect(conv?.status).toBe("closed");
  });

  it("respects a reactions filter (only the listed type fires)", async () => {
    if (!TEST_DB) return;
    await seedReactionRule({ trigger_config: { reactions: ["love"] } });
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "REACTOR-2", reactedMid: "m-2", reactionType: "angry", emoji: "😠", timestamp: ts() }, helpers);
    expect(await jobCount("outgoing-message")).toBe(0);
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "REACTOR-2", reactedMid: "m-2", reactionType: "love", emoji: "❤️", timestamp: ts() }, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
  });

  it("deduplicates a redelivered reaction so the rule fires (and replies) only once", async () => {
    if (!TEST_DB) return;
    await seedReactionRule();
    // Same reaction identity (sender + reacted message + timestamp) delivered twice,
    // as happens when the webhook batch is retried. The rule must fire only once.
    const evt = { platform: "facebook", pageId: PAGE, senderId: "REACTOR-DUP", reactedMid: "m-dup", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_111 };
    await w.processIncomingReaction(evt, helpers);
    await w.processIncomingReaction(evt, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
  });

  it("retries a reaction whose first fire-tx failed, replying exactly once (no permanent drop)", async () => {
    if (!TEST_DB) return;
    await seedReactionRule();
    // Inject the failure at the enqueue boundary (consistent with the DM/comment retry tests) so
    // the REAL executor runs and the claim is genuinely taken inside the fire-tx — then rolled
    // back when the enqueue throws. Mocking evaluateRules itself would skip the claim path.
    const qc = await import("@/lib/queue/client");
    const spy = vi.spyOn(qc, "addJobTx").mockRejectedValueOnce(new Error("transient enqueue failure"));
    try {
      const evt = { platform: "facebook", pageId: PAGE, senderId: "REACTOR-RETRY", reactedMid: "m-retry", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_222 };

      // First delivery: the claim is taken in the fire-tx, then the enqueue throws → the whole tx
      // rolls back (claim released) and the worker surfaces the error so the job is retried — not
      // swallowed, which would drop the reply for good.
      await expect(w.processIncomingReaction(evt, helpers)).rejects.toThrow();
      expect(await jobCount("outgoing-message")).toBe(0);

      // Retry of the same reaction (graphile reschedule): the released claim lets it run, and the
      // rule fires exactly once.
      await w.processIncomingReaction(evt, helpers);
      expect(await jobCount("outgoing-message")).toBe(1);

      // A still-later duplicate is deduped by the now-committed claim.
      await w.processIncomingReaction(evt, helpers);
      expect(await jobCount("outgoing-message")).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("a cooldown rule whose first reply fails is not blocked by its own cooldown on retry", async () => {
    if (!TEST_DB) return;
    // Cooldown is a durable side effect; it must not be spent on a reply that never
    // went out, or the retry skips the rule and the reply is lost for good.
    await seedReactionRule({ cooldown_seconds: 3600, response_config: { text: "thanks!", ai_rephrase: true } });
    const ai = await import("@/lib/ai/rephrase");
    const spy = vi.spyOn(ai, "rephrase").mockRejectedValueOnce(new Error("AI down"));
    try {
      const evt = { platform: "facebook", pageId: PAGE, senderId: "REACTOR-CD", reactedMid: "m-cd", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_333 };
      await expect(w.processIncomingReaction(evt, helpers)).rejects.toThrow();
      expect(await jobCount("outgoing-message")).toBe(0);
      // Retry: the cooldown was rolled back with the failed reply, so the rule fires.
      await w.processIncomingReaction(evt, helpers);
      expect(await jobCount("outgoing-message")).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("a max_sends=1 rule whose first reply fails still sends exactly once on retry (count ends at 1)", async () => {
    if (!TEST_DB) return;
    const ruleId = await seedReactionRule({ max_sends_per_contact: 1, response_config: { text: "thanks!", ai_rephrase: true } });
    const ai = await import("@/lib/ai/rephrase");
    const spy = vi.spyOn(ai, "rephrase").mockRejectedValueOnce(new Error("AI down"));
    try {
      const evt = { platform: "facebook", pageId: PAGE, senderId: "REACTOR-CAP", reactedMid: "m-cap", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_444 };
      await expect(w.processIncomingReaction(evt, helpers)).rejects.toThrow();
      expect(await jobCount("outgoing-message")).toBe(0);
      // Retry: the lifetime counter was not spent on the failed reply.
      await w.processIncomingReaction(evt, helpers);
      expect(await jobCount("outgoing-message")).toBe(1);
      const counts = await db.select().from(s.ruleSendCounts).where(eq(s.ruleSendCounts.rule_id, ruleId));
      expect(counts.length).toBe(1);
      expect(counts[0].count).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("an enqueue failure rolls back the event claim with the reply, so the retry is not silently skipped", async () => {
    if (!TEST_DB) return;
    await seedReactionRule({ cooldown_seconds: 3600 });
    const qc = await import("@/lib/queue/client");
    const spy = vi.spyOn(qc, "addJobTx").mockRejectedValueOnce(new Error("enqueue down"));
    try {
      const evt = { platform: "facebook", pageId: PAGE, senderId: "REACTOR-ENQ", reactedMid: "m-enq", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_555 };
      await expect(w.processIncomingReaction(evt, helpers)).rejects.toThrow();
      expect(await jobCount("outgoing-message")).toBe(0);
      // The claim is taken in the same transaction as the enqueue, so a failed enqueue
      // leaves no terminal claim behind — otherwise the retry would hit it and skip silently.
      expect((await db.select().from(s.webhookEvents)).filter((e) => e.handling_status !== "received").length).toBe(0);
      // Retry: enqueue works, the event fires exactly once and is now claimed.
      await w.processIncomingReaction(evt, helpers);
      expect(await jobCount("outgoing-message")).toBe(1);
      expect((await db.select().from(s.webhookEvents)).filter((e) => e.handling_status === "fired").length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("a higher-priority rule on cooldown does not claim the event and starve a lower-priority rule", async () => {
    if (!TEST_DB) return;
    await seedReactionRule({ name: "A", priority: 10, cooldown_seconds: 3600 });
    await seedReactionRule({ name: "B", priority: 5, cooldown_seconds: 0 });
    // First reaction: A (higher priority) fires and goes on cooldown for this contact.
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "REACTOR-MULTI", reactedMid: "m-A", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_661 }, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
    // A different reaction from the same contact: A is cooling down, so B must fire. A's
    // skip must roll back its event claim, or B would see the event as already handled.
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "REACTOR-MULTI", reactedMid: "m-B", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_662 }, helpers);
    expect(await jobCount("outgoing-message")).toBe(2);
  });

  // eligibility precheck must gate the (paid/slow) AI before planning a reply.
  it("does not call the AI for a redelivered, already-handled reaction", async () => {
    if (!TEST_DB) return;
    await seedReactionRule({ response_config: { text: "thanks!", ai_rephrase: true } });
    const evt = { platform: "facebook", pageId: PAGE, senderId: "R-AI-DUP", reactedMid: "m-aidup", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_771 };
    await w.processIncomingReaction(evt, helpers); // first: fires + claims (AI ran)
    const ai = await import("@/lib/ai/rephrase");
    const spy = vi.spyOn(ai, "rephrase");
    try {
      await w.processIncomingReaction(evt, helpers); // redelivery: already claimed
      expect(spy).not.toHaveBeenCalled();
      expect(await jobCount("outgoing-message")).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("a cooling-down AI rule does not call the AI, and a lower-priority rule still fires", async () => {
    if (!TEST_DB) return;
    await seedReactionRule({ name: "Hi", priority: 10, cooldown_seconds: 3600, response_config: { text: "hi", ai_rephrase: true } });
    await seedReactionRule({ name: "Lo", priority: 5, cooldown_seconds: 0, response_config: { text: "lo" } });
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "R-CD-AI", reactedMid: "m-cd1", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_772 }, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
    const ai = await import("@/lib/ai/rephrase");
    const spy = vi.spyOn(ai, "rephrase");
    try {
      await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "R-CD-AI", reactedMid: "m-cd2", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_773 }, helpers);
      expect(spy).not.toHaveBeenCalled(); // high rule cooling down → no AI; low rule has none
      expect(await jobCount("outgoing-message")).toBe(2); // low rule fired
    } finally {
      spy.mockRestore();
    }
  });

  it("a rule at its send cap does not call the AI", async () => {
    if (!TEST_DB) return;
    await seedReactionRule({ max_sends_per_contact: 1, response_config: { text: "x", ai_rephrase: true } });
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "R-CAP-AI", reactedMid: "m-cap1", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_774 }, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
    const ai = await import("@/lib/ai/rephrase");
    const spy = vi.spyOn(ai, "rephrase");
    try {
      await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: "R-CAP-AI", reactedMid: "m-cap2", reactionType: "love", emoji: "❤️", timestamp: 1_770_000_775 }, helpers);
      expect(spy).not.toHaveBeenCalled();
      expect(await jobCount("outgoing-message")).toBe(1); // capped → no second send
    } finally {
      spy.mockRestore();
    }
  });

  // a redelivered reaction is deduped BEFORE resolving/mutating the conversation.
  it("a duplicate reaction does not reopen or reorder a closed conversation", async () => {
    if (!TEST_DB) return;
    await seedReactionRule();
    const evt = { platform: "facebook", pageId: PAGE, senderId: "t24-RX", reactedMid: "m-rx", reactionType: "love", emoji: "❤️", timestamp: 1_770_002_001 };
    await w.processIncomingReaction(evt, helpers); // fires + claims, materialises conversation
    expect(await jobCount("outgoing-message")).toBe(1);
    const [cc] = await db.select().from(s.contactChannels).where(eq(s.contactChannels.platform_sender_id, "t24-RX"));
    const past = new Date("2020-01-01T00:00:00.000Z");
    await db.update(s.conversations).set({ status: "closed", last_message_at: past }).where(eq(s.conversations.contact_id, cc.contact_id));
    await w.processIncomingReaction(evt, helpers); // redelivery
    const [conv] = await db.select().from(s.conversations).where(eq(s.conversations.contact_id, cc.contact_id));
    expect(conv.status).toBe("closed");
    expect(conv.last_message_at?.getTime()).toBe(past.getTime());
    expect(await jobCount("outgoing-message")).toBe(1);
  });
});

describe("outgoing-private-reply worker", () => {
  // contactId is required on the job — supplying it (no `as never`) keeps the GDPR-cascade column
  // exercised: runDelivery stamps it on the ledger so an erasure reaches private replies.
  it("sends a private reply and records a sent outbound message", async () => {
    if (!TEST_DB) return;
    await w.processOutgoingPrivateReply({ channelId: CH, conversationId: CONV, contactId: CONTACT, commentId: "cmt-pr", text: "hi via DM" }, helpers);
    expect(provider.sendPrivateReply).toHaveBeenCalled();
    const sent = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "sent")));
    expect(sent.length).toBe(1);
    expect(sent[0].text).toBe("hi via DM");
    // Must store the provider message id so the inbound echo of this DM dedups against it (no dup row).
    expect(sent[0].platform_message_id).toBe("PR-PMID");
  });

  // A comment-triggered first-touch DM can carry interactive content (buttons) — the rule executor
  // enqueues `content: { text, ...interactive }`. That non-text content must be persisted into
  // messages.attachments (titles only) so the inbox renders the chips, not "(attachment)".
  it("persists interactive content (button titles) into messages.attachments", async () => {
    if (!TEST_DB) return;
    const content = { text: "Tap to claim:", buttons: [{ title: "Chcę odebrać", payload: "CLAIM_LM" }] };
    await w.processOutgoingPrivateReply({ channelId: CH, conversationId: CONV, contactId: CONTACT, commentId: "cmt-pr-att", text: content.text, content }, helpers);
    const [sent] = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "sent")));
    expect(sent.attachments).toEqual({ buttons: [{ title: "Chcę odebrać" }] });
  });

  // A comment-triggered DM must land in the contact's DM thread, NOT the comment thread it was
  // passed — so the inbox keeps comment and DM as two separate threads.
  it("routes a comment-triggered DM to the contact's DM thread, not the comment thread", async () => {
    if (!TEST_DB) return;
    const [commentConv] = await db
      .insert(s.conversations)
      .values({ workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook", thread_type: "comment", thread_ref: "POST-Z" })
      .returning({ id: s.conversations.id });
    await w.processOutgoingPrivateReply({ channelId: CH, conversationId: commentConv.id, contactId: CONTACT, commentId: "cmt-split", text: "DM not in comment thread" }, helpers);

    // nothing landed in the comment thread …
    const inComment = await db.select().from(s.messages).where(eq(s.messages.conversation_id, commentConv.id));
    expect(inComment.length).toBe(0);
    // … it went to the contact's DM thread (the default-seeded CONV is that dm thread)
    const inDm = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.text, "DM not in comment thread")));
    expect(inDm.length).toBe(1);
  });

  // a comment→DM flips the comment-log's dm_sent (mirrors the public worker's reply_sent),
  // scoped by (commentId, channelId), so "did this comment get a DM?" is queryable.
  it("flips comment_logs.dm_sent for the (comment, channel) once the private reply is sent", async () => {
    if (!TEST_DB) return;
    await db.insert(s.commentLogs).values({
      channel_id: CH, workspace_id: WS, post_id: "p-dm", platform_comment_id: "cmt-dmsent",
      author_id: "FAN-DM", comment_text: "info",
    });
    await w.processOutgoingPrivateReply({ channelId: CH, conversationId: CONV, contactId: CONTACT, commentId: "cmt-dmsent", text: "hi via DM" }, helpers);
    const [log] = await db.select().from(s.commentLogs).where(and(eq(s.commentLogs.channel_id, CH), eq(s.commentLogs.platform_comment_id, "cmt-dmsent")));
    expect(log.dm_sent).toBe(true);
  });

  it("holds (not fails) when the channel breaker is open", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processOutgoingPrivateReply({ channelId: CH, conversationId: CONV, contactId: CONTACT, commentId: "cmt-pr2", text: "x" }, helpers);
    expect(provider.sendPrivateReply).not.toHaveBeenCalled();
    const held = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "held")));
    expect(held.length).toBe(1);
  });

  it("holds + flags needs_reauth when the token is invalid", async () => {
    if (!TEST_DB) return;
    provider.sendPrivateReply.mockRejectedValueOnce(new TokenInvalidError("dead"));
    await w.processOutgoingPrivateReply({ channelId: CH, conversationId: CONV, contactId: CONTACT, commentId: "cmt-pr3", text: "x" }, helpers);
    expect(health.markChannelNeedsReauth).toHaveBeenCalled();
    const held = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "held")));
    expect(held.length).toBe(1);
  });

  // a private reply stamps contact_id on the delivery ledger, so erasing the
  // contact cascades the row away (PII in the parked payload can't outlive the contact).
  it("stamps contact_id so a contact erasure cascades to its private-reply deliveries", async () => {
    if (!TEST_DB) return;
    const [c] = await db.insert(s.contacts).values({ workspace_id: WS }).returning({ id: s.contacts.id });
    const [conv] = await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: c.id, platform: "facebook" }).returning({ id: s.conversations.id });
    await w.processOutgoingPrivateReply({ channelId: CH, conversationId: conv.id, contactId: c.id, commentId: "cmt-cascade", text: "hi" }, helpers);
    const before = await db.select().from(s.outboundDeliveries).where(eq(s.outboundDeliveries.contact_id, c.id));
    expect(before.length).toBe(1);
    await db.delete(s.contacts).where(eq(s.contacts.id, c.id));
    const after = await db.select().from(s.outboundDeliveries).where(eq(s.outboundDeliveries.contact_id, c.id));
    expect(after.length).toBe(0);
  });
});

describe("outgoing-message worker", () => {
  const job = (over: Record<string, unknown> = {}) => ({
    channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, ...over,
  });

  it("sends and records a sent message", async () => {
    if (!TEST_DB) return;
    await w.processOutgoingMessage(job() as never, helpers);
    expect(provider.sendMessage).toHaveBeenCalled();
    const sent = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "sent")));
    expect(sent.length).toBe(1);
    expect(sent[0].platform_message_id).toBe("PMID-1");
  });

  // A follow-gate / interactive message carries buttons (and maybe no text). The non-text content must
  // be persisted into messages.attachments (titles only) so the inbox renders the labels, not "(attachment)".
  it("persists interactive content (button titles) into messages.attachments", async () => {
    if (!TEST_DB) return;
    const content = { text: "Claim your guide", buttons: [{ title: "Chcę odebrać", payload: "CLAIM_LM" }] };
    await w.processOutgoingMessage(job({ idempotencyKey: "d-att", content }) as never, helpers);
    const [sent] = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.platform_message_id, "PMID-1")));
    expect(sent.attachments).toEqual({ buttons: [{ title: "Chcę odebrać" }] });
  });

  // Meta 24h messaging window → HUMAN_AGENT tag for human replies sent past it.
  it("manual reply WITHIN the 24h window → no HUMAN_AGENT tag (standard RESPONSE)", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date() }).where(eq(s.conversations.id, CONV));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-win-in", isManual: true }) as never, helpers);
    expect(provider.sendMessage).toHaveBeenCalled();
    expect((provider.sendMessage.mock.calls[0] as unknown[])[3]).toBeUndefined();
  });

  it("manual reply PAST the 24h window → sends with the HUMAN_AGENT tag", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date(Date.now() - 48 * 60 * 60 * 1000) }).where(eq(s.conversations.id, CONV));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-win-out", isManual: true }) as never, helpers);
    expect((provider.sendMessage.mock.calls[0] as unknown[])[3]).toEqual({ messagingTag: "HUMAN_AGENT" });
  });

  it("automated reply past the window does NOT use the HUMAN_AGENT tag (bots stay RESPONSE)", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date(Date.now() - 48 * 60 * 60 * 1000) }).where(eq(s.conversations.id, CONV));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-win-auto" }) as never, helpers);
    expect((provider.sendMessage.mock.calls[0] as unknown[])[3]).toBeUndefined();
  });

  it("holds (not fails) when the channel breaker is open (needs_reauth)", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processOutgoingMessage(job() as never, helpers);
    expect(provider.sendMessage).not.toHaveBeenCalled();
    const held = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "held")));
    expect(held.length).toBe(1);
  });

  it("holds + flags needs_reauth when the token is invalid on send", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(new TokenInvalidError("dead"));
    await w.processOutgoingMessage(job() as never, helpers);
    expect(health.markChannelNeedsReauth).toHaveBeenCalled();
    const held = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "held")));
    expect(held.length).toBe(1);
  });

  // an undecryptable stored token (corrupt token / rotated ENCRYPTION_KEY) must
  // degrade exactly like a dead token: hold + needs_reauth + alert, NOT crash-loop to dead-letter
  // with no operator signal. The send callback never even reaches the provider.
  it("holds + flags needs_reauth when the stored token cannot be decrypted", async () => {
    if (!TEST_DB) return;
    decryptTokens.mockImplementationOnce(() => {
      throw new Error("Unsupported state or unable to authenticate data");
    });
    await w.processOutgoingMessage(job({ idempotencyKey: "d-decfail" }) as never, helpers);
    expect(provider.sendMessage).not.toHaveBeenCalled();
    expect(health.markChannelNeedsReauth).toHaveBeenCalled();
    const held = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "held")));
    expect(held.length).toBe(1);
    const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "d-decfail") });
    expect(row?.status).toBe("held"); // parked, not failed/dead-lettered
  });

  // a messaging-policy rejection (e.g. outside the 24h window) is terminal: the delivery
  // is dropped (expired) and NOT rethrown, so a stale step can't grind every retry to dead-letter.
  it("drops (expired, no rethrow) on a messaging-policy rejection", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(new MessagingPolicyError("outside the allowed messaging window"));
    await expect(
      w.processOutgoingMessage(job({ idempotencyKey: "d-policy" }) as never, helpers),
    ).resolves.toBeUndefined(); // does not throw → graphile will not retry
    const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "d-policy") });
    expect(row?.status).toBe("expired");
    expect(health.markChannelNeedsReauth).not.toHaveBeenCalled();
  });

  // MQA13-B04: a human reply the platform refused must stay visible in the thread as `failed`.
  it("records a failed message row for a manual reply dropped by a policy rejection", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(new MessagingPolicyError("outside the allowed messaging window"));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-policy-manual", isManual: true, content: { text: "late hello" } }) as never, helpers);
    const failed = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "failed")));
    expect(failed.map((m) => [m.direction, m.text])).toEqual([["outbound", "late hello"]]);
  });

  // MQA14-B03: a manual DM whose send keeps failing (unclassified error, e.g. Human Agent not approved)
  // is dead-lettered after the last attempt; the thread must still show it as `failed`.
  it("records a failed message row for a manual reply on the final retry attempt", async () => {
    if (!TEST_DB) return;
    const final = { logger: { info: () => {} }, job: { id: "j", attempts: 8, max_attempts: 8 } } as never;
    provider.sendMessage.mockRejectedValueOnce(new Error("(#10) Human Agent not approved"));
    await expect(w.processOutgoingMessage(job({ idempotencyKey: "d-final-manual", isManual: true, content: { text: "never delivered" } }) as never, final)).rejects.toThrow();
    const failed = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "failed")));
    expect(failed.map((m) => [m.direction, m.text])).toEqual([["outbound", "never delivered"]]);
  });

  it("does not record a failed message row on a non-final attempt", async () => {
    if (!TEST_DB) return;
    const early = { logger: { info: () => {} }, job: { id: "j", attempts: 2, max_attempts: 8 } } as never;
    provider.sendMessage.mockRejectedValueOnce(new Error("boom"));
    await expect(w.processOutgoingMessage(job({ idempotencyKey: "d-early-manual", isManual: true }) as never, early)).rejects.toThrow();
    const failed = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "failed")));
    expect(failed.length).toBe(0);
  });

  describe("a manual reply that never goes out", () => {
    const final = { logger: { info: () => {} }, job: { id: "j", attempts: 8, max_attempts: 8 } } as never;
    const manual = () => job({ idempotencyKey: "d-again", isManual: true });
    const run = (payload: object = manual()) => w.processOutgoingMessage(payload as never, final);
    const thread = () => db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV) });
    const entries = async () => (await thread()).map((m) => [m.id, m.status, m.failure_reason]);
    const setChannel = (status: "active" | "needs_reauth" | "disabled") =>
      db.update(s.channels).set({ status }).where(eq(s.channels.id, CH));
    /** The same key sent again re-queues itself on the recorded entry; that job is run here. */
    const again = async () => {
      await run();
      const queued = await db.execute(sql`select payload from graphile_worker._private_jobs where key = 'recheck:d-again'`);
      await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
      const [next] = queued.rows as { payload: object }[];
      if (next) await run(next.payload);
    };
    const fail = async () => {
      provider.sendMessage.mockRejectedValueOnce(new Error("first reason"));
      await expect(run()).rejects.toThrow("first reason");
      return (await thread())[0]!.id;
    };

    it("turns the failed entry into the sent one when sent again", async () => {
      if (!TEST_DB) return;
      const id = await fail();
      await again();
      expect(await entries()).toEqual([[id, "sent", null]]);
    });

    it("keeps one failed entry with the new reason when it fails again", async () => {
      if (!TEST_DB) return;
      const id = await fail();
      provider.sendMessage.mockRejectedValueOnce(new Error("second reason"));
      await expect(again()).rejects.toThrow("second reason");
      expect(await entries()).toEqual([[id, "failed", "second reason"]]);
    });

    it("keeps one entry when the channel was disabled before the first attempt", async () => {
      if (!TEST_DB) return;
      await setChannel("disabled");
      await expect(run()).rejects.toThrow("disabled");
      const [{ id }] = await thread();
      await expect(again()).rejects.toThrow("disabled");
      expect((await entries()).map(([entry, status]) => [entry, status])).toEqual([[id, "failed"]]);
      await setChannel("active");
      await again();
      expect(await entries()).toEqual([[id, "sent", null]]);
    });

    it("shows the failed entry as held when the channel holds the repeated reply", async () => {
      if (!TEST_DB) return;
      const id = await fail();
      await setChannel("needs_reauth");
      await again();
      expect(await entries()).toEqual([[id, "held", null]]);
    });

    it("keeps one failed entry when the channel state cannot be saved after holding", async () => {
      if (!TEST_DB) return;
      provider.sendMessage.mockRejectedValueOnce(new TokenInvalidError("dead token"));
      health.markChannelNeedsReauth.mockRejectedValueOnce(new Error("database down"));
      await expect(run()).rejects.toThrow("database down");
      expect((await thread()).map((m) => [m.status, m.failure_reason])).toEqual([["failed", "dead token"]]);
    });
  });

  it("does not add a failed row for an automated reply dropped by policy", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(new MessagingPolicyError("outside the allowed messaging window"));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-policy-auto" }) as never, helpers);
    const failed = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "failed")));
    expect(failed.length).toBe(0);
  });

  // a platform rate-limit (429) is retryable, but only after its Retry-After window. The
  // delivery is recorded `failed` (reattemptable) and re-enqueued at that delay under a deterministic
  // per-delivery key, instead of being rethrown to burn graphile's short backoff budget and dead-letter.
  it("re-enqueues at Retry-After (without rethrow) on a rate-limit rejection", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(new RateLimitError("rate limited", 120_000));
    await expect(
      w.processOutgoingMessage(job({ idempotencyKey: "d-rl" }) as never, helpers),
    ).resolves.toBeUndefined(); // not rethrown → graphile does not also retry the current job
    const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "d-rl") });
    expect(row?.status).toBe("failed");
    const jobs = await db.execute(
      sql`select key, run_at > now() as future from graphile_worker.jobs where task_identifier = 'outgoing-message'`,
    );
    expect(jobs.rows.length).toBe(1);
    expect((jobs.rows[0] as { key: string }).key).toBe("ratelimit:d-rl");
    expect((jobs.rows[0] as { future: boolean }).future).toBe(true);
  });

  // the rate-limit retry adds a random spread on top of Retry-After, so a throttled burst
  // that all got the same value doesn't re-collide the instant the window opens. With a stubbed RNG
  // the delay is Retry-After + floor(rng * min(Retry-After, 30s)) = 10s + 5s = ~15s, not the bare 10s.
  it("adds jitter on top of Retry-After when re-enqueueing a rate-limited delivery", async () => {
    if (!TEST_DB) return;
    const rng = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      provider.sendMessage.mockRejectedValueOnce(new RateLimitError("rate limited", 10_000));
      await w.processOutgoingMessage(job({ idempotencyKey: "d-jit" }) as never, helpers);
      const r = await db.execute(sql`select extract(epoch from (run_at - now())) as secs from graphile_worker.jobs where key = 'ratelimit:d-jit'`);
      const secs = Number((r.rows[0] as { secs: number }).secs);
      expect(secs).toBeGreaterThan(12); // jittered well past the bare 10s
      expect(secs).toBeLessThan(17);
    } finally {
      rng.mockRestore();
    }
  });

  // a Retry-After of exactly 0 still gets non-zero jitter (no re-collision at delay 0).
  it("still jitters a rate-limit retry when Retry-After is 0", async () => {
    if (!TEST_DB) return;
    const rng = vi.spyOn(Math, "random").mockReturnValue(0.99);
    try {
      provider.sendMessage.mockRejectedValueOnce(new RateLimitError("rate limited", 0));
      await w.processOutgoingMessage(job({ idempotencyKey: "d-jit0" }) as never, helpers);
      const r = await db.execute(sql`select extract(epoch from (run_at - now())) as secs from graphile_worker.jobs where key = 'ratelimit:d-jit0'`);
      expect(Number((r.rows[0] as { secs: number }).secs)).toBeGreaterThan(0); // floored window → non-zero delay
    } finally {
      rng.mockRestore();
    }
  });

  // an automated send re-checks consent at delivery time: a contact who unsubscribed in the
  // window between enqueue and send is not messaged.
  it("skips an automated outgoing message to a contact unsubscribed after enqueue", async () => {
    if (!TEST_DB) return;
    await db.update(s.contacts).set({ is_subscribed: false }).where(eq(s.contacts.id, CONTACT));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-unsub" }) as never, helpers);
    expect(provider.sendMessage).not.toHaveBeenCalled();
    const sent = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "sent")));
    expect(sent.length).toBe(0);
  });

  // A human's OWN manual reply (sentByUserId) is exempt — unsubscribe governs automation, not a
  // human agent answering a live conversation.
  it("still sends a human's manual reply to an unsubscribed contact", async () => {
    if (!TEST_DB) return;
    await db.update(s.contacts).set({ is_subscribed: false }).where(eq(s.contacts.id, CONTACT));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-manual", sentByUserId: "operator-1" }) as never, helpers);
    expect(provider.sendMessage).toHaveBeenCalled();
  });

  // an API-key manual reply nulls sentByUserId (it's a users.id FK), so the human-agent
  // exemption must key on the explicit isManual flag, not sentByUserId. Both the consent re-check
  // and the send-while-paused exemption must honour it.
  it("sends an isManual reply (no sentByUserId) to an unsubscribed contact", async () => {
    if (!TEST_DB) return;
    await db.update(s.contacts).set({ is_subscribed: false }).where(eq(s.contacts.id, CONTACT));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-manual-api", isManual: true }) as never, helpers);
    expect(provider.sendMessage).toHaveBeenCalled();
  });

  it("sends an isManual reply while the channel is paused", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "paused" }).where(eq(s.channels.id, CH));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-manual-paused", isManual: true }) as never, helpers);
    expect(provider.sendMessage).toHaveBeenCalled();
  });

  it("an automated send (no isManual, no sentByUserId) to an unsubscribed contact is still dropped", async () => {
    if (!TEST_DB) return;
    await db.update(s.contacts).set({ is_subscribed: false }).where(eq(s.contacts.id, CONTACT));
    await w.processOutgoingMessage(job({ idempotencyKey: "d-auto" }) as never, helpers);
    expect(provider.sendMessage).not.toHaveBeenCalled();
  });
});

// the durable delivery state machine. The provider call sits between a committed
// `sending` claim and an atomic `sent`+persist, so neither crash window (after the provider
// accepted but before we recorded it; after recording but before local persist) produces a
// silent duplicate or loses local state.
describe("outbound delivery state machine", () => {
  const delivery = (key: string) =>
    db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, key) });
  const seedDelivery = (key: string, task: string, status: string) =>
    db.insert(s.outboundDeliveries).values({
      delivery_key: key, workspace_id: WS, channel_id: CH, task_name: task, payload: {}, status: status as never, attempts: 1,
    });

  it("records sent + platform id and persists the local message in one shot", async () => {
    if (!TEST_DB) return;
    await w.processOutgoingMessage(
      { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, idempotencyKey: "d-ok" } as never,
      helpers,
    );
    const row = await delivery("d-ok");
    expect(row?.status).toBe("sent");
    expect(row?.platform_message_id).toBe("PMID-1");
    const sent = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "sent")));
    expect(sent.length).toBe(1);
  });

  // A crash after the provider accepted but before we recorded the result leaves a `sending`
  // row. The retry must NOT re-send (that would duplicate to a real recipient) — it records
  // the ambiguity as `unknown` instead.
  it("does not re-send a message whose prior attempt was interrupted mid-send", async () => {
    if (!TEST_DB) return;
    await seedDelivery("d-crash", "outgoing-message", "sending");
    await w.processOutgoingMessage(
      { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, idempotencyKey: "d-crash" } as never,
      helpers,
    );
    expect(provider.sendMessage).not.toHaveBeenCalled();
    expect((await delivery("d-crash"))?.status).toBe("unknown");
  });

  it("does not re-send a message whose delivery is already sent (retry after the persist window)", async () => {
    if (!TEST_DB) return;
    await seedDelivery("d-done", "outgoing-message", "sent");
    await w.processOutgoingMessage(
      { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, idempotencyKey: "d-done" } as never,
      helpers,
    );
    expect(provider.sendMessage).not.toHaveBeenCalled();
    const sent = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "sent")));
    expect(sent.length).toBe(0);
  });

  it("marks failed and rethrows on a transient error, then re-sends on retry", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(new Error("network blip"));
    await expect(
      w.processOutgoingMessage(
        { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, idempotencyKey: "d-retry" } as never,
        helpers,
      ),
    ).rejects.toThrow("network blip");
    expect((await delivery("d-retry"))?.status).toBe("failed");

    await w.processOutgoingMessage(
      { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, idempotencyKey: "d-retry" } as never,
      helpers,
    );
    expect((await delivery("d-retry"))?.status).toBe("sent");
    expect(provider.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("does not re-post a comment whose prior attempt was interrupted mid-send", async () => {
    if (!TEST_DB) return;
    await db.insert(s.commentLogs).values({ channel_id: CH, workspace_id: WS, platform_comment_id: "cmt-crash", comment_text: "x" });
    await seedDelivery("d-cmt", "outgoing-comment", "sending");
    await w.processOutgoingComment({ channelId: CH, commentId: "cmt-crash", text: "r", idempotencyKey: "d-cmt" } as never, helpers);
    expect(provider.sendComment).not.toHaveBeenCalled();
    expect((await delivery("d-cmt"))?.status).toBe("unknown");
  });

  it("does not re-send a private reply whose prior attempt was interrupted mid-send", async () => {
    if (!TEST_DB) return;
    await seedDelivery("d-pr", "outgoing-private-reply", "sending");
    await w.processOutgoingPrivateReply(
      { channelId: CH, conversationId: CONV, commentId: "cmt-pr-crash", text: "x", idempotencyKey: "d-pr" } as never,
      helpers,
    );
    expect(provider.sendPrivateReply).not.toHaveBeenCalled();
    expect((await delivery("d-pr"))?.status).toBe("unknown");
  });

  const reply = (key: string, jobId: string) =>
    w.processOutgoingMessage(
      { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, isManual: true, idempotencyKey: key } as never,
      { logger: { info: () => {} }, job: { id: jobId, attempts: 1, max_attempts: 3 } } as never,
    );
  const thread = () => db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV) });
  // Holds every job between its first ledger read and its claim until all `count` jobs got there.
  const lineUpBeforeClaim = (count: number) => {
    const find = db.query.channels.findFirst.bind(db.query.channels);
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    return vi.spyOn(db.query.channels, "findFirst").mockImplementation(((query: never) => {
      if (++arrived === count) release();
      return gate.then(() => find(query));
    }) as never);
  };
  // The first provider call stays open until the test settles it.
  const slowSend = () => {
    let entered!: () => void;
    let accept!: () => void;
    let refuse!: (error: Error) => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    provider.sendMessage.mockImplementationOnce(() => new Promise((resolve, reject) => {
      accept = () => resolve({ platformMessageId: "PMID-SLOW" });
      refuse = reject;
      entered();
    }));
    return { started, accept: () => accept(), refuse: (error: Error) => refuse(error) };
  };

  it("sends once per key when two jobs for each of 80 keys run side by side", async () => {
    if (!TEST_DB) return;
    let sends = 0;
    provider.sendMessage.mockImplementation(async () => ({ platformMessageId: `PAR-${++sends}` }));
    const spy = lineUpBeforeClaim(160);
    try {
      const results = await Promise.allSettled(Array.from({ length: 80 }, (_, i) => [reply(`par-${i}`, `a${i}`), reply(`par-${i}`, `b${i}`)]).flat());
      expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(provider.sendMessage).toHaveBeenCalledTimes(80);
    const rows = await db.query.outboundDeliveries.findMany({ where: eq(s.outboundDeliveries.channel_id, CH) });
    expect(rows.filter((row) => row.status === "sent")).toHaveLength(80);
    expect(await thread()).toHaveLength(80);
  });

  it("leaves another job's send in progress alone", async () => {
    if (!TEST_DB) return;
    const send = slowSend();
    const first = reply("slow", "one");
    await send.started;
    await reply("slow", "two");
    expect((await delivery("slow"))?.status).toBe("sending");
    send.accept();
    await first;
    expect((await delivery("slow"))?.status).toBe("sent");
    expect(provider.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("retries once after a transient error although another job came in meanwhile", async () => {
    if (!TEST_DB) return;
    const send = slowSend();
    const first = reply("blip", "one").catch((e: Error) => e.message);
    await send.started;
    await reply("blip", "two");
    send.refuse(new Error("network blip"));
    expect(await first).toBe("network blip");
    await reply("blip", "one");
    expect((await delivery("blip"))?.status).toBe("sent");
    expect(provider.sendMessage).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the job that claimed it comes back", "one", 0],
    ["another job finds a claim too old to be running", "two", 5 * 3_600_000],
  ])("marks an interrupted send unknown when %s", async (_case, jobId, age) => {
    if (!TEST_DB) return;
    await db.insert(s.outboundDeliveries).values({
      delivery_key: "dead", workspace_id: WS, channel_id: CH, task_name: "outgoing-message",
      payload: { claimJobId: "one" }, status: "sending", attempts: 1, updated_at: new Date(Date.now() - age),
    });
    await reply("dead", jobId);
    expect(provider.sendMessage).not.toHaveBeenCalled();
    expect((await delivery("dead"))?.status).toBe("unknown");
  });

  it("releases a held delivery once when two jobs pick it up together", async () => {
    if (!TEST_DB) return;
    await seedDelivery("held-twice", "outgoing-message", "held");
    const spy = lineUpBeforeClaim(2);
    try {
      await Promise.all([reply("held-twice", "one"), reply("held-twice", "two")]);
    } finally {
      spy.mockRestore();
    }
    expect(provider.sendMessage).toHaveBeenCalledTimes(1);
    expect((await delivery("held-twice"))?.status).toBe("sent");
    expect(await thread()).toHaveLength(1);
  });

  // Runs every job that is due, the way the worker process would; `dueNow` first moves delayed jobs up.
  // A run beside one that is held mid-send leaves the waiting for finished jobs to that one.
  let running = 0;
  const runQueue = async (dueNow = false) => {
    if (dueNow) await db.execute(sql`update graphile_worker._private_jobs set run_at = now() where locked_at is null`);
    const { runOnce } = await import("graphile-worker");
    running++;
    await runOnce({ connectionString: TEST_DB!, taskList: { "outgoing-message": w.processOutgoingMessage as never } }).finally(() => { running--; });
    if (!running) await settledJobs(db.$client);
  };
  const recheckDelaySeconds = async (key: string) => {
    const r = await db.execute(sql`select extract(epoch from run_at - now())::int as s from graphile_worker.jobs where key = ${`recheck:${key}`}`);
    return (r.rows[0] as { s: number } | undefined)?.s;
  };

  describe("a repeated request", () => {
    const RAW = "sk_live_recheck_manual_reply_key_0123456";
    const post = async () => {
      const { POST } = await import("@/server/handlers/v1/conversations/[conversationId]/messages/route");
      const res = await POST(new Request(`http://x/api/v1/conversations/${CONV}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${RAW}`, "content-type": "application/json", "Idempotency-Key": "again" },
        body: JSON.stringify({ text: "hi" }),
      }), { params: Promise.resolve({ conversationId: CONV }) });
      expect(res.status).toBe(201);
    };
    const row = async () => (await db.query.outboundDeliveries.findMany({ where: eq(s.outboundDeliveries.channel_id, CH) }))[0];

    beforeEach(async () => {
      if (!TEST_DB) return;
      // This file stubs encryption; the licence token has to survive being stored.
      const stored = vi.spyOn(await import("@/lib/crypto"), "encryptString").mockImplementation((value: string) => value);
      await (await import("@/lib/license/__fixtures__/license-instance")).licenseInstance();
      stored.mockRestore();
      await db.update(s.conversations).set({ last_inbound_at: new Date() }).where(eq(s.conversations.id, CONV));
      await db.insert(s.apiKeys).values({ workspace_id: WS, name: "k", key_hash: createHash("sha256").update(RAW).digest("hex"), key_prefix: "sk_live_rech" });
    });
    afterEach(async () => {
      if (TEST_DB) await db.delete(s.instanceLicense);
    });

    const setChannel = (status: "active" | "needs_reauth" | "paused") => db.update(s.channels).set({ status }).where(eq(s.channels.id, CH));

    it.each([
      ["active again without a drain", "active"],
      ["paused, as a person is repeating it", "paused"],
    ] as const)("sends a parked reply once when the channel is %s", async (_case, status) => {
      if (!TEST_DB) return;
      await setChannel("needs_reauth");
      await post();
      await runQueue();
      expect((await thread()).map((m) => m.status)).toEqual(["held"]);
      await setChannel(status);
      await post();
      await runQueue();
      expect(provider.sendMessage).toHaveBeenCalledTimes(1);
      expect((await thread()).map((m) => m.status)).toEqual(["sent"]);
    });

    // Leaves the first job inside the provider call after a second request has been worked off.
    const repeatMidSend = async () => {
      const send = slowSend();
      await post();
      const first = runQueue();
      await send.started;
      await post();
      await runQueue();
      const key = (await row()).delivery_key;
      expect(await recheckDelaySeconds(key)).toBeGreaterThan(50);
      return { send, first };
    };

    it("sends the reply later when the first send fails", async () => {
      if (!TEST_DB) return;
      const { send, first } = await repeatMidSend();
      send.refuse(new Error("network blip"));
      await first;
      await runQueue(true);
      expect((await row()).status).toBe("sent");
      expect(provider.sendMessage).toHaveBeenCalledTimes(2);
      expect((await thread()).map((m) => m.status)).toEqual(["sent"]);
    });

    it("ends without sending when the first send succeeds", async () => {
      if (!TEST_DB) return;
      const { send, first } = await repeatMidSend();
      send.accept();
      await first;
      await runQueue(true);
      expect((await row()).status).toBe("sent");
      expect(provider.sendMessage).toHaveBeenCalledTimes(1);
      expect(await thread()).toHaveLength(1);
      expect(await jobCount("outgoing-message")).toBe(0);
    });

    it("marks the reply unknown, without sending again, when the first send never returns", async () => {
      if (!TEST_DB) return;
      const { send, first } = await repeatMidSend();
      await db.execute(sql`update outbound_deliveries set updated_at = updated_at - interval '5 hours'`);
      await runQueue(true);
      expect((await row()).status).toBe("unknown");
      expect(provider.sendMessage).toHaveBeenCalledTimes(1);
      send.refuse(new Error("test over"));
      await first;
    });
  });

  // A job that read the ledger before the claim and finds the channel down afterwards.
  it.each([
    ["is in progress", false, "sending"],
    ["has finished", true, "sent"],
  ])("does not park a delivery whose send by another job %s", async (_case, finishFirst, status) => {
    if (!TEST_DB) return;
    const find = db.query.channels.findFirst.bind(db.query.channels);
    let reached!: () => void;
    let release!: () => void;
    const atGate = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(db.query.channels, "findFirst").mockImplementationOnce(((query: never) => {
      reached();
      return gate.then(() => find(query));
    }) as never);
    const alerts = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert");
    const send = slowSend();
    const late = reply("park", "late");
    await atGate;
    const first = reply("park", "one");
    await send.started;
    if (finishFirst) {
      send.accept();
      await first;
    }
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    release();
    await late;
    spy.mockRestore();
    expect((await delivery("park"))?.status).toBe(status);
    expect((await thread()).filter((m) => m.status === "held")).toEqual([]);
    expect(alerts).not.toHaveBeenCalled();
    expect(await recheckDelaySeconds("park")).toBeGreaterThan(50);

    await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.id, CH));
    await (await import("@/lib/channels/drain")).drainChannel(CH);
    await runQueue(true);
    send.accept();
    await first;
    expect(provider.sendMessage).toHaveBeenCalledTimes(1);
    expect((await thread()).map((m) => m.status)).toEqual(["sent"]);
    alerts.mockRestore();
  });

  it("sends with the token connected during inline refresh", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date() }).where(eq(s.conversations.id, CONV));
    provider.requiresTokenRefresh.mockReturnValue(true);
    decryptTokens.mockReturnValueOnce({ access_token: "old", expires_at: 1 } as { access_token: string })
      .mockReturnValueOnce({ access_token: "replacement" });
    provider.refreshToken.mockImplementationOnce(async () => {
      await db.update(s.channels).set({ token_encrypted: "replacement" }).where(eq(s.channels.id, CH));
      return { access_token: "late" };
    });
    await reply("reconnect", "one");
    expect(provider.sendMessage.mock.calls[0]).toContainEqual({ access_token: "replacement" });
    expect((await db.query.channels.findFirst({ where: eq(s.channels.id, CH) }))?.token_encrypted).toBe("replacement");
  });

  it.each(["replacement", "refresh", "current"])("handles a rejected message token after %s", async (mode) => {
    if (!TEST_DB) return;
    await useRealReauth();
    const alerts = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert").mockResolvedValue();
    onTestFinished(() => alerts.mockRestore());
    await db.update(s.conversations).set({ last_inbound_at: new Date() }).where(eq(s.conversations.id, CONV));
    if (mode === "refresh") {
      provider.requiresTokenRefresh.mockReturnValue(true);
      decryptTokens.mockReturnValueOnce({ access_token: "old", expires_at: 1 } as { access_token: string });
      provider.refreshToken.mockResolvedValueOnce({ access_token: "fresh" });
    }
    provider.sendMessage.mockImplementationOnce(async () => {
      if (mode === "replacement") await db.update(s.channels).set({ token_encrypted: "replacement" }).where(eq(s.channels.id, CH));
      throw new TokenInvalidError("dead");
    });
    await reply("reconnect", "one");
    expect((await delivery("reconnect"))?.status).toBe("held");
    expect((await db.query.channels.findFirst({ where: eq(s.channels.id, CH) }))?.status).toBe(mode === "replacement" ? "active" : "needs_reauth");
    expect(await jobCount("drain-channel")).toBe(mode === "replacement" ? 1 : 0);
    if (mode === "replacement") expect(alerts).not.toHaveBeenCalled();
    if (mode === "refresh") expect(provider.refreshToken).toHaveBeenCalledOnce();
    if (mode !== "replacement") return;
    await (await import("@/lib/channels/drain")).drainChannel(CH);
    await runQueue(true);
    expect(provider.sendMessage).toHaveBeenCalledTimes(2);
    expect((await thread()).map(m => m.status)).toEqual(["sent"]);
  });

  it("parks its own send on a dead token and the drain sends it once", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(new TokenInvalidError("dead"));
    await reply("own-token", "one");
    expect((await delivery("own-token"))?.status).toBe("held");
    expect((await thread()).map((m) => m.status)).toEqual(["held"]);
    await (await import("@/lib/channels/drain")).drainChannel(CH);
    await runQueue(true);
    expect((await delivery("own-token"))?.status).toBe("sent");
    expect(provider.sendMessage).toHaveBeenCalledTimes(2);
    expect((await thread()).map((m) => m.status)).toEqual(["sent"]);
  });

  it("leaves a parked inbox row to the drain when another job finds it", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await reply("parked", "one");
    await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.id, CH));
    await reply("parked", "two");
    expect(provider.sendMessage).not.toHaveBeenCalled();
    expect((await thread()).map((m) => m.status)).toEqual(["held"]);
  });

  it("keeps one inbox entry when the drained send fails and another job for the key runs", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await reply("drained", "one");
    await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.id, CH));
    provider.sendMessage.mockRejectedValueOnce(new Error("network blip"));
    await (await import("@/lib/channels/drain")).drainChannel(CH);
    await runQueue();
    expect((await delivery("drained"))?.status).toBe("failed");
    await reply("drained", "two");
    await runQueue();
    expect((await delivery("drained"))?.status).toBe("sent");
    expect(provider.sendMessage).toHaveBeenCalledTimes(2); // the refused attempt and one send
    expect((await thread()).map((m) => m.status)).toEqual(["sent"]);
  });

  it("keeps an automated reply parked, with no job left over, while the channel is paused", async () => {
    if (!TEST_DB) return;
    const automated = () => w.processOutgoingMessage(
      { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, idempotencyKey: "auto" } as never,
      helpers,
    );
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await automated();
    await db.update(s.channels).set({ status: "paused" }).where(eq(s.channels.id, CH));
    await automated();
    await runQueue();
    expect(provider.sendMessage).not.toHaveBeenCalled();
    expect((await delivery("auto"))?.status).toBe("held");
    expect((await thread()).map((m) => m.status)).toEqual(["held"]);
    expect(await jobCount("outgoing-message")).toBe(0);
  });

  // The age of a claim must not depend on the time zone the database runs in.
  it("treats a fresh claim as fresh when the database runs behind UTC", async () => {
    if (!TEST_DB) return;
    await db.execute(sql`alter table outbound_deliveries alter column updated_at set default (now() at time zone 'America/New_York')`);
    try {
      const send = slowSend();
      const first = reply("tz", "one");
      await send.started;
      await reply("tz", "two");
      expect((await delivery("tz"))?.status).toBe("sending");
      send.accept();
      await first;
    } finally {
      await db.execute(sql`alter table outbound_deliveries alter column updated_at set default now()`);
    }
  });

  // if the token-invalid handler's own park bookkeeping fails, the delivery must NOT
  // be left stuck in `sending` (a retry would drop it as an `unknown` crash). It is demoted to
  // `failed` (reattemptable) and the error rethrown so the retry re-sends.
  it("demotes to failed (not stuck sending) when the token-invalid park bookkeeping throws", async () => {
    if (!TEST_DB) return;
    const { runDelivery } = await import("./delivery");
    await expect(
      runDelivery({
        deliveryKey: "d-tokfail",
        channelId: CH,
        taskName: "outgoing-message",
        payload: { contactId: CONTACT },
        helpers,
        send: async () => {
          throw new TokenInvalidError("dead");
        },
        onSent: async () => {},
        onHeld: async () => {
          throw new Error("park failed");
        },
      }),
    ).rejects.toThrow("park failed");
    expect((await delivery("d-tokfail"))?.status).toBe("failed");
  });
});

// every outbound type parks the FULL typed operation on the ledger when the channel
// is down, so a drain can replay the exact operation (right task, addressing, content) once.
describe("typed held parking + replay", () => {
  const heldDelivery = (key: string) =>
    db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, key) });

  it("parks a comment as a typed held delivery when the breaker is open", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processOutgoingComment({ channelId: CH, commentId: "CMT-H", text: "ty", idempotencyKey: "h-cmt" } as never, helpers);
    expect(provider.sendComment).not.toHaveBeenCalled();
    const row = await heldDelivery("h-cmt");
    expect(row?.status).toBe("held");
    expect(row?.task_name).toBe("outgoing-comment");
    expect((row?.payload as { commentId?: string }).commentId).toBe("CMT-H");
  });

  it("parks a comment as a typed held delivery on an invalid token", async () => {
    if (!TEST_DB) return;
    provider.sendComment.mockRejectedValueOnce(new TokenInvalidError("dead"));
    await db.insert(s.commentLogs).values({ channel_id: CH, workspace_id: WS, platform_comment_id: "CMT-T", comment_text: "x" });
    await w.processOutgoingComment({ channelId: CH, commentId: "CMT-T", text: "ty", idempotencyKey: "t-cmt" } as never, helpers);
    expect(health.markChannelNeedsReauth).toHaveBeenCalled();
    const row = await heldDelivery("t-cmt");
    expect(row?.status).toBe("held");
    expect(row?.task_name).toBe("outgoing-comment");
  });

  it("parks a private reply (with comment id + linked inbox row) when the breaker is open", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processOutgoingPrivateReply({ channelId: CH, conversationId: CONV, commentId: "CMT-PR", text: "via DM", idempotencyKey: "h-pr" } as never, helpers);
    expect(provider.sendPrivateReply).not.toHaveBeenCalled();
    const row = await heldDelivery("h-pr");
    expect(row?.status).toBe("held");
    expect(row?.task_name).toBe("outgoing-private-reply");
    const payload = row?.payload as { commentId?: string; heldMessageId?: string };
    expect(payload.commentId).toBe("CMT-PR");
    expect(payload.heldMessageId).toBeTruthy(); // points back at the parked inbox row
  });

  it("parks a follow-gate when the breaker is open", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processFollowGate(
      { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, followed: { text: "guide" }, notFollowed: { text: "follow first" }, idempotencyKey: "h-fg" } as never,
      helpers,
    );
    expect(await jobCount("outgoing-message")).toBe(0); // nothing dispatched while down
    const row = await heldDelivery("h-fg");
    expect(row?.status).toBe("held");
    expect(row?.task_name).toBe("follow-gate");
  });

  it("replays a parked private reply as a private reply (not a flattened DM)", async () => {
    if (!TEST_DB) return;
    // Park it.
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processOutgoingPrivateReply({ channelId: CH, conversationId: CONV, commentId: "CMT-RP", text: "via DM", idempotencyKey: "r-pr" } as never, helpers);
    const parked = await heldDelivery("r-pr");
    // Channel recovers; drain re-dispatches the SAME stored payload back to the same worker.
    await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.id, CH));
    await w.processOutgoingPrivateReply(parked!.payload as never, helpers);
    expect(provider.sendPrivateReply).toHaveBeenCalledTimes(1);
    expect(provider.sendMessage).not.toHaveBeenCalled();
    expect((await heldDelivery("r-pr"))?.status).toBe("sent");
    // The parked inbox row was flipped in place — no duplicate sent row.
    const sent = await db.select().from(s.messages).where(and(eq(s.messages.conversation_id, CONV), eq(s.messages.status, "sent")));
    expect(sent.length).toBe(1);
  });

  it.each([false, true])("shows a refused private reply once in the DM thread (held first: %s)", async (held) => {
    if (!TEST_DB) return;
    const { FacebookProvider } = await import("@/lib/platforms/facebook");
    const [comment] = await db.insert(s.conversations).values({
      workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook", thread_type: "comment", thread_ref: "POST-R",
    }).returning();
    const key = "refused-private";
    const job = { channelId: CH, conversationId: comment.id, contactId: CONTACT, commentId: "CMT-R", text: "via DM", idempotencyKey: key };
    let parkedId: string | undefined;
    if (held) {
      await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
      await w.processOutgoingPrivateReply(job, helpers);
      const parked = await heldDelivery(key);
      expect(parked?.status).toBe("held");
      parkedId = (parked!.payload as { heldMessageId: string }).heldMessageId;
      expect(parkedId).toBeTruthy();
      await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.id, CH));
    }
    const graph = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ error: { code: 10 } }, { status: 400 }));
    onTestFinished(() => { graph.mockRestore(); });
    const facebook = new FacebookProvider();
    provider.sendPrivateReply.mockImplementationOnce(facebook.sendPrivateReply.bind(facebook));
    const payload = { ...job, heldMessageId: parkedId };
    for (let attempt = 0; attempt < 2; attempt++) {
      await w.processOutgoingPrivateReply(payload, helpers);
      expect(graph).toHaveBeenCalledTimes(1);
      expect(provider.sendPrivateReply).toHaveBeenCalledTimes(1);
      expect((await heldDelivery(key))?.status).toBe("expired");
      const rows = await db.select().from(s.messages).where(eq(s.messages.text, job.text));
      expect(rows).toMatchObject([{
        ...(held ? { id: parkedId } : {}), conversation_id: CONV, direction: "outbound", status: "failed",
        failure_reason: "Facebook private reply: rejected by platform private-reply policy",
      }]);
    }
  });

  it("replays a parked comment as a comment, exactly once", async () => {
    if (!TEST_DB) return;
    await db.insert(s.commentLogs).values({ channel_id: CH, workspace_id: WS, platform_comment_id: "CMT-RC", comment_text: "x" });
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processOutgoingComment({ channelId: CH, commentId: "CMT-RC", text: "ty", idempotencyKey: "r-cmt" } as never, helpers);
    const parked = await heldDelivery("r-cmt");
    await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.id, CH));
    await w.processOutgoingComment(parked!.payload as never, helpers);
    expect(provider.sendComment).toHaveBeenCalledTimes(1);
    expect((await heldDelivery("r-cmt"))?.status).toBe("sent");
  });
});

describe("outgoing-comment worker", () => {
  it("posts a reply and marks the comment log reply_sent, persisting the new comment id", async () => {
    if (!TEST_DB) return;
    await db.insert(s.commentLogs).values({ channel_id: CH, workspace_id: WS, platform_comment_id: "cmt-out", comment_text: "x" });
    await w.processOutgoingComment({ channelId: CH, commentId: "cmt-out", text: "reply", idempotencyKey: "d-cmt-out" } as never, helpers);
    expect(provider.sendComment).toHaveBeenCalled();
    const log = await db.select().from(s.commentLogs).where(eq(s.commentLogs.platform_comment_id, "cmt-out"));
    expect(log[0].reply_sent).toBe(true);
    // the posted comment's id is captured on the delivery ledger (reliably populated).
    const del = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "d-cmt-out") });
    expect(del?.platform_message_id).toBe("CMT-PMID");
  });
  it("keeps one failed entry when the channel state cannot be saved after holding", async () => {
    if (!TEST_DB) return;
    provider.sendComment.mockRejectedValueOnce(new TokenInvalidError("dead token"));
    health.markChannelNeedsReauth.mockRejectedValueOnce(new Error("database down"));
    const job = {
      workspaceId: WS, channelId: CH, contactId: CONTACT, conversationId: CONV, commentId: "cmt-twice", text: "thanks",
      manualReplyAt: new Date().toISOString(), idempotencyKey: "d-comment-twice",
    };
    const final = { logger: { info: () => {} }, job: { id: "j", attempts: 8, max_attempts: 8 } } as never;
    await expect(w.processOutgoingComment(job as never, final)).rejects.toThrow("database down");
    const thread = await db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV) });
    expect(thread.map((m) => [m.status, m.failure_reason])).toEqual([["failed", "dead token"]]);
  });
});

describe("outgoing-first-comment worker (FIRSTCOMMENT1)", () => {
  it.each(["sent", "failed", "expired", "retry"] as const)("notifies the integrator of the first-comment %s result", async (outcome) => {
    const recorded = recordedWebhook.events.find((event) => event.type === "post.published")!;
    const [delivery] = await db.insert(s.deliveries).values({
      workspace_id: WS, channel_id: CH, format: "image", status: "sent",
      payload: {}, provider_handle: recorded.data.providerHandle,
      scheduled_at: new Date(), run_at: new Date(),
    }).returning();
    const [post] = await db.insert(s.posts).values({ workspace_id: WS, platform: "facebook", delivery_id: delivery.id, status: "published" }).returning();
    const job = { channelId: CH, postId: recorded.data.providerHandle!, text: "First comment", idempotencyKey: `first-comment:${delivery.id}` };
    if (outcome === "sent") provider.commentOnPost.mockResolvedValueOnce({ platformMessageId: recordedWebhook.firstComment.commentId });
    else provider.commentOnPost.mockRejectedValueOnce(outcome === "expired" ? new MessagingPolicyError("Comment unavailable") : new Error("Comment unavailable"));
    const finalHelpers = { logger: { info() {} }, job: { attempts: outcome === "retry" ? 1 : 8, max_attempts: 8 } } as never;
    if (outcome === "sent" || outcome === "expired") await w.processOutgoingFirstComment(job, finalHelpers);
    else await expect(w.processOutgoingFirstComment(job, finalHelpers)).rejects.toThrow("Comment unavailable");
    const events = await db.select().from(s.events).where(and(eq(s.events.workspace_id, WS), eq(s.events.subject_id, post.id), eq(s.events.type, "post.first_comment")));
    if (outcome === "retry") { expect(events).toHaveLength(0); return; }
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      workspaceId: WS, channelId: CH, platform: "facebook", deliveryId: delivery.id,
      firstComment: outcome === "sent" ? { status: "sent", commentId: recordedWebhook.firstComment.commentId } : { status: "failed", reason: "Comment unavailable" },
    });
    if (outcome === "sent") {
      await w.processOutgoingFirstComment(job, finalHelpers);
      expect(await db.select().from(s.events).where(and(eq(s.events.subject_id, post.id), eq(s.events.type, "post.first_comment")))).toHaveLength(1);
    }
  });

  it("posts a top-level comment on the published post via commentOnPost and records the delivery", async () => {
    if (!TEST_DB) return;
    await w.processOutgoingFirstComment(
      { channelId: CH, postId: "POST_PUB_1", text: "Link in comments 👇", idempotencyKey: "d-first-1" } as never,
      helpers,
    );
    expect(provider.commentOnPost).toHaveBeenCalledWith({ access_token: "x" }, "POST_PUB_1", "Link in comments 👇");
    const del = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "d-first-1") });
    expect(del?.status).toBe("sent");
    expect(del?.task_name).toBe("outgoing-first-comment");
    expect(del?.platform_message_id).toBe("FIRST-PMID");
  });

  it("is idempotent: re-running the same delivery key does not double-post", async () => {
    if (!TEST_DB) return;
    const job = { channelId: CH, postId: "POST_PUB_2", text: "First!", idempotencyKey: "d-first-2" } as never;
    await w.processOutgoingFirstComment(job, helpers);
    await w.processOutgoingFirstComment(job, helpers);
    expect(provider.commentOnPost).toHaveBeenCalledTimes(1);
  });
});

describe("outgoing-first-comment worker on X", () => {
  type Doc = { status: number; body: unknown; headers?: Record<string, string> };
  const answer = (doc: Doc) => async () => Response.json(doc.body, { status: doc.status, headers: doc.headers });
  const fetcher = vi.fn();
  beforeEach(async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ platform: "twitter" }).where(eq(s.channels.id, CH));
    fetcher.mockReset();
    vi.stubGlobal("fetch", fetcher);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function run(text = "Link in the comments", times = 2) {
    const [delivery] = await db.insert(s.deliveries).values({ workspace_id: WS, channel_id: CH, format: "text", status: "sent", payload: {}, scheduled_at: new Date(), run_at: new Date() }).returning();
    const [post] = await db.insert(s.posts).values({ workspace_id: WS, platform: "x", delivery_id: delivery!.id, status: "published" }).returning();
    const key = `first-comment:${delivery!.id}`;
    for (let i = 0; i < times; i++) await w.processOutgoingFirstComment({ channelId: CH, postId: "1445880548472328192", text, idempotencyKey: key }, helpers);
    const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, key) });
    const events = await db.select().from(s.events).where(and(eq(s.events.subject_id, post!.id), eq(s.events.type, "post.first_comment")));
    const channel = await db.query.channels.findFirst({ where: eq(s.channels.id, CH) });
    return { key, row, events: events.map((e) => (e.payload as { firstComment: unknown }).firstComment), channel };
  }

  it("replies to the published post once", async () => {
    if (!TEST_DB) return;
    fetcher.mockImplementation(answer(xDocs.x.createReply));
    const { row } = await run();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({ text: "Link in the comments", reply: { in_reply_to_tweet_id: "1445880548472328192" } });
    expect([row?.status, row?.platform_message_id]).toEqual(["sent", xDocs.x.createReply.body.data.id]);
  });

  it.each([
    ["a 500", async () => Response.json({}, { status: 500 })],
    ["a 503 with a wait", async () => Response.json({}, { status: 503, headers: { "retry-after": "5" } })],
    ["a timeout", async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }],
    ["an answer without an id", answer({ status: 201, body: { data: {} } })],
  ])("never repeats a comment after %s and asks to check the post", async (_name, response) => {
    if (!TEST_DB) return;
    fetcher.mockImplementation(response);
    const { row, events } = await run();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(row?.status).toBe("unknown");
    expect(events).toEqual([expect.objectContaining({ status: "failed", reason: expect.stringContaining("Delivery unknown, check the post") })]);
  });

  it("waits as long as X asks after a 429", async () => {
    if (!TEST_DB) return;
    fetcher.mockImplementation(answer(xDocs.x.rateLimited));
    const before = Date.now();
    const { key, row } = await run(undefined, 1);
    expect(row?.status).toBe("failed");
    const [job] = (await db.execute(sql`select run_at from graphile_worker._private_jobs where key = ${`ratelimit:${key}`}`)).rows;
    expect(new Date(job!.run_at as string).getTime()).toBeGreaterThanOrEqual(before + 42_000);
  });

  it("keeps the comment waiting and asks to reconnect after a 401", async () => {
    if (!TEST_DB) return;
    fetcher.mockImplementation(answer(xDocs.x.unauthorized));
    const { row } = await run(undefined, 1);
    expect(row?.status).toBe("held");
    expect(health.markChannelNeedsReauth).toHaveBeenCalled();
  });

  it.each([["forbidden", "permission"], ["paymentRequired", "credits"]] as const)("gives up with a reason when X answers %s", async (name, reason) => {
    if (!TEST_DB) return;
    fetcher.mockImplementation(answer(xDocs.x[name]));
    const { row, events, channel } = await run();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(row?.status).toBe("expired");
    expect(events).toEqual([expect.objectContaining({ status: "failed", reason: expect.stringContaining(reason) })]);
    expect(channel?.status).toBe("active");
    expect(health.markChannelNeedsReauth).not.toHaveBeenCalled();
  });

  it("does not send a comment that is too long and says how much to shorten it", async () => {
    if (!TEST_DB) return;
    const { row, events } = await run("a".repeat(290));
    expect(fetcher).not.toHaveBeenCalled();
    expect(row?.status).toBe("expired");
    expect(events).toEqual([expect.objectContaining({ reason: expect.stringContaining("shorten it by 10 characters") })]);
  });
});

describe("outgoing-first-comment worker on Threads", () => {
  type Doc = { status: number; body: unknown };
  const th = xDocs.threads;
  const fetcher = vi.fn();
  beforeEach(async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ platform: "threads" }).where(eq(s.channels.id, CH));
    fetcher.mockReset();
    vi.stubGlobal("fetch", fetcher);
  });
  afterEach(() => vi.unstubAllGlobals());
  function answers(publish: Doc | Error, create: Doc = th.createContainer) {
    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      const step = String(url).includes("threads_publish") ? publish : init?.method === "POST" ? create : th.containerFinished;
      if (step instanceof Error) throw step;
      return Response.json(step.body, { status: step.status });
    });
  }
  async function run(times = 2) {
    const key = `d-threads-${Math.random()}`;
    for (let i = 0; i < times; i++) await w.processOutgoingFirstComment({ channelId: CH, postId: "18000000000000001", text: "Link in the comments", idempotencyKey: key }, helpers);
    const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, key) });
    const channel = await db.query.channels.findFirst({ where: eq(s.channels.id, CH) });
    return { key, row, channel };
  }
  const published = () => fetcher.mock.calls.filter(([url]) => String(url).includes("threads_publish")).length;

  it("publishes the reply once", async () => {
    if (!TEST_DB) return;
    answers(th.publish);
    const { row } = await run();
    expect(published()).toBe(1);
    expect([row?.status, row?.platform_message_id]).toEqual(["sent", th.publish.body.id]);
  });
  it.each([["a 500", { status: 500, body: {} }], ["a 503 with a null body", { status: 503, body: null }], ["an abort", new DOMException("aborted", "AbortError")], ["no id", { status: 200, body: {} }]])(
    "never publishes again after %s", async (_name, publish) => {
      if (!TEST_DB) return;
      answers(publish);
      const { row } = await run();
      expect(published()).toBe(1);
      expect(row?.status).toBe("unknown");
    });
  it("leaves the comment for a retry when nothing was published", async () => {
    if (!TEST_DB) return;
    answers(th.publish, { status: 500, body: {} });
    await expect(run(1)).rejects.toThrow("Threads could not prepare the comment.");
    expect(published()).toBe(0);
  });
  it("waits after a rate limit", async () => {
    if (!TEST_DB) return;
    answers(th.rateLimited);
    const { key, row } = await run(1);
    expect(row?.status).toBe("failed");
    expect((await db.execute(sql`select 1 from graphile_worker._private_jobs where key = ${`ratelimit:${key}`}`)).rows).toHaveLength(1);
  });
  it("keeps the comment waiting after an expired token", async () => {
    if (!TEST_DB) return;
    answers(th.tokenExpired);
    expect((await run(1)).row?.status).toBe("held");
    expect(health.markChannelNeedsReauth).toHaveBeenCalled();
  });
  it("gives up without permission and leaves the channel active", async () => {
    if (!TEST_DB) return;
    answers(th.publish, th.noPermission);
    const { row, channel } = await run();
    expect(row?.status).toBe("expired");
    expect(row?.last_error).toContain("Allow comments on Threads");
    expect(published()).toBe(0);
    expect(channel?.status).toBe("active");
    expect(health.markChannelNeedsReauth).not.toHaveBeenCalled();
  });
});

describe("outgoing-first-comment worker on X", () => {
  const fetcher = vi.fn();
  beforeEach(async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ platform: "twitter" }).where(eq(s.channels.id, CH));
    fetcher.mockReset();
    vi.stubGlobal("fetch", fetcher);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["a dropped connection", () => { throw new TypeError("fetch failed"); }],
    ["a timeout", () => { throw new DOMException("timed out", "TimeoutError"); }],
    ["a null body", () => new Response("null", { status: 201 })],
    ["an unreadable body", () => new Response("<", { status: 201 })],
  ])("sends at most one reply after %s", async (_name, answer) => {
    if (!TEST_DB) return;
    fetcher.mockImplementation(async () => answer());
    const key = `d-x-${Math.random()}`;
    for (let i = 0; i < 2; i++) {
      await w.processOutgoingFirstComment({ channelId: CH, postId: "1445880548472328192", text: "Link", idempotencyKey: key }, helpers).catch(() => {});
    }
    const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, key) });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(row?.status).toBe("unknown");
  });
});

describe("sequence-step worker", () => {
  // Meta steps are only sent inside the 24 h window; keep the shared conversation fresh for the tests below.
  beforeEach(async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date() }).where(eq(s.conversations.id, CONV));
  });
  const seedEnrollment = async (steps: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) => {
    const [seq] = await db.insert(s.sequences).values({
      workspace_id: WS, name: "Seq", status: "active", steps,
    }).returning({ id: s.sequences.id });
    const [enr] = await db.insert(s.sequenceEnrollments).values({
      sequence_id: seq.id, contact_id: CONTACT, channel_id: CH, status: "active", current_step_index: 0,
      steps_snapshot: steps, ...over,
    }).returning({ id: s.sequenceEnrollments.id });
    return { seqId: seq.id, enrId: enr.id };
  };

  it("sends a message step and advances / completes", async () => {
    if (!TEST_DB) return;
    const { enrId } = await seedEnrollment([{ type: "message", content: "hi" }]);

    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);

    expect(await jobCount("outgoing-message")).toBe(1);
    const after = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });
    expect(after?.status).toBe("completed");
  });

  // Meta rejects a RESPONSE message outside the 24 h window (terminal error 2018278), so a due step
  // must not reach Meta: it is skipped with a visible reason, and the drip moves on.
  it("skips a Meta step outside the 24h window with a recorded reason (no outbound job)", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date(Date.now() - 30 * 3_600_000) }).where(eq(s.conversations.id, CONV));
    const { enrId } = await seedEnrollment([{ type: "message", content: "late" }, { type: "message", content: "next" }]);
    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);
    expect(await jobCount("outgoing-message")).toBe(0);
    const after = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });
    expect(after?.current_step_index).toBe(1);
    expect(after?.last_skip_reason).toMatch(/24 ?h/);
    expect(await jobCount("sequence-step")).toBe(1); // later steps are still scheduled

    // Inside the window the same step is sent.
    await db.update(s.conversations).set({ last_inbound_at: new Date(Date.now() - 3_600_000) }).where(eq(s.conversations.id, CONV));
    const { enrId: e2 } = await seedEnrollment([{ type: "message", content: "ontime" }]);
    await w.processSequenceStep({ enrollmentId: e2 } as never, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
  });

  it("a Meta contact with only a comment thread has no DM window: step skipped with a reason, no outbound", async () => {
    if (!TEST_DB) return;
    const C = "eeeeeeee-0000-0000-0000-0000000bb130";
    await db.insert(s.contacts).values({ id: C, workspace_id: WS });
    await db.insert(s.contactChannels).values({ contact_id: C, channel_id: CH, platform_sender_id: "only-comment" });
    await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: C, platform: "facebook", thread_type: "comment", thread_ref: "post-1" });
    const { enrId } = await seedEnrollment([{ type: "message", content: "hi" }], { contact_id: C });
    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);
    expect(await jobCount("outgoing-message")).toBe(0);
    const after = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });
    expect(after?.last_skip_reason).toMatch(/24 ?h|DM/);
    expect(after?.status).toBe("completed");
  });

  it("anchors the window on the DM thread even when a comment thread exists", async () => {
    if (!TEST_DB) return;
    const C = "eeeeeeee-0000-0000-0000-0000000bb131";
    await db.insert(s.contacts).values({ id: C, workspace_id: WS });
    await db.insert(s.contactChannels).values({ contact_id: C, channel_id: CH, platform_sender_id: "both-threads" });
    await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: C, platform: "facebook", thread_type: "comment", thread_ref: "post-2" });
    await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: C, platform: "facebook", thread_type: "dm", last_inbound_at: new Date() });
    const { enrId } = await seedEnrollment([{ type: "message", content: "hi" }], { contact_id: C });
    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
  });

  it("clears last_skip_reason when a later step is sent", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date() }).where(eq(s.conversations.id, CONV));
    const { enrId } = await seedEnrollment([{ type: "message", content: "now" }], { last_skip_reason: "old reason" });
    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);
    const after = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });
    expect(after?.last_skip_reason).toBeNull();
  });

  // a re-run of the same step (a retry whose advance didn't stick) must not enqueue a
  // second outbound or a second next-step: the deterministic per-step job keys dedup.
  it("re-running the same step does not double-send (idempotent per step)", async () => {
    if (!TEST_DB) return;
    const { enrId } = await seedEnrollment([{ type: "message", content: "one" }, { type: "message", content: "two" }]);

    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
    expect(await jobCount("sequence-step")).toBe(1);

    // Simulate a retry of step 0 (its advance didn't commit): rewind the cursor and re-run.
    await db.update(s.sequenceEnrollments).set({ current_step_index: 0, status: "active" }).where(eq(s.sequenceEnrollments.id, enrId));
    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);

    // Still exactly one outbound for step 0 and one next-step job — the job keys deduped.
    expect(await jobCount("outgoing-message")).toBe(1);
    expect(await jobCount("sequence-step")).toBe(1);
  });

  // an enrollment is driven by the steps snapshot it captured, NOT the live sequence.
  it("uses the enrollment's pinned snapshot even after the sequence definition is edited", async () => {
    if (!TEST_DB) return;
    const { seqId, enrId } = await seedEnrollment([{ type: "message", content: "v1 original" }]);
    // The sequence definition is edited AFTER enrollment (steps reordered/rewritten).
    await db.update(s.sequences).set({ steps: [{ type: "message", content: "v2 rewritten" }] }).where(eq(s.sequences.id, seqId));

    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);

    // The worker sent the V1 content from the snapshot, not the edited V2 content.
    const r = await db.execute(sql`select pj.payload from graphile_worker.jobs j join graphile_worker._private_jobs pj on pj.id = j.id where j.task_identifier = 'outgoing-message'`);
    expect((r.rows[0] as { payload: { content: { text: string } } }).payload.content.text).toBe("v1 original");
  });

  // an unsubscribed contact is not sent a sequence step, but the enrollment still
  // advances (so it resumes naturally if they re-subscribe before a later step).
  it("does not send a sequence step to an unsubscribed contact, but advances", async () => {
    if (!TEST_DB) return;
    await db.update(s.contacts).set({ is_subscribed: false }).where(eq(s.contacts.id, CONTACT));
    const { enrId } = await seedEnrollment([{ type: "message", content: "hi" }]);

    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);

    expect(await jobCount("outgoing-message")).toBe(0);
    const after = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });
    expect(after?.status).toBe("completed"); // advanced past the (skipped) step
  });

  // a conversation with automation paused HOLDS the drip: no send, no cursor advance,
  // and the step is deferred so it resumes from the same place once un-paused.
  it("holds (no send, no advance) a sequence step when the conversation is automation-paused", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ is_automation_paused: true }).where(eq(s.conversations.id, CONV));
    const { enrId } = await seedEnrollment([{ type: "message", content: "hi" }, { type: "message", content: "two" }]);

    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);

    // Nothing sent and the cursor stays on step 0 (active) — the drip is held, not skipped.
    expect(await jobCount("outgoing-message")).toBe(0);
    const after = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });
    expect(after?.current_step_index).toBe(0);
    expect(after?.status).toBe("active");
    // A deferred re-check job was enqueued so it resumes after un-pause.
    expect(await jobCount("sequence-step")).toBe(1);

    // Un-pausing and re-running delivers the step and advances.
    await db.update(s.conversations).set({ is_automation_paused: false }).where(eq(s.conversations.id, CONV));
    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
    const resumed = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });

    expect(resumed?.current_step_index).toBe(1);
  });

  // the pause must freeze a DELAY step too. Previously the is_automation_paused check sat
  // inside the message branch, so a delay step "counted down" during the pause and advanced the
  // cursor. A paused conversation holds every step type, then resumes from the same place.
  it("holds a delay step (no advance) when the conversation is automation-paused", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ is_automation_paused: true }).where(eq(s.conversations.id, CONV));
    const { enrId } = await seedEnrollment([{ type: "delay", delay_minutes: 60 }, { type: "message", content: "after" }]);

    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);

    // The cursor stays on the delay step (0), active — it did not count down during the pause.
    const held = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });
    expect(held?.current_step_index).toBe(0);
    expect(held?.status).toBe("active");
    expect(await jobCount("sequence-step")).toBe(1); // deferred re-check only

    // Un-pausing and re-running advances past the delay to the next step.
    await db.update(s.conversations).set({ is_automation_paused: false }).where(eq(s.conversations.id, CONV));
    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);
    const resumedDelay = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });
    expect(resumedDelay?.current_step_index).toBe(1);
  });

  // a paused CHANNEL holds the drip just like a paused conversation: no send, no advance,
  // deferred re-check. Otherwise the step's message parks `held` and can expire during a long pause.
  it("holds (no send, no advance) a sequence step when the channel is paused", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "paused" }).where(eq(s.channels.id, CH));
    const { enrId } = await seedEnrollment([{ type: "message", content: "hi" }, { type: "message", content: "two" }]);

    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);

    expect(await jobCount("outgoing-message")).toBe(0);
    const after = await db.query.sequenceEnrollments.findFirst({ where: eq(s.sequenceEnrollments.id, enrId) });
    expect(after?.current_step_index).toBe(0);
    expect(after?.status).toBe("active");
    expect(await jobCount("sequence-step")).toBe(1); // deferred re-check only

    // Un-pausing the channel resumes and delivers the step.
    await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.id, CH));
    await w.processSequenceStep({ enrollmentId: enrId } as never, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
  });
});

describe("token-refresh worker", () => {
  it("skips manual_token channels", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ connection_mode: "manual_token" }).where(eq(s.channels.id, CH));
    await w.processTokenRefresh({ channelId: CH } as never, helpers);
    expect(provider.refreshToken).not.toHaveBeenCalled();
  });

  it("refreshes and stores a new token when due", async () => {
    if (!TEST_DB) return;
    provider.requiresTokenRefresh.mockReturnValue(true);
    provider.refreshToken.mockResolvedValueOnce({ access_token: "new" });
    await w.processTokenRefresh({ channelId: CH } as never, helpers);
    expect(provider.refreshToken).toHaveBeenCalled();
    // The token write + health flip now share a transaction, so the flip is called with the tx
    // executor and the token just written (CH, now, tx, token).
    expect(health.markChannelHealthy).toHaveBeenCalledWith(CH, expect.any(Date), expect.anything(), "enc");
  });
});

describe("follow-gate worker", () => {
  const fgJob = (over: Record<string, unknown> = {}) => ({
    channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID,
    followed: { text: "Here is your guide", buttons: [{ title: "Open", url: "https://x" }] },
    notFollowed: { text: "Please follow first, then tap again", buttons: [{ title: "Chcę odebrać", payload: "CLAIM_LM" }] },
    sentByRuleId: undefined, idempotencyKey: "idem-fg",
    ...over,
  });

  async function lastOutgoingContent() {
    const r = await db.execute(sql`select pj.payload from graphile_worker.jobs j join graphile_worker._private_jobs pj on pj.id = j.id where j.task_identifier = 'outgoing-message'`);
    return (r.rows[0] as { payload: { content: { text: string; buttons?: Array<{ payload?: string }> } } }).payload.content;
  }

  it("delivers the followed content when the user follows", async () => {
    if (!TEST_DB) return;
    provider.checkFollowsBusiness.mockResolvedValueOnce(true);
    await w.processFollowGate(fgJob() as never, helpers);
    expect(provider.checkFollowsBusiness).toHaveBeenCalledWith({ access_token: "x" }, PSID);
    expect(await jobCount("outgoing-message")).toBe(1);
    expect((await lastOutgoingContent()).text).toBe("Here is your guide");
  });

  it("re-prompts (with the claim button) when the user does not follow", async () => {
    if (!TEST_DB) return;
    provider.checkFollowsBusiness.mockResolvedValueOnce(false);
    await w.processFollowGate(fgJob() as never, helpers);
    const content = await lastOutgoingContent();
    expect(content.text).toBe("Please follow first, then tap again");
    expect(content.buttons?.[0].payload).toBe("CLAIM_LM");
  });

  it("leaves the gate open (delivers) when the platform has no follow graph", async () => {
    if (!TEST_DB) return;
    const orig = provider.checkFollowsBusiness;
    (provider as { checkFollowsBusiness?: unknown }).checkFollowsBusiness = undefined;
    try {
      await w.processFollowGate(fgJob() as never, helpers);
    } finally {
      (provider as { checkFollowsBusiness?: unknown }).checkFollowsBusiness = orig;
    }
    expect((await lastOutgoingContent()).text).toBe("Here is your guide");
  });

  it("skips when the channel needs re-auth (cannot check follow status)", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processFollowGate(fgJob() as never, helpers);
    expect(provider.checkFollowsBusiness).not.toHaveBeenCalled();
    expect(await jobCount("outgoing-message")).toBe(0);
  });

  it.each([false, true])("recovers a rejected follow check only after reconnect (%s)", async (reconnected) => {
    if (!TEST_DB) return;
    await useRealReauth();
    const alerts = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert").mockResolvedValue();
    onTestFinished(() => alerts.mockRestore());
    provider.checkFollowsBusiness.mockImplementationOnce(async () => {
      if (reconnected) await db.update(s.channels).set({ token_encrypted: "replacement" }).where(eq(s.channels.id, CH));
      throw new TokenInvalidError("dead");
    });
    await w.processFollowGate(fgJob() as never, helpers);
    expect((await db.query.channels.findFirst({ where: eq(s.channels.id, CH) }))?.status).toBe(reconnected ? "active" : "needs_reauth");
    expect(await jobCount("drain-channel")).toBe(reconnected ? 1 : 0);
    expect(alerts).toHaveBeenCalledTimes(reconnected ? 0 : 1);
    if (!reconnected) return;
    await (await import("@/lib/channels/drain")).drainChannel(CH);
    expect(await jobCount("follow-gate")).toBe(1);
    await drainQueue({ connectionString: TEST_DB, taskList: {
      "follow-gate": w.processFollowGate as never,
      "outgoing-message": w.processOutgoingMessage as never,
    } }, db.$client);
    expect(provider.checkFollowsBusiness).toHaveBeenCalledTimes(2);
    expect(provider.sendMessage).toHaveBeenCalledOnce();
  });

  it("flags needs_reauth when the follow check hits an invalid token", async () => {
    if (!TEST_DB) return;
    provider.checkFollowsBusiness.mockRejectedValueOnce(new TokenInvalidError("dead"));
    await w.processFollowGate(fgJob() as never, helpers);
    expect(health.markChannelNeedsReauth).toHaveBeenCalled();
    expect(await jobCount("outgoing-message")).toBe(0);
  });

  // a per-recipient PERMANENT failure on the live follow-check (e.g. the user
  // deleted their account → MessagingPolicyError) drops the gate terminally: no child enqueued,
  // no channel re-auth, no retry/dead-letter. The ledger records it `expired`.
  it("drops the gate terminally when the follow check hits a permanent policy error", async () => {
    if (!TEST_DB) return;
    provider.checkFollowsBusiness.mockRejectedValueOnce(new MessagingPolicyError("recipient is permanently unreachable"));
    await w.processFollowGate(fgJob({ idempotencyKey: "fg-policy-drop" }) as never, helpers);
    expect(health.markChannelNeedsReauth).not.toHaveBeenCalled();
    expect(await jobCount("outgoing-message")).toBe(0);
    const [row] = await db.select().from(s.outboundDeliveries).where(eq(s.outboundDeliveries.delivery_key, "fg-policy-drop"));
    expect(row.status).toBe("expired");
  });

  // a contact that unsubscribed after the gate was enqueued is not delivered to; the
  // worker re-checks is_subscribed and drops without probing the follow graph (closes the gap).
  it("drops the gate without a follow-check or send when the contact is unsubscribed", async () => {
    if (!TEST_DB) return;
    await db.update(s.contacts).set({ is_subscribed: false }).where(eq(s.contacts.id, CONTACT));
    await w.processFollowGate(fgJob() as never, helpers);
    expect(provider.checkFollowsBusiness).not.toHaveBeenCalled();
    expect(await jobCount("outgoing-message")).toBe(0);
  });

  // a contact erased mid-flight (the contactId no longer resolves) is treated the same
  // as unsubscribed: drop without probing the follow graph or enqueuing a child. Matches the
  // sequence worker's `!contact?.is_subscribed` guard.
  it("drops the gate without a follow-check or send when the contact no longer exists", async () => {
    if (!TEST_DB) return;
    await w.processFollowGate(
      fgJob({ contactId: "11111111-0000-4000-8000-000000000099", idempotencyKey: "fg-absent" }) as never,
      helpers,
    );
    expect(provider.checkFollowsBusiness).not.toHaveBeenCalled();
    expect(await jobCount("outgoing-message")).toBe(0);
  });

  // a paused channel must not even probe the follow graph or pin an outcome; the gate
  // is parked so a drain re-runs the live follow-check from scratch after resume.
  it("parks the gate without a follow-check or send when the channel is paused", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "paused" }).where(eq(s.channels.id, CH));
    await w.processFollowGate(fgJob() as never, helpers);
    expect(provider.checkFollowsBusiness).not.toHaveBeenCalled();
    expect(await jobCount("outgoing-message")).toBe(0);
    const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "idem-fg") });
    expect(row?.status).toBe("held");
    expect(row?.task_name).toBe("follow-gate");
  });

  // Two jobs share one gate: the other one resolves it while this one is still asking the platform.
  const resolvedMeanwhile = (then: () => Promise<boolean>) =>
    provider.checkFollowsBusiness.mockImplementationOnce(async () => {
      provider.checkFollowsBusiness.mockResolvedValueOnce(true);
      await w.processFollowGate(fgJob() as never, helpers);
      return then();
    });

  it.each([
    ["an invalid token", async () => { throw new TokenInvalidError("dead"); }],
    ["an unreachable recipient", async () => { throw new MessagingPolicyError("gone"); }],
    ["the opposite answer", async () => false],
  ])("keeps a gate another job resolved when this one gets %s", async (_name, outcome) => {
    if (!TEST_DB) return;
    resolvedMeanwhile(outcome);
    await w.processFollowGate(fgJob() as never, helpers);
    const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "idem-fg") });
    expect(row).toMatchObject({ status: "sent", last_error: null, payload: { follows: true } });
    expect(await jobCount("outgoing-message")).toBe(1);
    expect((await lastOutgoingContent()).text).toBe("Here is your guide");
  });

  // the outcome is resolved once and pinned. A retry after the follow status flips
  // must replay the SAME branch, never enqueue the other one.
  it("pins the gate outcome: a retry after the status flips does not enqueue the other branch", async () => {
    if (!TEST_DB) return;
    // Attempt 1: the user does NOT follow → the re-prompt branch is enqueued and pinned.
    provider.checkFollowsBusiness.mockResolvedValueOnce(false);
    await w.processFollowGate(fgJob() as never, helpers);
    expect(await jobCount("outgoing-message")).toBe(1);
    expect((await lastOutgoingContent()).text).toBe("Please follow first, then tap again");

    // The user now follows and the gate job is retried (same delivery key).
    provider.checkFollowsBusiness.mockResolvedValue(true);
    await w.processFollowGate(fgJob() as never, helpers);

    // Still exactly one child, still the originally-resolved branch — and the retry did not
    // even re-check the live follow status.
    expect(await jobCount("outgoing-message")).toBe(1);
    expect((await lastOutgoingContent()).text).toBe("Please follow first, then tap again");
    expect(provider.checkFollowsBusiness).toHaveBeenCalledTimes(1);
  });
});

describe("webhook_events handling outcome (real Postgres)", () => {
  // Simulate the edge: log the event row first, then run the worker with payload.eventKey so its
  // CAS lands on that exact row — asserting the recorded handling_status + outcome links.
  async function logged(key: string, type: string, extra: Record<string, unknown> = {}) {
    const idem = await import("@/lib/idempotency");
    await idem.logEvent({ event_key: key, event_type: type, raw: {}, channel_id: CH, ...extra });
  }
  async function eventRow(key: string) {
    const [row] = await db.select().from(s.webhookEvents).where(eq(s.webhookEvents.event_key, key));
    return row;
  }
  async function seedDmRule(over: Record<string, unknown> = {}) {
    await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "DM", trigger_type: "default", is_active: true, cooldown_seconds: 0,
      trigger_config: {}, response_type: "text", response_config: { text: "hi" }, ...over,
    });
  }

  it("a fired DM records handling_status=fired + contact/conversation/message links", async () => {
    if (!TEST_DB) return;
    await seedDmRule();
    const key = "msg-evt-fired";
    await logged(key, "message", { sender_id: "EVT-F" });
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "EVT-F", recipientId: PAGE, mid: "evt-fired-mid", eventKey: key, text: "hello", timestamp: ts() }, helpers);
    const row = await eventRow(key);
    expect(row.handling_status).toBe("fired");
    expect(row.handled_at).toBeTruthy();
    expect(row.contact_id).toBeTruthy();
    expect(row.conversation_id).toBeTruthy();
    expect(row.message_id).toBeTruthy();
  });

  it("a no-match DM records handling_status=no_match", async () => {
    if (!TEST_DB) return;
    // no rule seeded → no match
    const key = "msg-evt-nomatch";
    await logged(key, "message", { sender_id: "EVT-NM" });
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "EVT-NM", recipientId: PAGE, mid: "evt-nm-mid", eventKey: key, text: "nothing", timestamp: ts() }, helpers);
    const row = await eventRow(key);
    expect(row.handling_status).toBe("no_match");
  });

  it("a paused-channel DM records handling_status=paused", async () => {
    if (!TEST_DB) return;
    await seedDmRule();
    await db.update(s.channels).set({ status: "paused" }).where(eq(s.channels.id, CH));
    const key = "msg-evt-paused";
    await logged(key, "message", { sender_id: "EVT-P" });
    await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: "EVT-P", recipientId: PAGE, mid: "evt-p-mid", eventKey: key, text: "hello", timestamp: ts() }, helpers);
    expect((await eventRow(key)).handling_status).toBe("paused");
  });

  it("a self-loop comment records handling_status=ignored, no comment logged", async () => {
    if (!TEST_DB) return;
    const key = "cmt-evt-self-add";
    await logged(key, "comment", { sender_id: PAGE });
    await w.processIncomingComment({ platform: "facebook", pageId: PAGE, commentId: "evt-cmt-self", postId: "p", senderId: PAGE, senderName: "Us", text: "auto", eventKey: key, timestamp: ts() }, helpers);
    expect((await eventRow(key)).handling_status).toBe("ignored");
    expect((await db.select().from(s.commentLogs).where(eq(s.commentLogs.platform_comment_id, "evt-cmt-self"))).length).toBe(0);
  });

  it("a comment on an unknown channel records handling_status=ignored", async () => {
    if (!TEST_DB) return;
    const key = "cmt-evt-nochannel";
    await logged(key, "comment", { sender_id: "X" });
    await w.processIncomingComment({ platform: "instagram", pageId: "UNCONNECTED-IG", commentId: "evt-cmt-nochan", postId: "p", senderId: "X", senderName: "X", text: "hi", eventKey: key, timestamp: ts() }, helpers);
    expect((await eventRow(key)).handling_status).toBe("ignored");
  });

  it("a comment without sender id records handling_status=recorded", async () => {
    if (!TEST_DB) return;
    const key = "cmt-evt-nosender";
    await logged(key, "comment");
    await w.processIncomingComment({ platform: "facebook", pageId: PAGE, commentId: "evt-cmt-nosender", postId: "p", senderId: undefined, senderName: undefined, text: "hi", eventKey: key, timestamp: ts() }, helpers);
    expect((await eventRow(key)).handling_status).toBe("recorded");
  });

  it("an image-only comment is logged with a placeholder, runs no rules, and ends recorded", async () => {
    if (!TEST_DB) return;
    // A catch-all comment rule would match any TEXT comment; it must not fire for an image.
    await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "Any comment", trigger_type: "default", is_active: true, cooldown_seconds: 0,
      trigger_config: {}, response_type: "text", response_config: { text: "thanks" },
    });
    const key = "cmt-evt-image";
    await logged(key, "comment", { sender_id: "IMG-U" });
    await w.processIncomingComment({ platform: "facebook", pageId: PAGE, commentId: "evt-cmt-image", postId: "p", senderId: "IMG-U", senderName: "Img", text: undefined, eventKey: key, timestamp: ts() }, helpers);
    const row = await eventRow(key);
    expect(row.handling_status).toBe("recorded");
    expect(row.comment_log_id).toBeTruthy();
    const [log] = await db.select().from(s.commentLogs).where(eq(s.commentLogs.platform_comment_id, "evt-cmt-image"));
    expect(log.comment_text).toBe("[image]");
    expect(log.matched_rule_id).toBeNull();
    expect(log.reply_sent).toBe(false);
  });

  it("a self-guard reaction records handling_status=ignored", async () => {
    if (!TEST_DB) return;
    const key = "reaction-evt-self";
    await logged(key, "reaction", { sender_id: PAGE });
    await w.processIncomingReaction({ platform: "facebook", pageId: PAGE, senderId: PAGE, reactedMid: "m-self-evt", reactionType: "love", emoji: "❤️", eventKey: key, timestamp: ts() }, helpers);
    expect((await eventRow(key)).handling_status).toBe("ignored");
  });

  it("a fired comment links the comment_log row", async () => {
    if (!TEST_DB) return;
    await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "C", trigger_type: "comment_keyword", is_active: true, cooldown_seconds: 0,
      trigger_config: { post_id: "p-evt" }, response_type: "text",
      response_config: { text: "x", reply_mode: "comment", comment_reply_text: "thanks!" },
    });
    const key = "cmt-evt-fired-add";
    await logged(key, "comment", { sender_id: "EVT-CMT-F" });
    await w.processIncomingComment({ platform: "facebook", pageId: PAGE, commentId: "evt-cmt-fired", postId: "p-evt", senderId: "EVT-CMT-F", senderName: "Fan", text: "anything", eventKey: key, timestamp: ts() }, helpers);
    const row = await eventRow(key);
    expect(row.handling_status).toBe("fired");
    expect(row.comment_log_id).toBeTruthy();
  });

  it("a DM whose reply fails on the final attempt records handling_status=error + detail", async () => {
    if (!TEST_DB) return;
    await seedDmRule();
    const qc = await import("@/lib/queue/client");
    const spy = vi.spyOn(qc, "addJobTx").mockImplementation(async (_tx, task) => {
      if (task !== "event-dispatch") throw new Error("permanent enqueue failure"); // transparent to contact.created fan-out
    });
    const key = "msg-evt-error";
    await logged(key, "message", { sender_id: "EVT-E" });
    try {
      const job = { platform: "facebook", pageId: PAGE, senderId: "EVT-E", recipientId: PAGE, mid: "evt-e-mid", eventKey: key, text: "hello", timestamp: ts() };
      const helpersFinal = { logger: { info: () => {} }, job: { attempts: 3, max_attempts: 3 } } as never;
      await expect(w.processIncomingMessage(job, helpersFinal)).rejects.toThrow();
      const row = await eventRow(key);
      expect(row.handling_status).toBe("error");
      expect(row.error_detail).toContain("permanent enqueue failure");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("alert triggers (real Postgres)", () => {
  // dispatchAlert posts to CHANNEL_ALERT_WEBHOOK_URL via safeFetchWebhook (node:http(s), bypasses
  // globalThis.fetch); capture the POSTs through the safeFetchWebhook spy. The throttle uses the real
  // rate_limit_counters — clear the alert keys each test so it doesn't suppress across tests.
  let alerts: Array<{ type: string; channel_id?: string; detail?: string }>;

  beforeEach(async () => {
    if (!TEST_DB) return;
    process.env.CHANNEL_ALERT_WEBHOOK_URL = "https://hooks.example/alert";
    await db.execute(sql`delete from rate_limit_counters where key like 'alert:%'`);
    alerts = [];
    safeFetchWebhookMock.mockReset();
    safeFetchWebhookMock.mockImplementation(async (_url: string, init: RequestInit) => {
      alerts.push(JSON.parse(init.body as string));
      return new Response("ok", { status: 200 });
    });
  });
  afterEach(() => {
    delete process.env.CHANNEL_ALERT_WEBHOOK_URL;
  });

  const tryNo = (attempts: number) => ({ logger: { info: () => {} }, job: { id: `try-${attempts}`, attempts, max_attempts: 3 } }) as never;
  const reply = (key: string) => ({ channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, idempotencyKey: key }) as never;
  const APPROVED = "approval:eeeeeeee-0000-4000-8000-0000000000a3";

  describe.each(["ordinary", APPROVED])("parking failure for %s", (key) => {
    it.each(["sent", "sending", "held"] as const)("respects the current %s row", async (state) => {
      if (!TEST_DB) return;
      const { runDelivery } = await import("./delivery");
      const where = and(eq(s.outboundDeliveries.workspace_id, WS), eq(s.outboundDeliveries.delivery_key, key));
      const read = () => db.query.outboundDeliveries.findFirst({ where });
      const send = vi.fn(async () => ({ platformMessageId: "ok" }))
        .mockRejectedValueOnce(new TokenInvalidError("dead"));
      const run = (attempt: number) => runDelivery({
        deliveryKey: key, channelId: CH, taskName: "outgoing-message", payload: { contactId: CONTACT },
        helpers: tryNo(attempt), send, onSent: async () => {},
      });
      health.markChannelNeedsReauth.mockImplementationOnce(async () => {
        expect((await read())?.status).toBe("held");
        if (state !== "held") await db.update(s.outboundDeliveries)
          .set({ status: state, payload: { claimJobId: "other" } }).where(where);
        throw new Error("database down");
      });
      await expect(run(state === "held" ? 1 : 3)).rejects.toThrow("database down");
      expect(alerts).toEqual([]);
      if (state !== "held") expect(await read()).toMatchObject({ status: state, payload: { claimJobId: "other" } });
      if (state === "sending") return;
      await run(2);
      await run(3);
      expect(send).toHaveBeenCalledTimes(state === "held" ? 2 : 1);
      expect((await read())?.status).toBe("sent");
    });
  });

  it.each([["a reply", "retried"], ["an approved draft", APPROVED]])("raises no alert when %s goes out on a later try", async (_what, key) => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(new Error("network blip"));
    await expect(w.processOutgoingMessage(reply(key), tryNo(1))).rejects.toThrow();
    await w.processOutgoingMessage(reply(key), tryNo(2));
    expect(provider.sendMessage).toHaveBeenCalledTimes(2);
    expect(alerts).toEqual([]);
  });

  it("raises one alert when an approved draft fails its last try", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValue(new Error("network blip"));
    for (const n of [1, 2, 3]) await expect(w.processOutgoingMessage(reply(APPROVED), tryNo(n))).rejects.toThrow();
    expect(alerts.map((a) => [a.type, a.detail])).toEqual([["delivery_failed", "network blip"]]);
  });

  it.each([["a reply", "throttled"], ["an approved draft", APPROVED]])("raises one alert when the platform limit outlasts every retry of %s", async (_what, key) => {
    if (!TEST_DB) return;
    await db.insert(s.outboundDeliveries).values({ delivery_key: key, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "failed", payload: {}, attempts: 9 });
    provider.sendMessage.mockRejectedValue(new RateLimitError("rate limited", 1_000));
    for (const n of [1, 2]) await expect(w.processOutgoingMessage(reply(key), tryNo(n))).rejects.toThrow();
    expect(alerts).toEqual([]);
    await expect(w.processOutgoingMessage(reply(key), tryNo(3))).rejects.toThrow();
    expect(alerts.map((a) => [a.type, a.detail])).toEqual([["delivery_failed", "rate limited"]]);
  });

  it.each(["disabled", "removed"])("says the channel was removed or disabled without its id (%s)", async (how) => {
    if (!TEST_DB) return;
    await db.update(s.channels).set(how === "removed" ? { deleted_at: new Date() } : { status: "disabled" }).where(eq(s.channels.id, CH));
    const log: string[] = [];
    const last = { logger: { info: (m: string) => log.push(m) }, job: { id: "gone", attempts: 3, max_attempts: 3 } } as never;
    const sentence = "The channel was removed or disabled.";
    await expect(w.processOutgoingMessage({ ...(reply("gone") as object), isManual: true } as never, last)).rejects.toThrow(sentence);
    await expect(w.processOutgoingMessage(reply(APPROVED), last)).rejects.toThrow(sentence);
    const entries = await db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV), columns: { failure_reason: true } });
    const ledger = await db.query.outboundDeliveries.findMany({ where: eq(s.outboundDeliveries.channel_id, CH), columns: { last_error: true } });
    expect(entries.map((e) => e.failure_reason)).toContain(sentence);
    // Only the approved draft records it in the ledger; the manual reply's reason is on its entry.
    expect(ledger.map((l) => l.last_error).filter(Boolean)).toEqual([sentence]);
    expect(JSON.stringify([entries, ledger])).not.toContain(CH);
    expect(log.join("\n")).toContain(CH);
  });

  const countAlerts = async () => vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert");
  const breaks = {
    "the channel was removed": async () => { await db.update(s.channels).set({ deleted_at: new Date() }).where(eq(s.channels.id, CH)); },
    "the database fails before the send": async () => { vi.spyOn(db.query.channels, "findFirst").mockRejectedValueOnce(new Error("db gone")); },
    "the retry after a platform limit cannot be queued": async () => {
      provider.sendMessage.mockRejectedValueOnce(new RateLimitError("rate limited", 1_000));
      vi.spyOn(await import("@/lib/queue/client"), "addJob").mockRejectedValueOnce(new Error("queue gone"));
    },
  };

  it.each(Object.keys(breaks).flatMap((how) => [[how, "a reply", "dies"], [how, "an approved draft", APPROVED]] as const))(
    "raises one alert when the last try fails because %s (%s)", async (how, _what, key) => {
      if (!TEST_DB) return;
      const spy = await countAlerts();
      try {
        provider.sendMessage.mockRejectedValueOnce(new Error("blip")).mockRejectedValueOnce(new Error("blip"));
        for (const n of [1, 2]) await expect(w.processOutgoingMessage(reply(key), tryNo(n))).rejects.toThrow("blip");
        await breaks[how as keyof typeof breaks]();
        await expect(w.processOutgoingMessage(reply(key), tryNo(3))).rejects.toThrow();
        expect(spy.mock.calls.map(([a]) => [a.type, a.workspaceId])).toEqual([["delivery_failed", WS]]);
      } finally {
        vi.restoreAllMocks();
      }
    });

  it.each([["disabled", "gone-early"], ["disabled", APPROVED], ["removed", "gone-early"], ["removed", APPROVED]])("raises no alert for a channel the operator had already %s (%s)", async (how, key) => {
    if (!TEST_DB) return;
    await takeAway(how);
    for (const n of [1, 2, 3]) await expect(w.processOutgoingMessage(reply(key), tryNo(n))).rejects.toThrow("removed or disabled");
    expect(alerts).toEqual([]);
  });

  // As thrown by Bun's fetch when nothing accepts the connection.
  const refused = () => Object.assign(new TypeError("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"), { code: "ECONNREFUSED" });
  // As thrown by Node's fetch: the code sits on the cause.
  const refusedNode = () => new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  // Bun's shape again, for a host name that does not resolve.
  const noDns = (code: string) => () => Object.assign(new TypeError(`getaddrinfo ${code} graph.facebook.com`), { code });
  const takeAway = (how: string) => db.update(s.channels).set(how === "removed" ? { deleted_at: new Date() } : { status: "disabled" }).where(eq(s.channels.id, CH));
  /** A person's reply, or an approved draft with the approval it came from. */
  const person = async (key: string) => {
    if (key === APPROVED) await db.insert(s.pendingApprovals).values({
      id: APPROVED.slice("approval:".length), workspace_id: WS, channel_id: CH, contact_id: CONTACT, conversation_id: CONV,
      recipient_platform_id: PSID, proposed_content: { text: "hi" }, status: "approved",
    }).onConflictDoNothing();
    return { ...(reply(key) as object), isManual: key !== APPROVED } as never;
  };
  const outcome = async (key: string) => ({
    entries: (await db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV), columns: { status: true, failure_reason: true } }))
      .map((m) => [m.status, m.failure_reason]),
    ledger: await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, key), columns: { status: true, last_error: true } }),
    alerts: alerts.map((a) => [a.type, a.detail]),
  });
  const failedWith = (reason: string) => ({
    entries: [["failed", reason]], ledger: { status: "failed", last_error: reason }, alerts: [["delivery_failed", reason]],
  });

  it.each(["removed", "disabled"].flatMap((how) => [[how, "a reply", "cut-then-gone"], [how, "an approved draft", APPROVED]]))(
    "gives the channel as the reason when it is %s before the last try of %s", async (how, _what, key) => {
      if (!TEST_DB) return;
      provider.sendMessage.mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused());
      for (const n of [1, 2]) await expect(w.processOutgoingMessage(await person(key), tryNo(n))).rejects.toThrow("ECONNREFUSED");
      await takeAway(how);
      await expect(w.processOutgoingMessage(await person(key), tryNo(3))).rejects.toThrow("removed or disabled");
      expect(await outcome(key)).toEqual(failedWith("The channel was removed or disabled."));
    });

  it.each([["a reply", "unreachable", refused], ["an approved draft", APPROVED, refused], ["a reply", "unreachable-node", refusedNode],
    ["a reply", "no-dns", noDns("ENOTFOUND")], ["a reply", "dns-busy", noDns("EAI_AGAIN")]] as const)(
    "says in plain words that %s could not connect (%s)", async (_what, key, error) => {
      if (!TEST_DB) return;
      provider.sendMessage.mockRejectedValue(error());
      // The job still fails with the error itself, which is what the worker log keeps.
      for (const n of [1, 2, 3]) await expect(w.processOutgoingMessage(await person(key), tryNo(n))).rejects.toThrow(error().message);
      expect(await outcome(key)).toEqual(failedWith("Could not connect to the platform."));
    });

  it("keeps the platform's own explanation", async () => {
    if (!TEST_DB) return;
    const answer = 'send message failed: {"error":{"message":"(#200) Requires pages_messaging permission","code":200}}';
    provider.sendMessage.mockRejectedValue(new Error(answer));
    for (const n of [1, 2, 3]) await expect(w.processOutgoingMessage(await person("denied"), tryNo(n))).rejects.toThrow();
    expect(await outcome("denied")).toEqual(failedWith(answer));
  });

  it("leaves an unclear send unclear when the channel is removed afterwards", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
    await w.processOutgoingMessage(await person("unclear-then-gone"), tryNo(1));
    await takeAway("removed");
    await w.processOutgoingMessage(await person("unclear-then-gone"), tryNo(3));
    expect((await outcome("unclear-then-gone")).ledger).toEqual({ status: "unknown", last_error: "socket hang up" });
    expect(alerts.map((a) => a.detail)).toEqual(["Delivery unknown: socket hang up"]);
  });

  it("keeps the send's own error when the alert itself fails", async () => {
    if (!TEST_DB) return;
    const spy = (await countAlerts()).mockRejectedValue(new Error("no alert"));
    try {
      provider.sendMessage.mockRejectedValueOnce(new Error("blip"));
      await expect(w.processOutgoingMessage(reply("mute"), tryNo(3))).rejects.toThrow("blip");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a transient delivery failure raises a delivery_failed alert", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(new Error("network blip"));
    await expect(
      w.processOutgoingMessage(
        reply("alert-failed"),
        tryNo(3),
      ),
    ).rejects.toThrow();
    expect(alerts.some((a) => a.type === "delivery_failed" && a.channel_id === CH)).toBe(true);
  });

  it("a held delivery (channel needs_reauth) raises a delivery_held alert", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processOutgoingMessage(
      { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" }, idempotencyKey: "alert-held" } as never,
      helpers,
    );
    expect(alerts.some((a) => a.type === "delivery_held" && a.channel_id === CH)).toBe(true);
  });

  it("a DM whose reply fails on the final attempt raises an event_error alert", async () => {
    if (!TEST_DB) return;
    await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "DM", trigger_type: "default", is_active: true, cooldown_seconds: 0,
      trigger_config: {}, response_type: "text", response_config: { text: "hi" },
    });
    const qc = await import("@/lib/queue/client");
    const spy = vi.spyOn(qc, "addJobTx").mockImplementation(async (_tx, task) => {
      if (task !== "event-dispatch") throw new Error("permanent"); // transparent to contact.created fan-out
    });
    try {
      const job = { platform: "facebook", pageId: PAGE, senderId: "ALERT-EE", recipientId: PAGE, mid: "alert-ee-mid", text: "hello", timestamp: ts() };
      const helpersFinal = { logger: { info: () => {} }, job: { attempts: 3, max_attempts: 3 } } as never;
      await expect(w.processIncomingMessage(job, helpersFinal)).rejects.toThrow();
      expect(alerts.some((a) => a.type === "event_error" && a.channel_id === CH)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("the throttle collapses repeated same-channel failures into one alert in the window", async () => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValue(new Error("network blip"));
    for (const key of ["thr-1", "thr-2", "thr-3"]) {
      await expect(
        w.processOutgoingMessage(
          reply(key),
          tryNo(3),
        ),
      ).rejects.toThrow();
    }
    expect(alerts.filter((a) => a.type === "delivery_failed" && a.channel_id === CH).length).toBe(1);
  });
});

describe("unclear send outcome", () => {
  const timeout = () => Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
  const reset = () => Object.assign(new TypeError("socket closed"), { code: "ECONNRESET" });
  let alerts: Array<{ type: string; detail?: string }>;
  beforeEach(async () => {
    if (!TEST_DB) return;
    process.env.CHANNEL_ALERT_WEBHOOK_URL = "https://hooks.example/alert";
    await db.execute(sql`delete from rate_limit_counters where key like 'alert:%'`);
    alerts = [];
    safeFetchWebhookMock.mockReset();
    safeFetchWebhookMock.mockImplementation(async (_url: string, init: RequestInit) => {
      alerts.push(JSON.parse(init.body as string));
      return new Response("ok", { status: 200 });
    });
  });
  afterEach(() => { delete process.env.CHANNEL_ALERT_WEBHOOK_URL; });

  const dm = { channelId: CH, conversationId: CONV, contactId: CONTACT, recipientPlatformId: PSID, content: { text: "hi" } };
  const comment = { channelId: CH, workspaceId: WS, conversationId: CONV, contactId: CONTACT, commentId: "cmt-unclear", text: "hi", manualReplyAt: new Date().toISOString() };
  const roads = [
    ["manual message", "sendMessage", (key: string) => w.processOutgoingMessage({ ...dm, isManual: true, idempotencyKey: key } as never, helpers)],
    ["manual comment", "sendComment", (key: string) => w.processOutgoingComment({ ...comment, idempotencyKey: key } as never, helpers)],
    ["rule or sequence message", "sendMessage", (key: string) => w.processOutgoingMessage({ ...dm, idempotencyKey: key } as never, helpers)],
    ["rule comment", "sendComment", (key: string) => w.processOutgoingComment({ channelId: CH, commentId: "cmt-unclear", text: "hi", idempotencyKey: key } as never, helpers)],
    ["private reply", "sendPrivateReply", (key: string) => w.processOutgoingPrivateReply({ channelId: CH, conversationId: CONV, contactId: CONTACT, commentId: "cmt-unclear", text: "hi", idempotencyKey: key } as never, helpers)],
    ["first comment", "commentOnPost", (key: string) => w.processOutgoingFirstComment({ channelId: CH, postId: "P", text: "hi", idempotencyKey: key } as never, helpers)],
  ] as const;

  it.each(roads)("sends a %s once after a timeout or a reset and raises an alert", async (_name, method, run) => {
    if (!TEST_DB) return;
    for (const [i, error] of [timeout(), reset()].entries()) {
      provider[method].mockClear();
      provider[method].mockRejectedValueOnce(error);
      await run(`unclear-${i}`);
      await run(`unclear-${i}`);
      expect(provider[method]).toHaveBeenCalledTimes(1);
      const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, `unclear-${i}`) });
      expect(row?.status).toBe("unknown");
    }
    expect(alerts.map((a) => a.type)).toEqual(["delivery_failed"]);
    expect(alerts[0]!.detail).toContain("Delivery unknown");
  });

  it.each(["ECONNREFUSED", "ENOTFOUND"])("tries again when the request never left (%s)", async (code) => {
    if (!TEST_DB) return;
    provider.sendMessage.mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { code }));
    const run = () => w.processOutgoingMessage({ ...dm, isManual: true, idempotencyKey: "not-sent" } as never, helpers);
    await expect(run()).rejects.toThrow("fetch failed");
    await run();
    expect(provider.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("keeps the manual reply's entry waiting as the unclear one", async () => {
    if (!TEST_DB) return;
    const [entry] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "hi", status: "pending" }).returning();
    provider.sendMessage.mockRejectedValueOnce(timeout());
    await w.processOutgoingMessage({ ...dm, isManual: true, heldMessageId: entry!.id, idempotencyKey: "unclear-entry" } as never, helpers);
    expect(await db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV), columns: { id: true, status: true } })).toEqual([{ id: entry!.id, status: "pending" }]);
    const row = await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "unclear-entry") });
    expect([row?.status, (row?.payload as { heldMessageId?: string }).heldMessageId]).toEqual(["unknown", entry!.id]);
  });

  it("tells the integrator the first comment's outcome is unclear", async () => {
    if (!TEST_DB) return;
    const [delivery] = await db.insert(s.deliveries).values({ workspace_id: WS, channel_id: CH, format: "image", status: "sent", payload: {}, scheduled_at: new Date(), run_at: new Date() }).returning();
    const [post] = await db.insert(s.posts).values({ workspace_id: WS, platform: "facebook", delivery_id: delivery!.id, status: "published" }).returning();
    provider.commentOnPost.mockRejectedValueOnce(timeout());
    await w.processOutgoingFirstComment({ channelId: CH, postId: "P", text: "hi", idempotencyKey: `first-comment:${delivery!.id}` }, helpers);
    const [event] = await db.select().from(s.events).where(and(eq(s.events.subject_id, post!.id), eq(s.events.type, "post.first_comment")));
    expect(event!.payload).toMatchObject({ firstComment: { status: "failed", reason: expect.stringContaining("Delivery unknown") } });
  });

  const row = (key: string) => db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, key) });
  const interrupted = (key: string) => db.insert(s.outboundDeliveries).values({ delivery_key: key, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sending", payload: {} });

  it.each(roads)("raises the alert once for an interrupted %s", async (_name, method, run) => {
    if (!TEST_DB) return;
    await interrupted("cut");
    await run("cut");
    await run("cut");
    expect(provider[method]).not.toHaveBeenCalled();
    expect(alerts.map((a) => [a.type, a.detail])).toEqual([["delivery_failed", "Delivery unknown: interrupted after dispatch"]]);
  });

  it("raises no alert for an interrupted approved draft", async () => {
    if (!TEST_DB) return;
    const key = "approval:eeeeeeee-0000-4000-8000-0000000000a1";
    await interrupted(key);
    await w.processOutgoingMessage({ ...dm, idempotencyKey: key } as never, helpers);
    expect([(await row(key))?.status, alerts]).toEqual(["unknown", []]);
  });

  it("tells the integrator once that an interrupted first comment is unclear", async () => {
    if (!TEST_DB) return;
    const [delivery] = await db.insert(s.deliveries).values({ workspace_id: WS, channel_id: CH, format: "image", status: "sent", payload: {}, scheduled_at: new Date(), run_at: new Date() }).returning();
    const [post] = await db.insert(s.posts).values({ workspace_id: WS, platform: "facebook", delivery_id: delivery!.id, status: "published" }).returning();
    const key = `first-comment:${delivery!.id}`;
    await interrupted(key);
    const run = () => w.processOutgoingFirstComment({ channelId: CH, postId: "P", text: "hi", idempotencyKey: key }, helpers);
    await run();
    await run();
    const events = await db.select().from(s.events).where(and(eq(s.events.subject_id, post!.id), eq(s.events.type, "post.first_comment")));
    expect(events.map((e) => e.payload)).toMatchObject([{ firstComment: { status: "failed", reason: expect.stringContaining("Delivery unknown, check the post: ") } }]);
  });

  it("tells the integrator once when two jobs find the same abandoned first comment", async () => {
    if (!TEST_DB) return;
    const [delivery] = await db.insert(s.deliveries).values({ workspace_id: WS, channel_id: CH, format: "image", status: "sent", payload: {}, scheduled_at: new Date(), run_at: new Date() }).returning();
    const [post] = await db.insert(s.posts).values({ workspace_id: WS, platform: "facebook", delivery_id: delivery!.id, status: "published" }).returning();
    const key = `first-comment:${delivery!.id}`;
    await interrupted(key);
    await db.update(s.outboundDeliveries).set({ payload: { claimJobId: "gone" }, updated_at: new Date(Date.now() - 5 * 3_600_000) }).where(eq(s.outboundDeliveries.delivery_key, key));
    const run = (id: string) => w.processOutgoingFirstComment({ channelId: CH, postId: "P", text: "hi", idempotencyKey: key }, { logger: { info: () => {} }, job: { id } } as never);
    // Both jobs read the claim before either of them marks it.
    const find = db.query.outboundDeliveries.findFirst.bind(db.query.outboundDeliveries);
    let reads = 0, release!: () => void;
    const both = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(db.query.outboundDeliveries, "findFirst").mockImplementation((async (query: Parameters<typeof find>[0]) => {
      const found = await find(query);
      if (++reads === 2) release();
      if (reads <= 2) await both;
      return found;
    }) as never);
    try {
      await Promise.all([run("j1"), run("j2")]);
    } finally {
      spy.mockRestore();
    }
    expect(provider.commentOnPost).not.toHaveBeenCalled();
    expect(alerts).toHaveLength(1);
    expect(await db.$count(s.events, and(eq(s.events.subject_id, post!.id), eq(s.events.type, "post.first_comment")))).toBe(1);
  });

  const abandoned = () => new Date(Date.now() - 5 * 3_600_000);
  const cron = async (task: "stuck-sending-sweep" | "prune-expired") => (await import("./cron")).cronTaskList[task]();
  const cleanUp = async () => { await cron("stuck-sending-sweep"); await cron("prune-expired"); };
  const entryOf = async () => (await db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV), columns: { status: true } }));

  it.each(["pending", "held"] as const)("cleanup raises one alert for an interrupted %s reply, and the retry sends nothing", async (status) => {
    if (!TEST_DB) return;
    const [entry] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "hi", status }).returning();
    const job = { ...dm, isManual: status === "pending", heldMessageId: entry!.id, idempotencyKey: "swept" };
    await db.insert(s.outboundDeliveries).values({ delivery_key: "swept", workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sending", payload: job, updated_at: abandoned() });
    await cleanUp();
    // On the last try no job is left: the cleanup alone has to report it.
    expect(alerts).toHaveLength(1);
    await w.processOutgoingMessage(job as never, helpers);
    await cleanUp();
    expect(provider.sendMessage).not.toHaveBeenCalled();
    expect((await row("swept"))?.status).toBe("unknown");
    expect(await entryOf()).toEqual([{ status: "pending" }]);
    expect(alerts.map((a) => [a.type, a.detail])).toEqual([["delivery_failed", "Delivery unknown: interrupted after dispatch"]]);
  });

  it("cleanup raises no alert for an interrupted approved draft", async () => {
    if (!TEST_DB) return;
    const key = "approval:eeeeeeee-0000-4000-8000-0000000000a2";
    const [entry] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "hi", status: "pending" }).returning();
    await db.insert(s.outboundDeliveries).values({ delivery_key: key, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sending", payload: { heldMessageId: entry!.id }, updated_at: abandoned() });
    await cleanUp();
    expect([(await row(key))?.status, alerts]).toEqual(["unknown", []]);
  });

  it("cleanup goes on when an alert cannot be sent", async () => {
    if (!TEST_DB) return;
    const spy = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert").mockRejectedValue(new Error("no alert"));
    try {
      for (const key of ["swept-a", "swept-b"]) {
        const [entry] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "hi", status: "pending" }).returning();
        await db.insert(s.outboundDeliveries).values({ delivery_key: key, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sending", payload: { heldMessageId: entry!.id }, updated_at: abandoned() });
      }
      await cleanUp();
      expect(spy).toHaveBeenCalledTimes(2);
      expect([(await row("swept-a"))?.status, (await row("swept-b"))?.status]).toEqual(["unknown", "unknown"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("cleanup leaves a message that waits for its channel, which goes out after reconnecting", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    const [entry] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "hi", status: "pending" }).returning();
    await w.processOutgoingMessage({ ...dm, isManual: true, heldMessageId: entry!.id, idempotencyKey: "waiting" } as never, helpers);
    await db.update(s.outboundDeliveries).set({ updated_at: abandoned() }).where(eq(s.outboundDeliveries.delivery_key, "waiting"));
    await cleanUp();
    expect([(await row("waiting"))?.status, await entryOf()]).toEqual(["held", [{ status: "held" }]]);
    await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.id, CH));
    await w.processOutgoingMessage((await row("waiting"))!.payload as never, helpers);
    expect(provider.sendMessage).toHaveBeenCalledTimes(1);
    expect(await entryOf()).toEqual([{ status: "sent" }]);
  });

  const cutOff = async (key: string, taskName: "outgoing-message" | "outgoing-first-comment", payload: Record<string, unknown>) => db.insert(s.outboundDeliveries)
    .values({ delivery_key: key, workspace_id: WS, channel_id: CH, task_name: taskName, status: "sending", payload, updated_at: abandoned() });

  it("cleanup marks an interrupted rule message that no job will pick up, and keeps its record", async () => {
    if (!TEST_DB) return;
    await cutOff("lost-dm", "outgoing-message", { ...dm, idempotencyKey: "lost-dm", claimJobId: "999999999" });
    const { pruneExpired } = await import("@/lib/maintenance");
    await cleanUp();
    await pruneExpired(new Date(Date.now() + 8 * 86_400_000));
    expect((await row("lost-dm"))?.status).toBe("unknown");
    expect(alerts.map((a) => [a.type, a.detail])).toEqual([["delivery_failed", "Delivery unknown: interrupted after dispatch"]]);
    expect(provider.sendMessage).not.toHaveBeenCalled();
  });

  it("cleanup tells the integrator once that an interrupted first comment is unclear", async () => {
    if (!TEST_DB) return;
    const [delivery] = await db.insert(s.deliveries).values({ workspace_id: WS, channel_id: CH, format: "image", status: "sent", payload: {}, scheduled_at: new Date(), run_at: new Date() }).returning();
    const [post] = await db.insert(s.posts).values({ workspace_id: WS, platform: "facebook", delivery_id: delivery!.id, status: "published" }).returning();
    const key = `first-comment:${delivery!.id}`;
    await cutOff(key, "outgoing-first-comment", { channelId: CH, postId: "P", text: "hi", idempotencyKey: key });
    await cleanUp();
    await cleanUp();
    const events = await db.select().from(s.events).where(and(eq(s.events.subject_id, post!.id), eq(s.events.type, "post.first_comment")));
    expect(events.map((e) => e.payload)).toMatchObject([{ providerHandle: "P", firstComment: { status: "failed", reason: "Delivery unknown, check the post: interrupted after dispatch" } }]);
    expect(alerts).toHaveLength(1);
    expect(provider.commentOnPost).not.toHaveBeenCalled();
  });

  it.each(["the claiming job", "another job with the same key"])("cleanup leaves an interrupted send to %s while it can still run", async (which) => {
    if (!TEST_DB) return;
    const { rows } = await db.execute<{ id: string }>(sql`select id from graphile_worker.add_job('outgoing-message', ${JSON.stringify(which === "the claiming job" ? {} : { idempotencyKey: "queued" })}::json, max_attempts => 3)`);
    await cutOff("queued", "outgoing-message", which === "the claiming job" ? { claimJobId: String(rows[0]!.id) } : {});
    await cleanUp();
    expect([(await row("queued"))?.status, alerts]).toEqual(["sending", []]);
  });

  describe("a send whose worker was killed", () => {
    const min = (n: number) => new Date(Date.now() - n * 60_000);
    const TEXT_TASKS = ["outgoing-message", "outgoing-comment", "outgoing-first-comment", "outgoing-private-reply"] as const;
    const entries = () => db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV), columns: { status: true } });
    /** The claim a killed worker leaves behind: its job stays locked. */
    const killed = async (key: string, taskName: (typeof TEXT_TASKS)[number] | "publish-story", age: number, payload: Record<string, unknown> = {}) => {
      const { rows } = await db.execute<{ id: string }>(sql`select id from graphile_worker.add_job(${taskName}, ${JSON.stringify({ idempotencyKey: key })}::json, max_attempts => 3)`);
      const jobId = String(rows[0]!.id);
      await db.execute(sql`update graphile_worker._private_jobs set attempts = 1, locked_at = now() - make_interval(mins => ${age}), locked_by = 'dead' where id = ${jobId}`);
      await db.insert(s.outboundDeliveries).values({ delivery_key: key, workspace_id: WS, channel_id: CH, task_name: taskName, status: "sending", payload: { ...payload, claimJobId: jobId }, updated_at: min(age) });
      return jobId;
    };
    afterEach(async () => { if (TEST_DB) await db.execute(sql`truncate table graphile_worker._private_jobs cascade`); });

    it.each(TEXT_TASKS)("marks %s unclear after a quarter of an hour, with one alert from two sweeps", async (task) => {
      if (!TEST_DB) return;
      const spy = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert");
      try {
        await killed("dead", task, 16);
        await Promise.all([cron("stuck-sending-sweep"), cron("stuck-sending-sweep")]);
        expect((await row("dead"))?.status).toBe("unknown");
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    it.each([["outgoing-message", 14], ["publish-story", 16]] as const)("leaves %s alone after %i minutes", async (task, age) => {
      if (!TEST_DB) return;
      await killed("young", task, age);
      await cron("stuck-sending-sweep");
      expect([(await row("young"))?.status, alerts]).toEqual(["sending", []]);
    });

    it("shows the reply as unclear and sends nothing when the job comes back", async () => {
      if (!TEST_DB) return;
      const [entry] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "hi", status: "pending" }).returning();
      const job = { ...dm, isManual: true, heldMessageId: entry!.id, idempotencyKey: "back" };
      const jobId = await killed("back", "outgoing-message", 16, job);
      await cron("stuck-sending-sweep");
      await w.processOutgoingMessage(job as never, { logger: { info: () => {} }, job: { id: jobId, attempts: 2, max_attempts: 3 } } as never);
      expect(provider.sendMessage).not.toHaveBeenCalled();
      expect([(await row("back"))?.status, await entries(), alerts.length]).toEqual(["unknown", [{ status: "pending" }], 1]);
    });

    it.each(["approval:eeeeeeee-0000-4000-8000-0000000000a4"])("raises no alert for an approved draft (%s)", async (key) => {
      if (!TEST_DB) return;
      await killed(key, "outgoing-message", 16);
      await cron("stuck-sending-sweep");
      expect([(await row(key))?.status, alerts]).toEqual(["unknown", []]);
    });

    it.each([[16, "unknown"], [14, "sending"]] as const)("lets another job with the same key decide after %i minutes (%s)", async (age, status) => {
      if (!TEST_DB) return;
      await killed("twin", "outgoing-message", age);
      await w.processOutgoingMessage({ ...dm, idempotencyKey: "twin" } as never, helpers);
      expect([(await row("twin"))?.status, provider.sendMessage.mock.calls.length]).toEqual([status, 0]);
    });

    /** A send that is still alive when the sweep gives up on it, then ends with `outcome`. */
    const outlived = async (key: string, outcome: () => Promise<{ platformMessageId: string }>, attempts = 1) => {
      const [entry] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "hi", status: "pending" }).returning();
      const job = { ...dm, isManual: true, heldMessageId: entry!.id, idempotencyKey: key };
      provider.sendMessage.mockImplementationOnce(async () => {
        await db.update(s.outboundDeliveries).set({ updated_at: min(16) }).where(eq(s.outboundDeliveries.delivery_key, key));
        await cron("stuck-sending-sweep");
        expect((await row(key))?.status).toBe("unknown");
        return outcome();
      });
      const run = () => w.processOutgoingMessage(job as never, { logger: { info: () => {} }, job: { id: "live", attempts, max_attempts: 3 } } as never);
      await run();
      await run();
      expect(provider.sendMessage).toHaveBeenCalledTimes(1);
      expect(await jobCount("outgoing-message")).toBe(0);
    };

    it("records a send that succeeds after all, with one entry", async () => {
      if (!TEST_DB) return;
      await outlived("late", async () => ({ platformMessageId: "PMID-late" }));
      expect([(await row("late"))?.status, await entries()]).toEqual(["sent", [{ status: "sent" }]]);
    });

    it("still checks cut-off replies when the post sweep fails, and reports that failure", async () => {
      if (!TEST_DB) return;
      await killed("dead", "outgoing-message", 16);
      const spy = vi.spyOn(await import("@/lib/deliveries/publish-worker"), "stuckSendingSweep").mockRejectedValueOnce(new Error("post sweep broke"));
      try {
        await expect(cron("stuck-sending-sweep")).rejects.toThrow("post sweep broke");
        expect((await row("dead"))?.status).toBe("unknown");
      } finally {
        spy.mockRestore();
      }
    });

    it("raises no second alert when the given-up send then times out", async () => {
      if (!TEST_DB) return;
      const spy = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert");
      try {
        await outlived("late-timeout", async () => { throw timeout(); });
        expect([(await row("late-timeout"))?.status, spy.mock.calls.length]).toEqual(["unknown", 1]);
      } finally {
        spy.mockRestore();
      }
    });

    it("tells the integrator once when a given-up first comment then times out", async () => {
      if (!TEST_DB) return;
      const spy = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert");
      const [delivery] = await db.insert(s.deliveries).values({ workspace_id: WS, channel_id: CH, format: "image", status: "sent", payload: {}, scheduled_at: new Date(), run_at: new Date() }).returning();
      const [post] = await db.insert(s.posts).values({ workspace_id: WS, platform: "facebook", delivery_id: delivery!.id, status: "published" }).returning();
      const key = `first-comment:${delivery!.id}`;
      provider.commentOnPost.mockImplementationOnce(async () => {
        await db.update(s.outboundDeliveries).set({ updated_at: min(16) }).where(eq(s.outboundDeliveries.delivery_key, key));
        await cron("stuck-sending-sweep");
        throw timeout();
      });
      try {
        await w.processOutgoingFirstComment({ channelId: CH, postId: "P", text: "hi", idempotencyKey: key }, helpers);
        expect(await db.$count(s.events, and(eq(s.events.subject_id, post!.id), eq(s.events.type, "post.first_comment")))).toBe(1);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    it.each([
      ["a transient error", 1, "late-error", () => new Error("boom")],
      ["a transient error on the last try", 3, "late-last", () => new Error("boom")],
      ["a platform limit", 1, "late-limit", () => new RateLimitError("rate limited", 1_000)],
      ["a transient error of an approved draft", 3, "approval:eeeeeeee-0000-4000-8000-0000000000a5", () => new Error("boom")],
    ] as const)("stays unclear and is not repeated after %s", async (_what, attempts, key, error) => {
      if (!TEST_DB) return;
      await outlived(key, async () => { throw error(); }, attempts);
      expect([(await row(key))?.status, await entries()]).toEqual(["unknown", [{ status: "pending" }]]);
    });
  });

  it.each(["a timeout", "an interruption"])("stops counting a held message as held after %s", async (how) => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.id, CH));
    await w.processOutgoingMessage({ ...dm, idempotencyKey: "parked" } as never, helpers);
    await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.id, CH));
    const replay = (await row("parked"))!.payload;
    if (how === "a timeout") provider.sendMessage.mockRejectedValueOnce(timeout());
    else await db.update(s.outboundDeliveries).set({ status: "sending" }).where(eq(s.outboundDeliveries.delivery_key, "parked"));
    await w.processOutgoingMessage(replay as never, helpers);
    expect((await row("parked"))?.status).toBe("unknown");
    expect(await db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV), columns: { status: true } })).toEqual([{ status: "pending" }]);
    const { pruneWorkspaceMessages } = await import("@/lib/retention");
    expect((await pruneWorkspaceMessages(WS, 1, new Date(Date.now() + 100 * 86_400_000))).deletedMessages).toBe(1);
  });

  it.each([
    ["queued message", "sendMessage", () => w.processOutgoingMessage({ ...dm, isManual: true, heldMessageId: "eeeeeeee-0000-4000-8000-0000000000e1", idempotencyKey: "gone" } as never, helpers)],
    ["rule message", "sendMessage", () => w.processOutgoingMessage({ ...dm, idempotencyKey: "gone" } as never, helpers)],
    ["manual comment", "sendComment", () => w.processOutgoingComment({ ...comment, idempotencyKey: "gone" } as never, helpers)],
    ["private reply", "sendPrivateReply", () => w.processOutgoingPrivateReply({ channelId: CH, conversationId: CONV, contactId: CONTACT, commentId: "cmt-unclear", text: "hi", idempotencyKey: "gone" } as never, helpers)],
  ] as const)("records a %s as sent when its conversation is removed during the send", async (_name, method, run) => {
    if (!TEST_DB) return;
    provider[method].mockImplementationOnce(async () => {
      await db.delete(s.conversations).where(eq(s.conversations.id, CONV));
      return { platformMessageId: "GONE" };
    });
    await run();
    expect((await row("gone"))?.status).toBe("sent");
    expect(await db.$count(s.messages, eq(s.messages.platform_message_id, "GONE"))).toBe(0);
  });
});

describe("incoming-echo worker (THREADSYNC1)", () => {
  it("records a page-sent echo as an outbound message in the thread, idempotently", async () => {
    if (!TEST_DB) return;
    const job = { platform: "facebook", pageId: PAGE, recipientId: PSID, mid: "echo-1", text: "reply from the FB app", timestamp: ts() };
    await w.processIncomingEcho(job as never, helpers);
    await w.processIncomingEcho(job as never, helpers); // dedup

    const rows = await db.query.messages.findMany({
      where: and(eq(s.messages.conversation_id, CONV), eq(s.messages.platform_message_id, "echo-1")),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.direction).toBe("outbound");
    expect(rows[0]!.text).toBe("reply from the FB app");
    expect(rows[0]!.delivered_at).not.toBeNull(); // an echo means it left Meta → delivered
  });

  it("does not duplicate one of our own already-recorded sends (same mid)", async () => {
    if (!TEST_DB) return;
    await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "our send", platform_message_id: "echo-2" });
    await w.processIncomingEcho({ platform: "facebook", pageId: PAGE, recipientId: PSID, mid: "echo-2", text: "our send", timestamp: ts() } as never, helpers);
    const rows = await db.query.messages.findMany({ where: and(eq(s.messages.conversation_id, CONV), eq(s.messages.platform_message_id, "echo-2")) });
    expect(rows).toHaveLength(1);
  });
});

describe("a queued reply and the platform's own copy of it", () => {
  const delivered_at = new Date("2026-06-05T12:00:00.000Z");
  const read_at = new Date("2026-06-05T12:01:00.000Z");
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
  const thread = () => db.query.messages.findMany({ where: eq(s.messages.conversation_id, CONV), orderBy: s.messages.created_at });
  const copy = (mid: string) => ({ conversation_id: CONV, direction: "outbound" as const, text: "hi", platform_message_id: mid, delivered_at, read_at });
  const echo = (mid: string) => w.processIncomingEcho({ platform: "facebook", pageId: PAGE, recipientId: PSID, mid, text: "hi", timestamp: ts() } as never, helpers);
  const ledger = async () => (await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "d-copy") }))?.status;
  async function queued(created_at = minutesAgo(5)) {
    const [entry] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "hi", status: "pending", created_at }).returning();
    const common = { channelId: CH, contactId: CONTACT, conversationId: CONV, heldMessageId: entry!.id, idempotencyKey: "d-copy", manualReplyAt: new Date().toISOString() };
    return {
      id: entry!.id,
      dm: (manualReplyAt = common.manualReplyAt) => w.processOutgoingMessage({ ...common, manualReplyAt, recipientPlatformId: PSID, content: { text: "hi" }, isManual: true } as never, helpers),
      comment: () => w.processOutgoingComment({ ...common, workspaceId: WS, commentId: "cmt-copy", text: "hi" } as never, helpers),
    };
  }

  it("keeps one sent entry when the echo is stored first, and when it comes again", async () => {
    if (!TEST_DB) return;
    const reply = await queued();
    provider.sendMessage.mockImplementationOnce(async () => { await echo("PMID-1"); return { platformMessageId: "PMID-1" }; });
    await reply.dm();
    await echo("PMID-1");
    const rows = await thread();
    expect(rows.map((m) => [m.id, m.status, m.platform_message_id])).toEqual([[reply.id, "sent", "PMID-1"]]);
    expect(rows[0]!.delivered_at).not.toBeNull();
    expect(await ledger()).toBe("sent");
  });

  it.each([["dm", "PMID-1"], ["comment", "CMT-PMID"]] as const)("takes over the receipts of a stored copy (%s) and leaves other conversations alone", async (kind, mid) => {
    if (!TEST_DB) return;
    const [other] = await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook", thread_type: "comment", thread_ref: "other" }).returning();
    await db.insert(s.messages).values([copy(mid), { ...copy(mid), conversation_id: other!.id }]);
    const reply = await queued();
    await reply[kind]();
    expect((await thread()).map((m) => [m.id, m.status, m.platform_message_id, m.delivered_at, m.read_at])).toEqual([[reply.id, "sent", mid, delivered_at, read_at]]);
    expect(await db.$count(s.messages, eq(s.messages.conversation_id, other!.id))).toBe(1);
  });

  it("keeps one sent entry when the copy is being stored at the same moment", async () => {
    if (!TEST_DB) return;
    const reply = await queued();
    let storing: Promise<void> | undefined;
    provider.sendMessage.mockImplementationOnce(async () => {
      await new Promise<void>((inserted) => {
        storing = db.transaction(async (tx) => {
          await tx.insert(s.messages).values(copy("PMID-1"));
          inserted();
          await new Promise((r) => setTimeout(r, 300));
        });
      });
      return { platformMessageId: "PMID-1" };
    });
    await reply.dm();
    await storing;
    expect((await thread()).map((m) => [m.id, m.status, m.delivered_at])).toEqual([[reply.id, "sent", delivered_at]]);
  });

  it.each(["dm", "comment"] as const)("dates the entry when it goes out (%s), so an earlier read receipt does not cover it", async (kind) => {
    if (!TEST_DB) return;
    const reply = await queued();
    const [earlier] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "earlier", created_at: minutesAgo(3) }).returning();
    await reply[kind]();
    await w.processIncomingReceipt({ platform: "facebook", pageId: PAGE, userId: PSID, kind: "read", watermark: minutesAgo(1).getTime() } as never, helpers);
    const rows = await thread();
    expect(rows.map((m) => [m.id, m.read_at !== null])).toEqual([[earlier!.id, true], [reply.id, false]]);
    expect(Date.now() - rows[1]!.created_at.getTime()).toBeLessThan(60_000);
  });

  it("keeps the date of a held reply that goes out later", async () => {
    if (!TEST_DB) return;
    const created = minutesAgo(5);
    const reply = await queued(created);
    await db.update(s.messages).set({ status: "held" }).where(eq(s.messages.id, reply.id));
    await reply.dm();
    expect((await thread()).map((m) => [m.status, m.created_at])).toEqual([["sent", created]]);
  });

  it.each([["dm", "PMID-1"], ["comment", "CMT-PMID"]] as const)("shows the reply as one sent entry when its queued entry was removed meanwhile (%s)", async (kind, mid) => {
    if (!TEST_DB) return;
    const reply = await queued();
    await db.delete(s.messages).where(eq(s.messages.id, reply.id));
    await reply[kind]();
    expect((await thread()).map((m) => [m.direction, m.text, m.status, m.platform_message_id])).toEqual([["outbound", "hi", "sent", mid]]);
    expect(await ledger()).toBe("sent");
  });

  it("keeps one sent entry when the removed entry's copy is already stored", async () => {
    if (!TEST_DB) return;
    const reply = await queued();
    await db.delete(s.messages).where(eq(s.messages.id, reply.id));
    await db.insert(s.messages).values(copy("PMID-1"));
    await reply.dm();
    expect((await thread()).map((m) => [m.status, m.platform_message_id])).toEqual([["sent", "PMID-1"]]);
    expect(await ledger()).toBe("sent");
  });

  it.each([["first", false], ["parallel", false], ["first", true]] as const)("leaves Needs reply when the entry was removed and the copy came %s (newer customer message: %s)", async (order, newer) => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ needs_manual_reply: true, last_message_at: minutesAgo(10), last_inbound_at: minutesAgo(10) }).where(eq(s.conversations.id, CONV));
    const reply = await queued();
    await db.delete(s.messages).where(eq(s.messages.id, reply.id));
    let storing: Promise<void> | undefined;
    provider.sendMessage.mockImplementationOnce(async () => {
      if (order === "first") await w.processIncomingEcho({ platform: "facebook", pageId: PAGE, recipientId: PSID, mid: "PMID-1", text: "hi", timestamp: ts() + 5 } as never, helpers);
      else await new Promise<void>((inserted) => {
        storing = db.transaction(async (tx) => {
          await tx.insert(s.messages).values(copy("PMID-1"));
          await tx.update(s.conversations).set({ last_message_at: new Date(Date.now() + 5000) }).where(eq(s.conversations.id, CONV));
          inserted();
          await new Promise((r) => setTimeout(r, 300));
        });
      });
      if (newer) await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: PSID, recipientId: PAGE, mid: "newer", text: "wait", timestamp: ts() + 10 } as never, helpers);
      return { platformMessageId: "PMID-1" };
    });
    await reply.dm(minutesAgo(10).toISOString());
    await storing;
    expect((await thread()).filter((m) => m.direction === "outbound").map((m) => m.status)).toEqual(["sent"]);
    expect((await db.query.conversations.findFirst({ where: eq(s.conversations.id, CONV) }))!.needs_manual_reply).toBe(newer);
  });

  it.each([[false, false], [true, true]])("after the copy arrived first, a newer customer message (%s) decides Needs reply", async (newer, expected) => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ needs_manual_reply: true, last_message_at: minutesAgo(10), last_inbound_at: minutesAgo(10) }).where(eq(s.conversations.id, CONV));
    const reply = await queued();
    provider.sendMessage.mockImplementationOnce(async () => {
      await w.processIncomingEcho({ platform: "facebook", pageId: PAGE, recipientId: PSID, mid: "PMID-1", text: "hi", timestamp: ts() + 5 } as never, helpers);
      if (newer) await w.processIncomingMessage({ platform: "facebook", pageId: PAGE, senderId: PSID, recipientId: PAGE, mid: "newer", text: "wait", timestamp: ts() + 10 } as never, helpers);
      return { platformMessageId: "PMID-1" };
    });
    await reply.dm(minutesAgo(10).toISOString());
    const conversation = await db.query.conversations.findFirst({ where: eq(s.conversations.id, CONV) });
    expect(conversation!.needs_manual_reply).toBe(expected);
  });
});

describe("incoming-receipt worker (THREADSYNC1)", () => {
  it("stamps delivered_at, then read_at (read implies delivered), on outbound messages", async () => {
    if (!TEST_DB) return;
    await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "hi there", platform_message_id: "out-r1" });
    const future = Date.now() + 60_000;

    await w.processIncomingReceipt({ platform: "facebook", pageId: PAGE, userId: PSID, kind: "delivered", watermark: future } as never, helpers);
    let m = await db.query.messages.findFirst({ where: eq(s.messages.platform_message_id, "out-r1") });
    expect(m!.delivered_at).not.toBeNull();
    expect(m!.read_at).toBeNull();

    await w.processIncomingReceipt({ platform: "facebook", pageId: PAGE, userId: PSID, kind: "read", watermark: future } as never, helpers);
    m = await db.query.messages.findFirst({ where: eq(s.messages.platform_message_id, "out-r1") });
    expect(m!.read_at).not.toBeNull();
    expect(m!.delivered_at).not.toBeNull();
  });

  it.each(["pending", "held", "failed"] as const)("does not mark a reply that has not gone out as delivered or read (%s)", async (status) => {
    if (!TEST_DB) return;
    await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "queued", status });
    for (const kind of ["delivered", "read"]) {
      await w.processIncomingReceipt({ platform: "facebook", pageId: PAGE, userId: PSID, kind, watermark: Date.now() + 60_000 } as never, helpers);
    }
    const [m] = await db.select().from(s.messages).where(eq(s.messages.conversation_id, CONV));
    expect([m!.delivered_at, m!.read_at]).toEqual([null, null]);
  });

  it("does not stamp inbound messages or messages newer than the watermark", async () => {
    if (!TEST_DB) return;
    await db.insert(s.messages).values({ conversation_id: CONV, direction: "inbound", text: "their msg", platform_message_id: "in-r1" });
    await w.processIncomingReceipt({ platform: "facebook", pageId: PAGE, userId: PSID, kind: "read", watermark: Date.now() - 60_000 } as never, helpers);
    const m = await db.query.messages.findFirst({ where: eq(s.messages.platform_message_id, "in-r1") });
    expect(m!.read_at).toBeNull(); // inbound, and before-watermark guard
  });
});
