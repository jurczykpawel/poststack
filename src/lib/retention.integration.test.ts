import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import type { JobHelpers } from "graphile-worker";
import type { OutgoingCommentJob } from "@/lib/queue/types";
import { workspaces, channels, contacts, contactChannels, contactTags, tags, conversations, messages, commentLogs, aiGenerationLogs, webhookEvents, outboundDeliveries, autoReplyRules, pendingApprovals, sequences, sequenceEnrollments } from "@/db/schema";

const TEST_DB = process.env.TEST_DATABASE_URL;
const DAY = 86_400_000;

let db: typeof import("@/lib/db").db;
let pruneWorkspaceMessages: typeof import("./retention").pruneWorkspaceMessages;
let pruneOldMessages: typeof import("./retention").pruneOldMessages;

const WS = "cccccccc-0000-0000-0000-000000000001";
const CH = "cccccccc-0000-0000-0000-000000000002";
const CONTACT = "cccccccc-0000-0000-0000-000000000003";
const CONTACT2 = "cccccccc-0000-0000-0000-000000000006";
const CONV_KEEP = "cccccccc-0000-0000-0000-000000000004";
const CONV_EMPTY = "cccccccc-0000-0000-0000-000000000005";

const now = new Date("2026-06-05T12:00:00.000Z");
const old = new Date(now.getTime() - 40 * DAY);
const recent = new Date(now.getTime() - 1 * DAY);

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  ({ db } = await import("@/lib/db"));
  ({ pruneWorkspaceMessages, pruneOldMessages } = await import("./retention"));
});

// Registered first, so it runs after every other afterAll.
afterAll(async () => {
  if (TEST_DB) await db.$client.end();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  // Clear enrollments for this channel up front (now ON DELETE cascade — kept explicit so a
  // failed prior run leaves a clean slate).
  await db.delete(sequenceEnrollments).where(eq(sequenceEnrollments.channel_id, CH));
  await db.delete(workspaces).where(eq(workspaces.id, WS));
  await db.insert(workspaces).values({ id: WS, name: "Retention", slug: `ret-${WS}`, message_retention_days: 30 });
  await db.insert(channels).values({ id: CH, workspace_id: WS, platform: "instagram", platform_id: "PG-R", token_encrypted: "e", webhook_secret: "s" });
  await db.insert(contacts).values({ id: CONTACT, workspace_id: WS });
  await db.insert(contacts).values({ id: CONTACT2, workspace_id: WS });
  await db.insert(conversations).values({ id: CONV_KEEP, workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "instagram", last_message_at: recent });
  // Second conversation (different contact, same channel) — all its messages are old.
  await db.insert(conversations).values({ id: CONV_EMPTY, workspace_id: WS, channel_id: CH, contact_id: CONTACT2, platform: "facebook", last_message_at: old });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(sequenceEnrollments).where(eq(sequenceEnrollments.channel_id, CH));
  await db.delete(workspaces).where(eq(workspaces.id, WS));
});

async function seedMessage(conversationId: string, status: "sent" | "held" | "pending", createdAt: Date) {
  const [m] = await db.insert(messages)
    .values({ conversation_id: conversationId, direction: "outbound", text: "x", status, created_at: createdAt })
    .returning({ id: messages.id });
  return m.id;
}

describe("pruneWorkspaceMessages (real Postgres)", () => {
  it("removes old terminal messages, keeps held + recent, and deletes emptied conversations", async () => {
    if (!TEST_DB) return;

    const oldSent = await seedMessage(CONV_KEEP, "sent", old);
    const heldOld = await seedMessage(CONV_KEEP, "held", old);
    const recentSent = await seedMessage(CONV_KEEP, "sent", recent);
    const oldOnly = await seedMessage(CONV_EMPTY, "sent", old);

    const result = await pruneWorkspaceMessages(WS, 30, now);

    expect(result.deletedMessages).toBe(2); // oldSent + oldOnly
    expect(result.deletedConversations).toBe(1); // CONV_EMPTY

    expect(await db.query.messages.findFirst({ where: eq(messages.id, oldSent) })).toBeUndefined();
    expect(await db.query.messages.findFirst({ where: eq(messages.id, oldOnly) })).toBeUndefined();
    expect(await db.query.messages.findFirst({ where: eq(messages.id, heldOld) })).toBeDefined(); // held survives
    expect(await db.query.messages.findFirst({ where: eq(messages.id, recentSent) })).toBeDefined(); // recent survives
    expect(await db.query.conversations.findFirst({ where: eq(conversations.id, CONV_KEEP) })).toBeDefined();
    expect(await db.query.conversations.findFirst({ where: eq(conversations.id, CONV_EMPTY) })).toBeUndefined();
  });

  // message retention must not destroy live workflow state. A conversation whose
  // only message is prunable but which still has a PENDING approval is not a husk.
  it("removes an old pending reply whose send ended unknown, keeps one that still waits", async () => {
    if (!TEST_DB) return;
    const [interrupted, waiting] = [await seedMessage(CONV_EMPTY, "pending", old), await seedMessage(CONV_KEEP, "pending", old)];
    await db.insert(outboundDeliveries).values([[interrupted, "unknown"], [waiting, "failed"]].map(([heldMessageId, status]) => ({
      delivery_key: heldMessageId!, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: status as "unknown" | "failed", payload: { heldMessageId },
    })));

    await pruneWorkspaceMessages(WS, 30, now);

    expect((await db.select({ id: messages.id }).from(messages).where(inArray(messages.id, [interrupted, waiting]))).map((m) => m.id)).toEqual([waiting]);
    expect(await db.$count(conversations, inArray(conversations.id, [CONV_EMPTY, CONV_KEEP]))).toBe(1);
  });

  it("does not prune a conversation with a still-pending approval", async () => {
    if (!TEST_DB) return;
    const CONTACT3 = "cccccccc-0000-0000-0000-000000000007";
    const CONV_APPR = "cccccccc-0000-0000-0000-000000000008";
    await db.insert(contacts).values({ id: CONTACT3, workspace_id: WS });
    await db.insert(conversations).values({ id: CONV_APPR, workspace_id: WS, channel_id: CH, contact_id: CONTACT3, platform: "facebook", last_message_at: old });
    const [rule] = await db.insert(autoReplyRules)
      .values({ workspace_id: WS, name: "ApprRule", trigger_type: "keyword", trigger_config: {}, response_type: "text", response_config: { text: "x" } })
      .returning({ id: autoReplyRules.id });
    await db.insert(pendingApprovals).values({
      workspace_id: WS, rule_id: rule.id, conversation_id: CONV_APPR, contact_id: CONTACT3, channel_id: CH,
      recipient_platform_id: "PSID-X", proposed_content: { content: { text: "hi" } },
    });
    await seedMessage(CONV_APPR, "sent", old); // its only message is prunable

    await pruneWorkspaceMessages(WS, 30, now);

    // The old message is pruned, but the conversation + pending approval survive (not a husk).
    expect(await db.query.conversations.findFirst({ where: eq(conversations.id, CONV_APPR) })).toBeDefined();
    expect((await db.select().from(pendingApprovals).where(eq(pendingApprovals.conversation_id, CONV_APPR))).length).toBe(1);
  });

  // a contact in an ACTIVE sequence enrollment whose conversation went quiet past the
  // cutoff must keep its conversation: the worker locates it by (contact_id, channel_id), so
  // pruning it would silently strand the drip. Once the enrollment is no longer active, the
  // conversation prunes normally.
  it("does not prune a conversation backing an active sequence enrollment, but prunes it once inactive", async () => {
    if (!TEST_DB) return;
    const [seq] = await db.insert(sequences)
      .values({ workspace_id: WS, name: "Drip" })
      .returning({ id: sequences.id });
    // Enrollment is for (CONTACT2, CH) — the same pair as CONV_EMPTY.
    const [enr] = await db.insert(sequenceEnrollments)
      .values({ sequence_id: seq.id, contact_id: CONTACT2, channel_id: CH, status: "active" })
      .returning({ id: sequenceEnrollments.id });
    await seedMessage(CONV_EMPTY, "sent", old); // its only message is prunable

    await pruneWorkspaceMessages(WS, 30, now);
    // Active enrollment → conversation survives even though it's an otherwise-empty husk.
    expect(await db.query.conversations.findFirst({ where: eq(conversations.id, CONV_EMPTY) })).toBeDefined();

    // Complete the enrollment → the conversation is now a husk and prunes.
    await db.update(sequenceEnrollments).set({ status: "completed" }).where(eq(sequenceEnrollments.id, enr.id));
    await pruneWorkspaceMessages(WS, 30, now);
    expect(await db.query.conversations.findFirst({ where: eq(conversations.id, CONV_EMPTY) })).toBeUndefined();
  });

  it("pruneOldMessages applies each workspace's own retention policy", async () => {
    if (!TEST_DB) return;
    const oldSent = await seedMessage(CONV_KEEP, "sent", old);

    const result = await pruneOldMessages(now);

    expect(result.workspaces).toBeGreaterThanOrEqual(1);
    expect(await db.query.messages.findFirst({ where: eq(messages.id, oldSent) })).toBeUndefined();
  });

  // one workspace with a pathological retention value (huge → out-of-range cutoff Date →
  // toISOString() throws) must NOT abort the cron sweep for every other tenant. The per-workspace
  // try/catch isolates it.
  it("isolates a workspace whose prune throws so other tenants are still pruned (cross-tenant)", async () => {
    if (!TEST_DB) return;
    const POISON = "cccccccc-0000-0000-0000-0000000000f0";
    await db.delete(workspaces).where(eq(workspaces.id, POISON));
    // Direct insert bypasses the API bound — a near-int4-max retention pushes the cutoff Date out of
    // range, the exact cron-poisoning scenario the bound now prevents at the API.
    await db.insert(workspaces).values({ id: POISON, name: "Poison", slug: `poison-${POISON}`, message_retention_days: 2_000_000_000 });
    const oldSent = await seedMessage(CONV_KEEP, "sent", old);
    try {
      // Without the per-workspace try/catch this would throw RangeError and abort the whole sweep.
      await expect(pruneOldMessages(now)).resolves.toBeDefined();
      // The healthy workspace's old message was still pruned despite the poisoned tenant.
      expect(await db.query.messages.findFirst({ where: eq(messages.id, oldSent) })).toBeUndefined();
    } finally {
      await db.delete(workspaces).where(eq(workspaces.id, POISON));
    }
  });

  // created_at is DB-clock (UTC-naive); the cutoff must be compared in UTC regardless of the
  // process timezone. On a UTC-ahead host the old app-clock cutoff over-deleted in-window rows.
  describe("timezone safety", () => {
    const ORIGINAL_TZ = process.env.TZ;
    beforeAll(() => { process.env.TZ = "Europe/Warsaw"; }); // simulate a +2 host (the owner's TZ)
    afterAll(() => { process.env.TZ = ORIGINAL_TZ; });

    it("keeps a 23h-old message under a 1-day policy on a non-UTC host", async () => {
      if (!TEST_DB) return;
      const id = await seedMessage(CONV_KEEP, "sent", recent);
      // Pin created_at to a DB-clock (UTC-naive) value 23h old, exactly as production writes it.
      await db.update(messages).set({ created_at: sql`now() - interval '23 hours'` }).where(eq(messages.id, id));

      await pruneWorkspaceMessages(WS, 1, new Date());

      // 23h < 24h cutoff → must survive (was wrongly deleted under the app-clock cutoff on +TZ).
      expect(await db.query.messages.findFirst({ where: eq(messages.id, id) })).toBeDefined();
    });

    // last_message_at is PREDOMINANTLY app-clock (the worker writes it with `new Date()`),
    // so the husk-prune stays on the plain Date cutoff: an app-clock husk past the window is pruned
    // correctly off-pin. (A UTC cutoff here over-retained the dominant app-clock case.)
    it("prunes an empty app-clock husk past the window on a non-UTC host", async () => {
      if (!TEST_DB) return;
      const CONTACT_H = "cccccccc-0000-0000-0000-00000000009b";
      const CONV_HUSK = "cccccccc-0000-0000-0000-00000000009a";
      await db.insert(contacts).values({ id: CONTACT_H, workspace_id: WS });
      // App-clock last_message_at (how the worker writes it), 25h old → past the 1-day window. With
      // the plain Date cutoff this is compared in the same (process-TZ) domain → correctly pruned.
      const appClock25hAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await db.insert(conversations).values({ id: CONV_HUSK, workspace_id: WS, channel_id: CH, contact_id: CONTACT_H, platform: "facebook", last_message_at: appClock25hAgo });

      await pruneWorkspaceMessages(WS, 1, new Date());

      // Empty + 25h > 24h cutoff → pruned (a UTC cutoff would have over-retained it on +TZ).
      expect(await db.query.conversations.findFirst({ where: eq(conversations.id, CONV_HUSK) })).toBeUndefined();
    });
  });
});

describe("YouTube data lifetime (prune-old-messages, real Postgres)", () => {
  const YW = "dddddddd-0000-0000-0000-000000000001";
  const OTHER = "dddddddd-0000-0000-0000-000000000002";
  const YT = "dddddddd-0000-0000-0000-000000000003";
  const YT_OTHER = "dddddddd-0000-0000-0000-000000000004";
  const FB = "dddddddd-0000-0000-0000-000000000005";
  const ago = (days: number) => new Date(Date.now() - days * DAY);
  let encrypt: typeof import("@/lib/crypto").encryptTokens;

  beforeAll(async () => {
    if (!TEST_DB) return;
    process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
    process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
    process.env.APP_URL = "http://localhost:3000";
    process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
    process.env.GOOGLE_CLIENT_ID = "gid";
    process.env.GOOGLE_CLIENT_SECRET = "gsec";
    ({ encryptTokens: encrypt } = await import("@/lib/crypto"));
  });

  const clean = async () => {
    if (!TEST_DB) return;
    await db.delete(webhookEvents).where(like(webhookEvents.event_key, "yt-comment:dddddddd-%"));
    await db.delete(sequenceEnrollments).where(inArray(sequenceEnrollments.channel_id, [YT, YT_OTHER, FB]));
    await db.delete(workspaces).where(inArray(workspaces.id, [YW, OTHER]));
  };
  beforeEach(async () => {
    if (!TEST_DB) return;
    await clean();
    await db.insert(workspaces).values([YW, OTHER].map((id) => ({ id, name: "YT data", slug: id })));
    const token_encrypted = encrypt({ access_token: "at", refresh_token: "secret-refresh", expires_at: 0 });
    await db.insert(channels).values([
      { id: YT, workspace_id: YW, platform: "youtube", platform_id: "UC-own", token_encrypted, webhook_secret: "s" },
      { id: YT_OTHER, workspace_id: OTHER, platform: "youtube", platform_id: "UC-other", token_encrypted, webhook_secret: "s" },
      { id: FB, workspace_id: YW, platform: "facebook", platform_id: "PG-yt", token_encrypted: "e", webhook_secret: "s" },
    ]);
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(clean);
  afterAll(async () => {
    if (TEST_DB) await (await import("@/lib/queue/client")).closeQueue();
  });

  const sweep = async () => (await import("@/lib/workers/cron")).cronTaskList["prune-old-messages"]();

  /** One commenter with everything a YouTube comment leaves behind, `days` old. */
  async function commenter(days: number, opts: { channel?: string; workspace?: string; contact?: Partial<typeof contacts.$inferInsert>; video?: string } = {}) {
    const channel_id = opts.channel ?? YT;
    const workspace_id = opts.workspace ?? YW;
    const created_at = ago(days);
    const author = `UC-${randomUUID()}`;
    const [contact] = await db.insert(contacts).values({ workspace_id, display_name: "Viewer Name", created_at, ...opts.contact }).returning();
    await db.insert(contactChannels).values({ contact_id: contact.id, channel_id, platform_sender_id: author, created_at });
    const [conversation] = await db.insert(conversations).values({
      workspace_id, channel_id, contact_id: contact.id, platform: channel_id === FB ? "facebook" : "youtube",
      thread_type: "comment", thread_ref: opts.video ?? "VID", last_message_at: created_at, last_message_preview: "their words",
    }).returning();
    const [comment] = await db.insert(commentLogs).values({
      channel_id, workspace_id, platform_comment_id: `c-${author}`, author_id: author, author_name: "Viewer Name",
      comment_text: "their words", conversation_id: conversation.id, created_at,
    }).returning();
    await db.insert(aiGenerationLogs).values({ workspace_id, kind: "draft", model: "m", system_prompt: "s", user_message: "their words", duration_ms: 1, conversation_id: conversation.id, created_at });
    await db.insert(webhookEvents).values({ event_key: `yt-comment:${channel_id}:c-${author}`, event_type: "comment", raw: {}, received_at: created_at });
    return { contact: contact.id, conversation: conversation.id, comment: comment.id, author, channel_id, workspace_id, created_at };
  }
  type Commenter = Awaited<ReturnType<typeof commenter>>;

  const reply = (c: Commenter, status: "sent" | "held" | "pending") => db.insert(messages)
    .values({ conversation_id: c.conversation, direction: "outbound", text: "our reply", status, created_at: c.created_at });
  const delivery = (c: Commenter, status: "sent" | "held" | "unknown", payload: object = {}) => db.insert(outboundDeliveries)
    .values({ delivery_key: randomUUID(), workspace_id: c.workspace_id, channel_id: c.channel_id, contact_id: c.contact, task_name: "outgoing-comment", status, payload: { commentId: c.author, ...payload }, created_at: c.created_at });
  const approval = (c: Commenter, status: "pending" | "approved") => db.insert(pendingApprovals).values({
    workspace_id: c.workspace_id, source: "ai_auto", conversation_id: c.conversation, contact_id: c.contact, channel_id: c.channel_id,
    recipient_platform_id: c.author, proposed_content: { comment: { text: "draft" } }, status, created_at: c.created_at,
  });

  /** Row counts per table for one commenter. */
  async function left(c: Commenter) {
    const [logs, ai, events, msgs, sends, approvals, identities] = await Promise.all([
      db.$count(commentLogs, eq(commentLogs.id, c.comment)),
      db.$count(aiGenerationLogs, and(eq(aiGenerationLogs.workspace_id, c.workspace_id), eq(aiGenerationLogs.conversation_id, c.conversation))),
      db.$count(webhookEvents, eq(webhookEvents.event_key, `yt-comment:${c.channel_id}:c-${c.author}`)),
      db.$count(messages, eq(messages.conversation_id, c.conversation)),
      db.$count(outboundDeliveries, sql`${outboundDeliveries.payload}->>'commentId' = ${c.author}`),
      db.$count(pendingApprovals, eq(pendingApprovals.recipient_platform_id, c.author)),
      db.$count(contactChannels, eq(contactChannels.platform_sender_id, c.author)),
    ]);
    return { logs, ai, events, msgs, sends, approvals, identities };
  }
  const nothing = { logs: 0, ai: 0, events: 0, msgs: 0, sends: 0, approvals: 0, identities: 0 };
  const contactRow = (c: Commenter) => db.query.contacts.findFirst({ where: eq(contacts.id, c.contact) });
  const conversationRow = (c: Commenter) => db.query.conversations.findFirst({ where: eq(conversations.id, c.conversation) });

  it("removes a 31-day-old comment with everything about it, keeps a 29-day-old one and other platforms", async () => {
    if (!TEST_DB) return;
    const old = await commenter(31);
    await reply(old, "sent");
    await delivery(old, "sent");
    await approval(old, "approved");
    const young = await commenter(29);
    await reply(young, "sent");
    const facebook = await commenter(31, { channel: FB });

    await sweep();

    expect(await left(old)).toEqual(nothing);
    expect(await conversationRow(old)).toBeUndefined();
    expect(await contactRow(old)).toBeUndefined();
    expect(await left(young)).toEqual({ ...nothing, logs: 1, ai: 1, events: 1, msgs: 1, identities: 1 });
    expect((await conversationRow(young))?.last_message_preview).toBe("their words");
    expect(await left(facebook)).toEqual({ ...nothing, logs: 1, ai: 1, events: 1, identities: 1 });
    expect((await conversationRow(facebook))?.last_message_preview).toBe("their words");
  });

  it("keeps a pending approval, its thread and identity, and unfinished sends, but clears the preview", async () => {
    if (!TEST_DB) return;
    const waiting = await commenter(31);
    await approval(waiting, "pending");
    await reply(waiting, "held");
    await delivery(waiting, "held");

    await sweep();

    expect(await left(waiting)).toEqual({ ...nothing, msgs: 1, sends: 1, approvals: 1, identities: 1 });
    expect((await conversationRow(waiting))?.last_message_preview).toBeNull();
    expect((await contactRow(waiting))?.display_name).toBe("Viewer Name");
  });

  it("removes a 31-day-old reply whose send ended unknown with its thread and contact, keeps one still waiting to be sent", async () => {
    if (!TEST_DB) return;
    const [interrupted, waiting] = [await commenter(31), await commenter(31)];
    for (const [c, status] of [[interrupted, "unknown"], [waiting, "held"]] as const) {
      const [entry] = await reply(c, "pending").returning({ id: messages.id });
      await delivery(c, status, { heldMessageId: entry!.id, conversationId: c.conversation });
    }

    await sweep();

    expect(await left(interrupted)).toEqual(nothing);
    expect(await conversationRow(interrupted)).toBeUndefined();
    expect(await contactRow(interrupted)).toBeUndefined();
    expect(await left(waiting)).toEqual({ ...nothing, msgs: 1, sends: 1 });
    expect(await conversationRow(waiting)).toBeDefined();
  });

  it("keeps a contact with other data but drops the YouTube identity and the YouTube name only", async () => {
    if (!TEST_DB) return;
    const mailed = await commenter(31, { contact: { email: "a@example.com" } });
    const renamed = await commenter(31, { contact: { display_name: "Client Label", metadata: { note: "vip" } } });
    const tagged = await commenter(31);
    const [tag] = await db.insert(tags).values({ workspace_id: YW, name: "lead" }).returning();
    await db.insert(contactTags).values({ contact_id: tagged.contact, tag_id: tag.id });
    const enrolled = await commenter(31);
    const [sequence] = await db.insert(sequences).values({ workspace_id: YW, name: "Drip" }).returning();
    await db.insert(sequenceEnrollments).values({ sequence_id: sequence.id, contact_id: enrolled.contact, channel_id: YT, status: "completed" });
    const elsewhere = await commenter(31);
    await db.insert(contactChannels).values({ contact_id: elsewhere.contact, channel_id: FB, platform_sender_id: `psid-${elsewhere.author}` });

    await sweep();

    for (const c of [mailed, renamed, tagged, enrolled, elsewhere]) expect((await left(c)).identities).toBe(0);
    expect((await contactRow(mailed))?.display_name).toBeNull();
    expect((await contactRow(renamed))?.display_name).toBe("Client Label");
    expect((await contactRow(tagged))?.display_name).toBeNull();
    expect((await contactRow(enrolled))?.display_name).toBeNull();
    expect((await contactRow(elsewhere))?.display_name).toBe("Viewer Name");
  });

  it("keeps the identity of someone who also commented within 30 days", async () => {
    if (!TEST_DB) return;
    const regular = await commenter(31, { contact: { email: "r@example.com" } });
    await db.insert(commentLogs).values({ channel_id: YT, workspace_id: YW, platform_comment_id: "fresh", author_id: regular.author, author_name: "Viewer Name", comment_text: "again", created_at: ago(2) });

    await sweep();

    expect((await left(regular)).identities).toBe(1);
    expect((await contactRow(regular))?.display_name).toBe("Viewer Name");
  });

  it("purges a channel removed 7 days ago, not one removed 5 days ago, and leaves the other workspace alone", async () => {
    if (!TEST_DB) return;
    const gone = await commenter(10);
    await reply(gone, "held");
    await delivery(gone, "held");
    await approval(gone, "pending");
    const neighbour = await commenter(10, { channel: YT_OTHER, workspace: OTHER });
    await approval(neighbour, "pending");

    await db.update(channels).set({ deleted_at: ago(5), status: "disabled", token_encrypted: "" }).where(eq(channels.id, YT));
    await sweep();
    expect((await left(gone)).logs).toBe(1);

    await db.update(channels).set({ deleted_at: ago(7) }).where(eq(channels.id, YT));
    await sweep();
    expect(await left(gone)).toEqual(nothing);
    expect(await conversationRow(gone)).toBeUndefined();
    expect(await contactRow(gone)).toBeUndefined();
    expect(await left(neighbour)).toEqual({ ...nothing, logs: 1, ai: 1, events: 1, approvals: 1, identities: 1 });
  });

  const google = (status: number, body: object) => vi.fn(async () => new Response(JSON.stringify(body, null, 2), { status }));
  const lost = (since: Date | null, token_encrypted?: string) => db.update(channels)
    .set({ status: "needs_reauth", needs_reauth_at: since, ...(token_encrypted === undefined ? {} : { token_encrypted }) })
    .where(eq(channels.id, YT));

  it("keeps comments after seven days when only the direct YouTube app accepts the token", async () => {
    if (!TEST_DB) return;
    vi.stubEnv("YOUTUBE_CLIENT_ID", "direct").stubEnv("YOUTUBE_CLIENT_SECRET", "secret");
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ access_token: "fresh", expires_in: 3600 }));
    vi.stubGlobal("fetch", request);
    try {
      const c = await commenter(10);
      await lost(ago(7));
      await sweep();
      expect((await left(c)).logs).toBe(1);
      expect((await row()).needs_reauth_at).toBeNull();
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("keeps comments when the app that may own the token has no secret", async () => {
    if (!TEST_DB) return;
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "").stubEnv("YOUTUBE_CLIENT_ID", "direct").stubEnv("YOUTUBE_CLIENT_SECRET", "secret");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "invalid_grant" }, { status: 400 })));
    try {
      const c = await commenter(10);
      await lost(ago(7));
      await sweep();
      expect((await left(c)).logs).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("purges after 6 days in needs_reauth when Google answers invalid_grant", async () => {
    if (!TEST_DB) return;
    const c = await commenter(10);
    const fetch = google(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
    vi.stubGlobal("fetch", fetch);

    await lost(ago(5));
    await sweep();
    expect((await left(c)).logs).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);

    await lost(ago(7));
    await sweep();
    expect(await left(c)).toEqual(nothing);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("purges after 6 days in needs_reauth when there is no refresh token", async () => {
    if (!TEST_DB) return;
    const c = await commenter(10);
    await lost(ago(7), encrypt({ access_token: "at", refresh_token: "" }));
    await sweep();
    expect(await left(c)).toEqual(nothing);
  });

  it.each([
    ["the refresh succeeds", () => google(200, { access_token: "new", expires_in: 3600 })],
    ["the client credentials are wrong", () => google(401, { error: "invalid_client" })],
    ["Google is down", () => google(503, { error: "invalid_grant" })],
    ["Google fails", () => google(500, { error: "internal_failure" })],
    ["the network fails", () => vi.fn(async () => { throw new TypeError("fetch failed"); })],
    ["the stored token cannot be decrypted", null],
  ])("keeps the data when %s", async (_name, fetch) => {
    if (!TEST_DB) return;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const c = await commenter(10);
    if (fetch) vi.stubGlobal("fetch", fetch());
    await lost(ago(7), fetch ? undefined : "not-a-ciphertext");

    await sweep();

    expect((await left(c)).logs).toBe(1);
    expect(errors.mock.calls.join(" ")).not.toContain("secret-refresh");
    errors.mockRestore();
  });

  it("keeps the data when the channel is reconnected while Google is answering", async () => {
    if (!TEST_DB) return;
    const c = await commenter(10);
    await lost(ago(7));
    vi.stubGlobal("fetch", vi.fn(async () => {
      await db.update(channels).set({ status: "active" }).where(eq(channels.id, YT));
      return new Response('{"error": "invalid_grant"}', { status: 400 });
    }));

    await sweep();

    expect((await left(c)).logs).toBe(1);
  });

  it("keeps the data when a new token is stored while Google is answering", async () => {
    if (!TEST_DB) return;
    const c = await commenter(10);
    await lost(ago(7));
    vi.stubGlobal("fetch", vi.fn(async () => {
      await set({ token_encrypted: encrypt({ access_token: "at2", refresh_token: "new-refresh", expires_at: 0 }) });
      return new Response('{"error": "invalid_grant"}', { status: 400 });
    }));

    await sweep();

    expect((await left(c)).logs).toBe(1);
  });

  it("forgets an old date once a token refresh succeeds, so a later revocation starts the 6 days anew", async () => {
    if (!TEST_DB) return;
    const { freshYouTubeAccessToken } = await import("@/lib/youtube/poll");
    const { markChannelNeedsReauth } = await import("@/lib/channels/health");
    const c = await commenter(10);
    await set({ status: "active", needs_reauth_at: ago(20) });
    vi.stubGlobal("fetch", google(200, { access_token: "new", expires_in: 3600 }));
    await freshYouTubeAccessToken(await row());
    expect((await row()).needs_reauth_at).toBeNull();

    vi.stubGlobal("fetch", revoked());
    await markChannelNeedsReauth(YT, "invalid_grant");
    await sweep();

    expect((await left(c)).logs).toBe(1);
  });

  it("clears the date of a needs_reauth channel whose token works, without changing its status", async () => {
    if (!TEST_DB) return;
    const c = await commenter(10);
    await lost(ago(20));
    vi.stubGlobal("fetch", google(200, { access_token: "new", expires_in: 3600 }));
    await sweep();
    expect(await row()).toMatchObject({ status: "needs_reauth", needs_reauth_at: null });

    vi.stubGlobal("fetch", revoked());
    await sweep();

    expect((await left(c)).logs).toBe(1);
  });

  it("purges when the run 6 days later starts a few seconds earlier in the day", async () => {
    if (!TEST_DB) return;
    const c = await commenter(10);
    vi.stubGlobal("fetch", revoked());
    await set({ status: "paused", needs_reauth_at: new Date(ago(6).getTime() + 5_000) });

    await sweep();

    expect(await left(c)).toEqual(nothing);
  });

  it("starts the 6 days at the first run for a channel already in needs_reauth without a date", async () => {
    if (!TEST_DB) return;
    const c = await commenter(10);
    vi.stubGlobal("fetch", google(400, { error: "invalid_grant" }));
    await lost(null);

    await sweep();

    expect((await left(c)).logs).toBe(1);
    const row = await db.query.channels.findFirst({ where: eq(channels.id, YT) });
    expect(Date.now() - row!.needs_reauth_at!.getTime()).toBeLessThan(60_000);
  });

  it("keeps a contact whose only other data is a name typed by the client", async () => {
    if (!TEST_DB) return;
    const c = await commenter(31, { contact: { display_name: "Client Label" } });

    await sweep();

    expect((await left(c)).identities).toBe(0);
    expect((await contactRow(c))?.display_name).toBe("Client Label");
  });

  describe("AI logs of a removed conversation", () => {
    const aiLogs = () => db.$count(aiGenerationLogs, eq(aiGenerationLogs.workspace_id, YW));

    it("go together with it when they are younger than the comment", async () => {
      if (!TEST_DB) return;
      const c = await commenter(31);
      await db.update(aiGenerationLogs).set({ created_at: ago(10) }).where(eq(aiGenerationLogs.conversation_id, c.conversation));

      await sweep();

      expect(await conversationRow(c)).toBeUndefined();
      expect(await aiLogs()).toBe(0);
    });

    it("go together with it on every platform under a shorter workspace retention, while a log without a conversation stays", async () => {
      if (!TEST_DB) return;
      await db.update(workspaces).set({ message_retention_days: 7 }).where(eq(workspaces.id, YW));
      const c = await commenter(10);
      const facebook = await commenter(10, { channel: FB });
      await db.insert(aiGenerationLogs).values({ workspace_id: YW, kind: "rephrase", model: "no-conversation", system_prompt: "s", user_message: "rule text", duration_ms: 1, created_at: ago(10) });

      await sweep();

      expect(await conversationRow(c)).toBeUndefined();
      expect(await conversationRow(facebook)).toBeUndefined();
      expect(await db.select({ model: aiGenerationLogs.model }).from(aiGenerationLogs).where(eq(aiGenerationLogs.workspace_id, YW))).toEqual([{ model: "no-conversation" }]);
    });
  });

  describe("a reply waiting for the channel to come back", () => {
    const helpers = { job: { id: "held-reply", attempts: 1, max_attempts: 5 }, logger: { info() {} } } as unknown as JobHelpers;

    /** Park a reply to `c` while the channel is down, run the daily job, reconnect, and replay it. */
    async function parkSweepAndReplay(c: Commenter, payload: Partial<OutgoingCommentJob>) {
      const { processOutgoingComment } = await import("@/lib/workers/outgoing-comment-worker");
      const { markChannelHealthy } = await import("@/lib/channels/health");
      const { drainChannel } = await import("@/lib/channels/drain");
      const { YouTubeProvider } = await import("@/lib/platforms/youtube");
      const send = vi.spyOn(YouTubeProvider.prototype, "sendComment").mockResolvedValue({ platformMessageId: "yt-reply" });
      const key = payload.idempotencyKey!;
      const row = () => db.query.outboundDeliveries.findFirst({ where: eq(outboundDeliveries.delivery_key, key) });
      try {
        await db.update(channels).set({ status: "needs_reauth", needs_reauth_at: ago(1) }).where(eq(channels.id, YT));
        await processOutgoingComment({ channelId: YT, contactId: c.contact, commentId: `c-${c.author}`, text: "thanks", ...payload }, helpers);
        await sweep();
        const held = { delivery: (await row())?.status, contact: await contactRow(c), conversation: await conversationRow(c) };

        await markChannelHealthy(YT);
        await drainChannel(YT);
        const jobs = await db.execute(sql`select payload from graphile_worker._private_jobs where key = ${`drain:${key}`}`);
        for (const job of jobs.rows) await processOutgoingComment(job.payload as OutgoingCommentJob, helpers);
        return { held, sends: send.mock.calls.length, delivery: (await row())?.status };
      } finally {
        send.mockRestore();
        await db.execute(sql`delete from graphile_worker._private_jobs where payload->>'channelId' = ${YT}`);
      }
    }

    it("goes out once after the approved reply's conversation is gone, and its contact goes 30 days later", async () => {
      if (!TEST_DB) return;
      const c = await commenter(31);
      const [approved] = await approval(c, "approved").returning();

      const result = await parkSweepAndReplay(c, { idempotencyKey: `approval:${approved.id}:comment` });

      expect(result.held).toMatchObject({ delivery: "held", contact: { display_name: null }, conversation: undefined });
      expect(result).toMatchObject({ sends: 1, delivery: "sent" });

      await db.update(outboundDeliveries).set({ created_at: ago(31) }).where(eq(outboundDeliveries.channel_id, YT));
      await sweep();
      expect(await contactRow(c)).toBeUndefined();
    });

    it("keeps the conversation of a manual reply, which is recorded there once sent", async () => {
      if (!TEST_DB) return;
      const c = await commenter(31);

      const result = await parkSweepAndReplay(c, {
        idempotencyKey: `manual-reply:${c.author}`, workspaceId: YW, conversationId: c.conversation, manualReplyAt: c.created_at.toISOString(),
      });

      expect(result).toMatchObject({ held: { delivery: "held" }, sends: 1, delivery: "sent" });
      expect(result.held.conversation?.last_message_preview).toBeNull();
      expect(await db.query.messages.findFirst({ where: eq(messages.conversation_id, c.conversation) })).toMatchObject({ text: "thanks", status: "sent" });
    });
  });

  const row = async () => (await db.query.channels.findFirst({ where: eq(channels.id, YT) }))!;
  const set = (values: Partial<typeof channels.$inferInsert>) => db.update(channels).set(values).where(eq(channels.id, YT));
  const revoked = () => google(400, { error: "invalid_grant" });

  it.each(["paused", "disabled"] as const)("dates a revoked %s channel, keeps its status and purges it after 6 days", async (status) => {
    if (!TEST_DB) return;
    const c = await commenter(10);
    vi.stubGlobal("fetch", revoked());
    await set({ status });

    await sweep();
    expect(Date.now() - (await row()).needs_reauth_at!.getTime()).toBeLessThan(60_000);
    expect((await left(c)).logs).toBe(1);

    await set({ needs_reauth_at: ago(5) });
    await sweep();
    expect((await left(c)).logs).toBe(1);
    expect((await row()).needs_reauth_at!.getTime()).toBeLessThan(Date.now() - 4 * DAY);

    await set({ needs_reauth_at: ago(7) });
    await sweep();
    expect(await left(c)).toEqual(nothing);
    expect((await row()).status).toBe(status);
  });

  it.each(["paused", "disabled", "active"] as const)("clears the date of a %s channel whose token works", async (status) => {
    if (!TEST_DB) return;
    const c = await commenter(10);
    vi.stubGlobal("fetch", google(200, { access_token: "new", expires_in: 3600 }));
    await set({ status, needs_reauth_at: ago(7) });

    await sweep();

    expect((await row()).needs_reauth_at).toBeNull();
    expect((await left(c)).logs).toBe(1);
  });

  it.each([null, ago(7)])("leaves the date %s and the data of a paused channel when Google fails", async (since) => {
    if (!TEST_DB) return;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const c = await commenter(10);
    const fetch = google(500, { error: "internal_failure" });
    vi.stubGlobal("fetch", fetch);
    await set({ status: "paused", needs_reauth_at: since });

    await sweep();

    expect(fetch).toHaveBeenCalled();
    expect((await row()).needs_reauth_at).toEqual(since);
    expect((await left(c)).logs).toBe(1);
    errors.mockRestore();
  });

  it("does not date a paused channel reconnected while Google is answering", async () => {
    if (!TEST_DB) return;
    await set({ status: "paused" });
    vi.stubGlobal("fetch", vi.fn(async () => {
      await set({ status: "active", token_encrypted: encrypt({ access_token: "at2", refresh_token: "new-refresh", expires_at: 0 }) });
      return new Response('{"error": "invalid_grant"}', { status: 400 });
    }));

    await sweep();

    expect((await row()).needs_reauth_at).toBeNull();
  });

  it("keeps the first date when a revoked channel is enabled and then fails again", async () => {
    if (!TEST_DB) return;
    const { setChannelStatus } = await import("@/lib/channels/service");
    const { markChannelNeedsReauth } = await import("@/lib/channels/health");
    const first = ago(5);
    await set({ status: "disabled", needs_reauth_at: first });

    await setChannelStatus(YW, YT, "active");
    await markChannelNeedsReauth(YT, "invalid_grant");

    expect(await row()).toMatchObject({ status: "needs_reauth", needs_reauth_at: first });
  });

  it("forgets the date and keeps the data when the channel is connected again", async () => {
    if (!TEST_DB) return;
    const { upsertChannels } = await import("@/lib/channels/upsert");
    const c = await commenter(10);
    await lost(ago(7));

    await upsertChannels(YW, "youtube", [{ platformId: "UC-own", displayName: "Own", tokens: { access_token: "at", refresh_token: "r", expires_at: 0 } }]);

    expect(await row()).toMatchObject({ status: "active", needs_reauth_at: null });
    await sweep();
    expect((await left(c)).logs).toBe(1);
  });

  it("does not ask Google about a paused channel of another platform", async () => {
    if (!TEST_DB) return;
    const fetch = revoked();
    vi.stubGlobal("fetch", fetch);
    await db.update(channels).set({ status: "paused" }).where(eq(channels.id, FB));

    await sweep();

    expect(fetch).not.toHaveBeenCalled();
  });

  it("changes nothing for a channel whose run fails halfway, finishes it on the next run, and still handles the others", async () => {
    if (!TEST_DB) return;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const c = await commenter(31);
    const neighbour = await commenter(31, { channel: YT_OTHER, workspace: OTHER });
    const before = await left(c);
    await db.execute(sql.raw(`
      create function test_refuse_contact_delete() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$;
      create trigger test_refuse_contact_delete before delete on contacts for each row when (old.id = '${c.contact}') execute function test_refuse_contact_delete();`));
    try {
      await sweep();
    } finally {
      await db.execute(sql.raw("drop trigger test_refuse_contact_delete on contacts; drop function test_refuse_contact_delete();"));
      errors.mockRestore();
    }

    expect(await left(c)).toEqual(before);
    expect((await conversationRow(c))?.last_message_preview).toBe("their words");
    expect((await contactRow(c))?.display_name).toBe("Viewer Name");
    expect(await left(neighbour)).toEqual(nothing);
    expect(await contactRow(neighbour)).toBeUndefined();

    await sweep();
    expect(await left(c)).toEqual(nothing);
    expect(await contactRow(c)).toBeUndefined();
  });

  describe("queued jobs that carry comment text", () => {
    /** Queue an `ai-draft` job; `spent` = no attempts left, `locked` = being run right now. */
    async function draftJob(label: string, channelId: string, days: number, state: { spent?: boolean; locked?: boolean } = {}) {
      await db.execute(sql`select graphile_worker.add_job('ai-draft', ${JSON.stringify({ channelId, incomingText: label })}::json, max_attempts => 3)`);
      await db.execute(sql`update graphile_worker._private_jobs set created_at = ${ago(days).toISOString()}::timestamptz,
        attempts = ${state.spent ? 3 : 0}, locked_at = ${state.locked ? sql`now()` : sql`null`} where payload->>'incomingText' = ${label}`);
    }
    const queued = async () => (await db.execute(sql`select payload->>'incomingText' as label from graphile_worker._private_jobs
      where payload->>'channelId' in (${YT}, ${YT_OTHER}, ${FB}) order by 1`)).rows.map((row) => row.label);
    const clear = async () => {
      if (TEST_DB) await db.execute(sql`delete from graphile_worker._private_jobs where payload->>'channelId' in (${YT}, ${YT_OTHER}, ${FB})`);
    };
    beforeEach(clear);
    afterEach(clear);

    it("are removed after 30 days once out of attempts, and kept while fresh, waiting, or of another platform", async () => {
      if (!TEST_DB) return;
      await draftJob("old spent", YT, 31, { spent: true });
      await draftJob("old waiting", YT, 31);
      await draftJob("fresh spent", YT, 29, { spent: true });
      await draftJob("facebook old spent", FB, 31, { spent: true });

      await sweep();

      expect(await queued()).toEqual(["facebook old spent", "fresh spent", "old waiting"]);
    });

    it("are removed with a removed channel unless running, and kept for another channel", async () => {
      if (!TEST_DB) return;
      await db.update(channels).set({ deleted_at: ago(7), status: "disabled" }).where(eq(channels.id, YT));
      await draftJob("spent", YT, 1, { spent: true });
      await draftJob("waiting", YT, 1);
      await draftJob("running", YT, 1, { locked: true });
      await draftJob("neighbour spent", YT_OTHER, 1, { spent: true });

      await sweep();

      expect(await queued()).toEqual(["neighbour spent", "running"]);
    });
  });
});
