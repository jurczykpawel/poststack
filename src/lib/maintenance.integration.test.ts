import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let pruneExpired: typeof import("./maintenance").pruneExpired;

const WS = "aaaaaaaa-0000-0000-0000-0000000000f0";
const RULE = "aaaaaaaa-0000-0000-0000-0000000000f1";
const CONTACT_OLD = "aaaaaaaa-0000-0000-0000-0000000000f2";
const CONTACT_NEW = "aaaaaaaa-0000-0000-0000-0000000000f3";
const CH = "aaaaaaaa-0000-0000-0000-0000000000f4";
const CONV = "aaaaaaaa-0000-0000-0000-0000000000f5";
const APV_OLD = "aaaaaaaa-0000-0000-0000-0000000000f6";
const APV_PENDING = "aaaaaaaa-0000-0000-0000-0000000000f7";
const APV_RECENT = "aaaaaaaa-0000-0000-0000-0000000000f8";
const JTI_OLD = "maint-int-jti-old";
const JTI_NEW = "maint-int-jti-new";
const RL_OLD = "maint-int-rl-old";
const RL_NEW = "maint-int-rl-new";

const NOW = new Date();
const PAST = new Date(NOW.getTime() - 60_000);
const FUTURE = new Date(NOW.getTime() + 3_600_000);
const DAY = 86_400_000;

async function cleanup() {
  // rule_cooldowns FK to rules + contacts; deleting the workspace cascades all three.
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.revokedTokens).where(inArray(s.revokedTokens.jti, [JTI_OLD, JTI_NEW]));
  await db.delete(s.rateLimitCounters).where(inArray(s.rateLimitCounters.key, [RL_OLD, RL_NEW]));
}

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  // The cleanup raises delivery alerts, and that module checks the app's settings when it loads.
  process.env.ENCRYPTION_KEY ??= "0".repeat(64);
  process.env.JWT_SECRET ??= "test-secret-at-least-32-characters-long";
  process.env.APP_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  ({ pruneExpired } = await import("./maintenance"));
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await cleanup();
  await db.insert(s.workspaces).values({ id: WS, name: "M", slug: `m-${WS}` });
  await db.insert(s.autoReplyRules).values({
    id: RULE, workspace_id: WS, name: "R", trigger_type: "keyword", trigger_config: {}, response_type: "text", response_config: { text: "x" },
  });
  await db.insert(s.contacts).values([{ id: CONTACT_OLD, workspace_id: WS }, { id: CONTACT_NEW, workspace_id: WS }]);
  await db.insert(s.ruleCooldowns).values([
    { rule_id: RULE, contact_id: CONTACT_OLD, expires_at: PAST },
    { rule_id: RULE, contact_id: CONTACT_NEW, expires_at: FUTURE },
  ]);
  await db.insert(s.revokedTokens).values([
    { jti: JTI_OLD, expires_at: PAST },
    { jti: JTI_NEW, expires_at: FUTURE },
  ]);
  await db.insert(s.rateLimitCounters).values([
    { key: RL_OLD, count: 1, window_start: new Date(NOW.getTime() - 7_200_000) },
    { key: RL_NEW, count: 1, window_start: NOW },
  ]);
  // fixtures: terminal delivery rows + resolved approvals (history that should age out),
  // alongside a held delivery + a pending approval (live state that must never be pruned).
  await db.insert(s.channels).values({ id: CH, workspace_id: WS, platform: "facebook", platform_id: "PG-MNT", token_encrypted: "x", webhook_secret: "s" });
  await db.insert(s.conversations).values({ id: CONV, workspace_id: WS, channel_id: CH, contact_id: CONTACT_NEW, platform: "facebook" });
  const OLD_TS = new Date(NOW.getTime() - 91 * DAY);
  const RECENT_TS = new Date(NOW.getTime() - 1 * DAY);
  await db.insert(s.outboundDeliveries).values([
    { delivery_key: "dk-term-old", workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sent", payload: {}, updated_at: OLD_TS },
    { delivery_key: "dk-held-old", workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "held", payload: {}, updated_at: OLD_TS },
    { delivery_key: "dk-term-recent", workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "failed", payload: {}, updated_at: RECENT_TS },
  ]);
  await db.insert(s.pendingApprovals).values([
    { id: APV_OLD, workspace_id: WS, rule_id: RULE, conversation_id: CONV, contact_id: CONTACT_NEW, channel_id: CH, recipient_platform_id: "PSID", proposed_content: {}, status: "approved", resolved_at: OLD_TS },
    { id: APV_PENDING, workspace_id: WS, rule_id: RULE, conversation_id: CONV, contact_id: CONTACT_NEW, channel_id: CH, recipient_platform_id: "PSID", proposed_content: {}, status: "pending", created_at: OLD_TS },
    { id: APV_RECENT, workspace_id: WS, rule_id: RULE, conversation_id: CONV, contact_id: CONTACT_NEW, channel_id: CH, recipient_platform_id: "PSID", proposed_content: {}, status: "rejected", resolved_at: RECENT_TS },
  ]);
});

afterAll(async () => {
  if (TEST_DB) await cleanup();
});

describe("pruneExpired (real Postgres)", () => {
  it("removes expired ephemeral rows and keeps live ones", async () => {
    if (!TEST_DB) return;
    await pruneExpired(NOW);

    const cds = await db.select().from(s.ruleCooldowns).where(eq(s.ruleCooldowns.rule_id, RULE));
    expect(cds.map((r) => r.contact_id)).toEqual([CONTACT_NEW]);

    const toks = await db.select().from(s.revokedTokens).where(inArray(s.revokedTokens.jti, [JTI_OLD, JTI_NEW]));
    expect(toks.map((r) => r.jti)).toEqual([JTI_NEW]);
  });

  it("drops rate-limit windows older than an hour, keeps recent", async () => {
    if (!TEST_DB) return;
    await pruneExpired(NOW);
    const rls = await db.select().from(s.rateLimitCounters).where(inArray(s.rateLimitCounters.key, [RL_OLD, RL_NEW]));
    expect(rls.map((r) => r.key)).toEqual([RL_NEW]);
  });

  // the delivery ledger is the busiest table by row count; its terminal rows (sent/failed/
  // expired/unknown) are history and must age out, but a `held` row is live (awaiting drain) and
  // must survive regardless of age.
  it("prunes terminal deliveries past the window, keeps held + recent", async () => {
    if (!TEST_DB) return;
    await pruneExpired(NOW);
    const dels = await db.select().from(s.outboundDeliveries).where(eq(s.outboundDeliveries.channel_id, CH));
    expect(dels.map((r) => r.delivery_key).sort()).toEqual(["dk-held-old", "dk-term-recent"]);
  });

  // resolved approvals (approved/rejected) are history; a `pending` approval is live work
  // and must never be pruned, no matter how old.
  it("prunes resolved approvals past the window, keeps pending + recent", async () => {
    if (!TEST_DB) return;
    await pruneExpired(NOW);
    const apvs = await db.select().from(s.pendingApprovals).where(eq(s.pendingApprovals.workspace_id, WS));
    expect(apvs.map((r) => r.id).sort()).toEqual([APV_PENDING, APV_RECENT].sort());
  });

  const cleanUp = async (now: Date) => {
    await (await import("./maintenance")).sweepInterruptedSends(now);
    await pruneExpired(now);
  };

  it("marks an interrupted send unknown while its reply still waits, and keeps that record", async () => {
    if (!TEST_DB) return;
    const [reply] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "r", status: "pending" }).returning({ id: s.messages.id });
    const row = { workspace_id: WS, channel_id: CH, task_name: "outgoing-message" as const, payload: { heldMessageId: reply!.id } };
    await db.insert(s.outboundDeliveries).values([
      { ...row, delivery_key: "dk-interrupted", status: "sending", updated_at: new Date(NOW.getTime() - 5 * 3_600_000) },
      { ...row, delivery_key: "dk-unknown-old", status: "unknown", updated_at: new Date(NOW.getTime() - 91 * DAY) },
    ]);
    await cleanUp(NOW);
    const rows = await db.select().from(s.outboundDeliveries).where(inArray(s.outboundDeliveries.delivery_key, ["dk-interrupted", "dk-unknown-old"]));
    expect(rows.map((r) => r.status)).toEqual(["unknown", "unknown"]);
  });

  it("shows an interrupted resumed reply as delivery unknown and keeps its record", async () => {
    if (!TEST_DB) return;
    const [reply] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "r", status: "held" }).returning({ id: s.messages.id });
    await db.insert(s.outboundDeliveries).values({ delivery_key: "dk-held-cut", workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sending", payload: { heldMessageId: reply!.id }, updated_at: new Date(NOW.getTime() - 5 * 3_600_000) });
    await cleanUp(NOW);
    await cleanUp(new Date(NOW.getTime() + 8 * DAY));
    expect((await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, "dk-held-cut") }))?.status).toBe("unknown");
    expect((await db.query.messages.findFirst({ where: eq(s.messages.id, reply!.id) }))?.status).toBe("pending");
  });

  describe("a reply still pending a day after it was queued", () => {
    const pending = async (created_at = new Date(NOW.getTime() - 25 * 3_600_000)) => {
      const [m] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "r", status: "pending", created_at }).returning({ id: s.messages.id });
      return m!.id;
    };
    const job = async (id: string, attempts: number, locked: string | null = null, runAt = "0") => {
      const { rows } = await db.execute<{ id: string }>(sql`select id from graphile_worker.add_job('outgoing-message', ${JSON.stringify({ heldMessageId: id })}::json, max_attempts => 3, run_at => now() + ${runAt}::interval)`);
      await db.execute(sql`update graphile_worker._private_jobs set attempts = ${attempts}, locked_at = now() - ${locked}::interval, locked_by = ${locked && "w"} where id = ${rows[0]!.id}`);
    };
    const delivery = (id: string, status: "failed" | "sending" | "unknown" | "held") => db.insert(s.outboundDeliveries)
      .values({ delivery_key: `dk-${id}`, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status, payload: { heldMessageId: id }, updated_at: NOW });
    const entry = async (id: string) => (await db.query.messages.findFirst({ where: eq(s.messages.id, id), columns: { status: true, failure_reason: true } }))!;
    afterEach(async () => { if (TEST_DB) await db.execute(sql`truncate table graphile_worker._private_jobs cascade`); });

    it("fails with a reason when nothing is left to send it", async () => {
      if (!TEST_DB) return;
      const [bare, dead, deadLocked] = [await pending(), await pending(), await pending()];
      await job(dead, 3);
      await delivery(dead, "failed");
      await job(deadLocked, 3, "5 hours");
      await pruneExpired(NOW);
      for (const id of [bare, dead, deadLocked]) expect(await entry(id)).toEqual({ status: "failed", failure_reason: expect.stringMatching(/not sent/) });
    });

    it("stays while its job can still run or its delivery is undecided", async () => {
      if (!TEST_DB) return;
      const waiting = [await pending(), await pending(), await pending(), await pending(), await pending(), await pending(NOW)];
      await job(waiting[0]!, 1, null, "20 hours"); // a long platform limit
      await delivery(waiting[0]!, "failed");
      await job(waiting[1]!, 3, "1 minute"); // the last try is running
      await delivery(waiting[2]!, "sending");
      await delivery(waiting[3]!, "unknown");
      await delivery(waiting[4]!, "held");
      await pruneExpired(NOW);
      for (const id of waiting) expect(await entry(id)).toEqual({ status: "pending", failure_reason: null });
    });
  });

  // a delivery committed `sending` whose job then crashed AND exhausted its retries is reported by the
  // sweep and ages out like any other unknown send; a fresh `sending` row is left alone.
  it("keeps an old interrupted send as unknown, leaves a fresh one", async () => {
    if (!TEST_DB) return;
    await db.insert(s.outboundDeliveries).values([
      { delivery_key: "dk-sending-stuck", workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sending", payload: {}, updated_at: new Date(NOW.getTime() - 8 * DAY) },
      { delivery_key: "dk-sending-fresh", workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sending", payload: {}, updated_at: new Date(NOW.getTime() - 600_000) },
    ]);
    await cleanUp(NOW);
    const rows = await db.select().from(s.outboundDeliveries).where(inArray(s.outboundDeliveries.delivery_key, ["dk-sending-stuck", "dk-sending-fresh"]));
    expect(rows.map((r) => `${r.delivery_key} ${r.status}`).sort()).toEqual(["dk-sending-fresh sending", "dk-sending-stuck unknown"]);
  });

  it("sweeps orphan (channel_id NULL) webhook_events past 60 days, keeps a fresh orphan + a channel-owned old row", async () => {
    if (!TEST_DB) return;
    await db.insert(s.webhookEvents).values([
      { event_key: "we-orphan-old", event_type: "message", raw: {}, channel_id: null, received_at: new Date(NOW.getTime() - 70 * DAY) },
      { event_key: "we-orphan-fresh", event_type: "message", raw: {}, channel_id: null, received_at: new Date(NOW.getTime() - 10 * DAY) },
      { event_key: "we-owned-old", event_type: "message", raw: {}, channel_id: CH, received_at: new Date(NOW.getTime() - 70 * DAY) },
    ]);
    await pruneExpired(NOW);
    expect(await db.query.webhookEvents.findFirst({ where: eq(s.webhookEvents.event_key, "we-orphan-old") })).toBeUndefined();
    expect(await db.query.webhookEvents.findFirst({ where: eq(s.webhookEvents.event_key, "we-orphan-fresh") })).toBeDefined();
    expect(await db.query.webhookEvents.findFirst({ where: eq(s.webhookEvents.event_key, "we-owned-old") })).toBeDefined();
    await db.delete(s.webhookEvents).where(inArray(s.webhookEvents.event_key, ["we-orphan-fresh", "we-owned-old"]));
  });

  // DB-clock columns (created_at here) must use a UTC cutoff so a non-UTC host doesn't
  // shift the boundary and prune a row that's still inside its TTL.
  describe("timezone safety", () => {
    const ORIGINAL_TZ = process.env.TZ;
    beforeAll(() => { process.env.TZ = "Europe/Warsaw"; });
    afterAll(() => { process.env.TZ = ORIGINAL_TZ; });

    // outbound_deliveries.updated_at is app-clock (terminal transitions write it via
    // $onUpdate(new Date())), so its prune stays on the plain Date cutoff: an app-clock terminal row
    // past the 90-day window is pruned even on a non-UTC host (a UTC cutoff over-retained it there).
    it("prunes an app-clock terminal delivery past its 90-day window on a non-UTC host", async () => {
      if (!TEST_DB) return;
      const KEY = "dk-tz-appclock-term";
      await db.delete(s.outboundDeliveries).where(eq(s.outboundDeliveries.delivery_key, KEY));
      // App-clock updated_at (JS Date), 90 days + 1h old → past the window.
      const appClockOld = new Date(NOW.getTime() - (90 * DAY + 3_600_000));
      await db.insert(s.outboundDeliveries).values({
        delivery_key: KEY, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status: "sent", payload: {}, updated_at: appClockOld,
      });

      await pruneExpired(new Date());

      expect(await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, KEY) })).toBeUndefined();
    });

    // a follow-gate fresh-`sent` row now writes updated_at app-clock (not the DB-clock
    // DEFAULT), so an in-window terminal follow-gate row is NOT over-pruned by the plain-Date ledger
    // cutoff on a non-UTC host.
    it("keeps an in-window app-clock follow-gate terminal row on a non-UTC host", async () => {
      if (!TEST_DB) return;
      const KEY = "dk-tz-followgate-inwindow";
      await db.delete(s.outboundDeliveries).where(eq(s.outboundDeliveries.delivery_key, KEY));
      // App-clock updated_at (JS Date), 89 days old → INSIDE the 90-day window.
      await db.insert(s.outboundDeliveries).values({
        delivery_key: KEY, workspace_id: WS, channel_id: CH, task_name: "follow-gate", status: "sent", payload: {}, updated_at: new Date(NOW.getTime() - 89 * DAY),
      });

      await pruneExpired(new Date());

      expect(await db.query.outboundDeliveries.findFirst({ where: eq(s.outboundDeliveries.delivery_key, KEY) })).toBeDefined();
    });
  });
});
