import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { NormalizedEmail } from "@/lib/platforms/email";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let poll: typeof import("./poll");
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let decryptTokens: typeof import("@/lib/crypto").decryptTokens;
let closeQueue: typeof import("@/lib/queue/client").closeQueue;
let GmailProvider: typeof import("@/lib/platforms/gmail").GmailProvider;

const WS = "22220000-0000-0000-0000-0000000000b1";
const CH = "22220000-0000-0000-0000-0000000000b2";
const INBOX = "support@firma.pl";

function email(id: string, from: string, internalDate: number, subject = `Re ${id}`): NormalizedEmail {
  return {
    messageId: `<rfc-${id}@mail>`,
    threadId: `thread-${id}`,
    fromEmail: from,
    fromName: undefined,
    subject,
    text: `body ${id}`,
    internalDate,
  };
}

async function pendingJobs() {
  const rows = await db.execute(
    sql`select t.identifier as task_identifier, j.payload
        from graphile_worker._private_jobs j
        join graphile_worker._private_tasks t on t.id = j.task_id
        order by j.created_at`,
  );
  return (rows as unknown as { rows: { task_identifier: string; payload: unknown }[] }).rows;
}

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.GOOGLE_CLIENT_ID = "gid";
  process.env.GOOGLE_CLIENT_SECRET = "gsec";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  poll = await import("./poll");
  ({ encryptTokens, decryptTokens } = await import("@/lib/crypto"));
  ({ closeQueue } = await import("@/lib/queue/client"));
  ({ GmailProvider } = await import("@/lib/platforms/gmail"));
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "GM", slug: `gm-${WS}` });
  await db.insert(s.channels).values({
    id: CH, workspace_id: WS, platform: "gmail", platform_id: INBOX, display_name: "Support",
    token_encrypted: encryptTokens({ access_token: "at", refresh_token: "rt", expires_at: Math.floor(Date.now() / 1000) + 30 * 24 * 3600 }),
    webhook_secret: "s", status: "active", gmail_query: "in:inbox",
    gmail_sync_cursor: "1700000000000", // already past first connect → normal poll path
    gmail_seen_ids: [], // initialised (NULL = "start from now", covered below)
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  if (closeQueue) await closeQueue();
});

describe("pollEmailChannel (real Postgres)", () => {
  it("enqueues one incoming-message per new mail with email threading + canonicalized sender, advances cursor", async () => {
    if (!TEST_DB) return;
    const m1 = email("a", "J.a.N+promo@googlemail.com", 1700000001000, "Zażółć gęślą");
    const m2 = email("b", "Anna@FIRMA.PL", 1700000002000);
    vi.spyOn(GmailProvider.prototype, "listNewMessages").mockResolvedValue(["a", "b"]);
    vi.spyOn(GmailProvider.prototype, "fetchMessage").mockImplementation(async (_ch, id) => (id === "a" ? m1 : m2));

    const r = await poll.pollEmailChannel(CH);
    expect(r.ingested).toBe(2);
    expect(r.cursor).toBe("1700000002000");

    const jobs = await pendingJobs();
    expect(jobs.filter((j) => j.task_identifier === "incoming-message")).toHaveLength(2);
    const payloads = jobs.map((j) => j.payload as Record<string, unknown>);
    const pa = payloads.find((p) => p.mid === "<rfc-a@mail>")!;
    expect(pa.platform).toBe("gmail");
    expect(pa.channelId).toBe(CH);
    expect(pa.pageId).toBe(INBOX);
    expect(pa.recipientId).toBe(INBOX);
    expect(pa.senderId).toBe("jan@gmail.com"); // canonicalized
    expect(pa.threadType).toBe("email");
    expect(pa.threadId).toBe("thread-a");
    expect(pa.subject).toBe("Zażółć gęślą");
    expect(pa.text).toBe("body a");
    expect(pa.timestamp).toBe(1700000001); // seconds, the worker contract
    const pb = payloads.find((p) => p.mid === "<rfc-b@mail>")!;
    expect(pb.senderId).toBe("anna@firma.pl");

    const ch = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { gmail_sync_cursor: true } });
    expect(ch!.gmail_sync_cursor).toBe("1700000002000");
  });

  it("re-poll with the advanced cursor yields zero new (cursor passed to provider)", async () => {
    if (!TEST_DB) return;
    vi.spyOn(GmailProvider.prototype, "fetchMessage").mockResolvedValue(email("a", "a@x.pl", 1700000001000));
    const list = vi.spyOn(GmailProvider.prototype, "listNewMessages").mockResolvedValueOnce(["a"]).mockResolvedValueOnce([]);

    const r1 = await poll.pollEmailChannel(CH);
    expect(r1.ingested).toBe(1);
    const r2 = await poll.pollEmailChannel(CH);
    expect(r2.ingested).toBe(0);
    // second call received the advanced cursor, not null.
    expect(list.mock.calls[1][1]).toBe("1700000001000");
  });

  it("ingests a mail that matches the filter later (older date than the cursor) exactly once, never refetching known ids", async () => {
    if (!TEST_DB) return;
    const a = email("a", "a@x.pl", 1700000009000); // newer, ingested first
    const b = email("b", "b@x.pl", 1700000002000); // older, label added afterwards
    const fetch = vi.spyOn(GmailProvider.prototype, "fetchMessage").mockImplementation(async (_ch, id) => (id === "a" ? a : b));
    vi.spyOn(GmailProvider.prototype, "listNewMessages")
      .mockResolvedValueOnce(["a"])
      .mockResolvedValueOnce(["a", "b"]) // lookback window re-lists a, and now also b
      .mockResolvedValueOnce(["a", "b"]);

    expect((await poll.pollEmailChannel(CH)).ingested).toBe(1);
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(1); // only b
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(0); // nothing twice

    expect(fetch.mock.calls.map((c) => c[1])).toEqual(["a", "b"]); // no extra fetch for known ids
    const jobs = (await pendingJobs()).filter((j) => j.task_identifier === "incoming-message");
    expect(jobs.map((j) => (j.payload as Record<string, unknown>).mid).sort()).toEqual(["<rfc-a@mail>", "<rfc-b@mail>"]);
    const ch = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { gmail_sync_cursor: true } });
    expect(ch!.gmail_sync_cursor).toBe("1700000009000"); // cursor never moves backwards
  });

  it("first poll after connect (null cursor) establishes a forward-only baseline, ingests nothing historical", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ gmail_sync_cursor: null }).where(eq(s.channels.id, CH));
    const list = vi.spyOn(GmailProvider.prototype, "listNewMessages").mockResolvedValue(["a", "b"]);
    const fetchSpy = vi.spyOn(GmailProvider.prototype, "fetchMessage");
    const before = Date.now();

    const r = await poll.pollEmailChannel(CH);

    expect(r.ingested).toBe(0); // no inbox backfill
    expect(list).toHaveBeenCalledTimes(1); // listed once, only to mark the window as seen
    expect(fetchSpy).not.toHaveBeenCalled(); // ...never fetched
    expect((await pendingJobs()).filter((j) => j.task_identifier === "incoming-message")).toHaveLength(0);
    const ch = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { gmail_sync_cursor: true } });
    expect(Number(ch!.gmail_sync_cursor)).toBeGreaterThanOrEqual(before); // baseline = now
  });

  it("skips the mailbox's own sent messages (no self-echo / auto-reply loop) but advances the cursor", async () => {
    if (!TEST_DB) return;
    // A broad filter matches the Sent copy of our own reply (from = the channel's own address).
    const own = email("own", INBOX, 1700000003000, "Re: hi");
    const fromClient = email("c", "client@x.pl", 1700000004000, "hi");
    vi.spyOn(GmailProvider.prototype, "listNewMessages").mockResolvedValue(["own", "c"]);
    vi.spyOn(GmailProvider.prototype, "fetchMessage").mockImplementation(async (_ch, id) => (id === "own" ? own : fromClient));

    const r = await poll.pollEmailChannel(CH);

    expect(r.ingested).toBe(1); // only the client mail, not our own send
    const jobs = (await pendingJobs()).filter((j) => j.task_identifier === "incoming-message");
    expect(jobs).toHaveLength(1);
    expect((jobs[0].payload as Record<string, unknown>).senderId).toBe("client@x.pl");
    expect(r.cursor).toBe("1700000004000"); // cursor still advances past the skipped self-send
  });

  it("refreshes the token on-demand when near expiry, before hitting the API", async () => {
    if (!TEST_DB) return;
    // expired token → near expiry → the poll must refresh + persist before listing
    await db.update(s.channels).set({
      token_encrypted: encryptTokens({ access_token: "stale", refresh_token: "rt", expires_at: Math.floor(Date.now() / 1000) - 10 }),
    }).where(eq(s.channels.id, CH));
    const refresh = vi.spyOn(GmailProvider.prototype, "refreshToken").mockResolvedValue({
      access_token: "fresh", refresh_token: "rt", expires_at: Math.floor(Date.now() / 1000) + 3600,
    });
    vi.spyOn(GmailProvider.prototype, "listNewMessages").mockResolvedValue([]);

    await poll.pollEmailChannel(CH);

    expect(refresh).toHaveBeenCalledOnce();
    const ch = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { token_encrypted: true } });
    expect(decryptTokens(ch!.token_encrypted).access_token).toBe("fresh"); // refreshed token persisted
  });
});

// A fake Gmail mailbox: honours the lookback window like `after:` does (strict = no lookback).
const DAY = 24 * 3600 * 1000;
function fakeMailbox(mails: Map<string, number>) {
  const list = vi.spyOn(GmailProvider.prototype, "listNewMessages").mockImplementation(async (_ch, cursor, opts) => {
    const from = Number(cursor) - (opts?.lookback === false ? 0 : 3 * DAY);
    return [...mails].filter(([, d]) => d > from).sort((a, b) => b[1] - a[1]).map(([id]) => id).slice(0, (opts?.maxPages ?? 5) * 100);
  });
  const fetchSpy = vi.spyOn(GmailProvider.prototype, "fetchMessage").mockImplementation(async (_ch, id) => email(id, "c@x.pl", mails.get(id)!));
  return { list, fetchSpy };
}
const incomingMids = async () => (await pendingJobs()).filter((j) => j.task_identifier === "incoming-message").map((j) => (j.payload as Record<string, unknown>).mid).sort();

describe("forward-only ingest (no backfill of old mail)", () => {
  it("connect → poll 1 → poll 2 with 1-2 day old mail ingests nothing; later mail and late-labelled mail are ingested", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ gmail_sync_cursor: null, gmail_seen_ids: null }).where(eq(s.channels.id, CH));
    const now = Date.now();
    const mails = new Map([["old1", now - DAY], ["old2", now - 2 * DAY]]);
    const { fetchSpy } = fakeMailbox(mails);

    expect((await poll.pollEmailChannel(CH)).ingested).toBe(0);
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    mails.set("fresh", Date.now() + 1000); // arrives after the baseline
    mails.set("late", now - DAY / 2); // old date, label added only now: matches the filter later
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(2);
    expect(await incomingMids()).toEqual(["<rfc-fresh@mail>", "<rfc-late@mail>"]);
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(0);
  });

  it("existing channel with never-initialised seen ids (just migrated): window is marked seen without fetching", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ gmail_seen_ids: null }).where(eq(s.channels.id, CH));
    const cur = 1700000000000;
    const { fetchSpy } = fakeMailbox(new Map([["in-window", cur - DAY], ["newer", cur + 5000]]));
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(1);
    expect(fetchSpy.mock.calls.map((c) => c[1])).toEqual(["newer"]);
  });

  it("changing the ingest filter does not backfill: next poll only marks the window as seen", async () => {
    if (!TEST_DB) return;
    const { setChannelGmailQuery } = await import("@/lib/channels/service");
    const now = Date.now();
    await db.update(s.channels).set({ gmail_sync_cursor: String(now - 60_000), gmail_seen_ids: ["match-old"] }).where(eq(s.channels.id, CH));
    const { fetchSpy } = fakeMailbox(new Map([["match-old", now - DAY]]));
    await setChannelGmailQuery(WS, CH, "label:Support");
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("failed fetch mid-batch", () => {
  it("keeps already handled ids seen, so the retry does not enqueue them again; the failing id stays unseen", async () => {
    if (!TEST_DB) return;
    const mails = new Map([["n1", 1700000003000], ["n2", 1700000002000], ["n3", 1700000001000]]);
    const { fetchSpy } = fakeMailbox(mails);
    let fail = true;
    fetchSpy.mockImplementation(async (_ch, id) => {
      if (id === "n2" && fail) throw new Error("gmail: fetch failed (500)");
      return email(id, "c@x.pl", mails.get(id)!);
    });
    await expect(poll.pollEmailChannel(CH)).rejects.toThrow("500");
    const mid = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { gmail_seen_ids: true } });
    expect(mid!.gmail_seen_ids).toEqual(["n1"]);

    fail = false;
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(2);
    expect(await incomingMids()).toEqual(["<rfc-n1@mail>", "<rfc-n2@mail>", "<rfc-n3@mail>"]);
  });

  it("seen ids shrink to what Gmail still lists (no arbitrary cap)", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ gmail_seen_ids: ["gone", "a"] }).where(eq(s.channels.id, CH));
    fakeMailbox(new Map([["a", 1700000001000], ["b", 1700000002000]]));
    await poll.pollEmailChannel(CH);
    const ch = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { gmail_seen_ids: true } });
    expect([...ch!.gmail_seen_ids!].sort()).toEqual(["a", "b"]);
  });
});

describe("edges of the forward-only ingest (rev1222b F1-F4)", () => {
  const seenOf = async () => (await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { gmail_seen_ids: true, gmail_sync_cursor: true, gmail_query: true } }))!;

  it("F3: a failing old mail does not move the cursor, so it is still listed and ingested on the next poll (new mail once)", async () => {
    if (!TEST_DB) return;
    const now = Date.now();
    await db.update(s.channels).set({ gmail_sync_cursor: String(now - 10 * DAY) }).where(eq(s.channels.id, CH));
    const mails = new Map([["N", now - 60_000], ["X", now - 12 * DAY]]); // X: old date, label added only now
    const { fetchSpy } = fakeMailbox(mails);
    let fail = true;
    fetchSpy.mockImplementation(async (_ch, id) => {
      if (id === "X" && fail) throw new Error("gmail: fetch failed (500)");
      return email(id, "c@x.pl", mails.get(id)!);
    });
    await expect(poll.pollEmailChannel(CH)).rejects.toThrow("500");
    expect((await seenOf()).gmail_sync_cursor).toBe(String(now - 10 * DAY)); // cursor untouched
    fail = false;
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(1);
    expect(await incomingMids()).toEqual(["<rfc-N@mail>", "<rfc-X@mail>"]);
  });

  it("F1: saving the same filter is a no-op; the next poll still ingests mail that arrived since the last poll", async () => {
    if (!TEST_DB) return;
    const { setChannelGmailQuery } = await import("@/lib/channels/service");
    const now = Date.now();
    await db.update(s.channels).set({ gmail_sync_cursor: String(now - 10 * 60_000) }).where(eq(s.channels.id, CH));
    fakeMailbox(new Map([["arrived", now - 30_000]]));
    await setChannelGmailQuery(WS, CH, "in:inbox"); // unchanged
    const row = await seenOf();
    expect(row.gmail_sync_cursor).toBe(String(now - 10 * 60_000));
    expect(row.gmail_seen_ids).toEqual([]);
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(1);
  });

  it("F1: a real filter change ingests the mail of the last minutes under the old filter, then restarts from now", async () => {
    if (!TEST_DB) return;
    const { setChannelGmailQuery } = await import("@/lib/channels/service");
    const now = Date.now();
    await db.update(s.channels).set({ gmail_sync_cursor: String(now - 10 * 60_000), gmail_seen_ids: ["old"] }).where(eq(s.channels.id, CH));
    const { fetchSpy } = fakeMailbox(new Map([["arrived", now - 30_000], ["old", now - DAY]]));
    await setChannelGmailQuery(WS, CH, "label:Support");
    expect(await incomingMids()).toEqual(["<rfc-arrived@mail>"]);
    const row = await seenOf();
    expect(row.gmail_query).toBe("label:Support");
    expect(row.gmail_seen_ids).toBeNull();
    expect(Number(row.gmail_sync_cursor)).toBeGreaterThanOrEqual(now);
    fetchSpy.mockClear();
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("F2: a filter change that lands while a poll is running is not overwritten; the next poll backfills nothing", async () => {
    if (!TEST_DB) return;
    const now = Date.now();
    await db.update(s.channels).set({ gmail_sync_cursor: String(now - 5 * 60_000), gmail_seen_ids: ["i1", "s2"] }).where(eq(s.channels.id, CH));
    const mails = new Map([["i1", now - 3600_000], ["s2", now - 2 * DAY]]);
    const { list, fetchSpy } = fakeMailbox(mails);
    const base = list.getMockImplementation()!;
    let changed = false;
    list.mockImplementation(async (...a) => {
      const r = await base(...a);
      if (!changed) {
        changed = true; // the operator saves a new filter between the poll's read and its writes
        await db.update(s.channels).set({ gmail_query: "label:Support", gmail_sync_cursor: String(Date.now()), gmail_seen_ids: null }).where(eq(s.channels.id, CH));
      }
      return r;
    });
    await poll.pollEmailChannel(CH);
    expect((await seenOf()).gmail_seen_ids).toBeNull(); // the poll did not write over the reset
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await incomingMids()).toEqual([]);
  });

  it("F4: more than 500 mails in the window at connect are all marked seen; mail leaving the filter does not surface pre-connect mail", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ gmail_sync_cursor: null, gmail_seen_ids: null }).where(eq(s.channels.id, CH));
    const now = Date.now();
    const mails = new Map(Array.from({ length: 520 }, (_, i) => [`m${String(i).padStart(3, "0")}`, now - (i + 1) * 60_000] as [string, number]));
    const { fetchSpy } = fakeMailbox(mails);
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(0);
    expect((await seenOf()).gmail_seen_ids).toHaveLength(520);
    for (let i = 0; i < 30; i++) mails.delete(`m${String(i).padStart(3, "0")}`); // 30 newest archived
    expect((await poll.pollEmailChannel(CH)).ingested).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("filter save safety (rev1222c S1, S2, N5, N6)", () => {
  const rowOf = async () => (await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { gmail_seen_ids: true, gmail_sync_cursor: true, gmail_query: true, deleted_at: true } }))!;

  it("S2: when the save's poll fails the filter is not changed, the cursor is untouched and the save errors with 502", async () => {
    if (!TEST_DB) return;
    const { applyGmailQuery } = await import("@/lib/channels/service");
    const now = Date.now();
    await db.update(s.channels).set({ gmail_sync_cursor: String(now - 10 * 60_000), gmail_seen_ids: ["old"] }).where(eq(s.channels.id, CH));
    const { list } = fakeMailbox(new Map([["arrived", now - 30_000]]));
    list.mockRejectedValue(new Error("gmail: list failed (500)"));
    await expect(applyGmailQuery(WS, CH, "label:Support")).rejects.toMatchObject({ status: 502, message: expect.stringContaining("filter was not changed") });
    const row = await rowOf();
    expect(row.gmail_query).toBe("in:inbox");
    expect(row.gmail_sync_cursor).toBe(String(now - 10 * 60_000));
    expect(row.gmail_seen_ids).toEqual(["old"]);
  });

  it("S2: a failing fetch in the save's poll also aborts the save", async () => {
    if (!TEST_DB) return;
    const { applyGmailQuery } = await import("@/lib/channels/service");
    const now = Date.now();
    await db.update(s.channels).set({ gmail_sync_cursor: String(now - 10 * 60_000) }).where(eq(s.channels.id, CH));
    const { fetchSpy } = fakeMailbox(new Map([["x", now - 30_000]]));
    fetchSpy.mockRejectedValue(new Error("gmail: fetch failed (500)"));
    await expect(applyGmailQuery(WS, CH, "label:Support")).rejects.toMatchObject({ status: 502 });
    expect((await rowOf()).gmail_query).toBe("in:inbox");
  });

  it("S1: a non-active (paused) channel is reset without polling: no list, no fetch, forward-only", async () => {
    if (!TEST_DB) return;
    const { applyGmailQuery } = await import("@/lib/channels/service");
    const now = Date.now();
    await db.update(s.channels).set({ status: "paused", gmail_sync_cursor: String(now - 6 * DAY) }).where(eq(s.channels.id, CH));
    const { list, fetchSpy } = fakeMailbox(new Map([["m1", now - 5 * DAY]]));
    expect(await applyGmailQuery(WS, CH, "label:Support")).toMatchObject({ gmail_query: "label:Support" });
    expect(list).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    const row = await rowOf();
    expect(row.gmail_seen_ids).toBeNull();
    expect(Number(row.gmail_sync_cursor)).toBeGreaterThanOrEqual(now);
  });

  it("N4: clearing the filter returns null, and a stored empty string saved as empty stays null", async () => {
    if (!TEST_DB) return;
    const { applyGmailQuery } = await import("@/lib/channels/service");
    fakeMailbox(new Map());
    expect(await applyGmailQuery(WS, CH, "")).toMatchObject({ gmail_query: null });
    await db.update(s.channels).set({ gmail_query: "" }).where(eq(s.channels.id, CH));
    expect(await applyGmailQuery(WS, CH, "")).toMatchObject({ gmail_query: null });
  });

  it("N5: the query is trimmed; a trailing space is not a change", async () => {
    if (!TEST_DB) return;
    const { applyGmailQuery } = await import("@/lib/channels/service");
    fakeMailbox(new Map());
    const before = (await rowOf()).gmail_sync_cursor;
    expect(await applyGmailQuery(WS, CH, "  in:inbox ")).toMatchObject({ gmail_query: "in:inbox" });
    expect((await rowOf()).gmail_sync_cursor).toBe(before);
    await applyGmailQuery(WS, CH, "label:X ");
    expect((await rowOf()).gmail_query).toBe("label:X");
  });

  it("N6: a soft-deleted channel is not found and its row is untouched", async () => {
    if (!TEST_DB) return;
    const { applyGmailQuery, setChannelGmailQuery } = await import("@/lib/channels/service");
    await db.update(s.channels).set({ deleted_at: new Date() }).where(eq(s.channels.id, CH));
    const before = await rowOf();
    expect(await applyGmailQuery(WS, CH, "label:Support")).toBeNull();
    await expect(setChannelGmailQuery(WS, CH, "label:Support")).rejects.toMatchObject({ status: 404 });
    const after = await rowOf();
    expect(after.gmail_query).toBe(before.gmail_query);
    expect(after.gmail_sync_cursor).toBe(before.gmail_sync_cursor);
  });
});

describe("mail date reaches the stored conversation", () => {
  it("a mail dated 2 days ago is stored with that date, not the ingest time", async () => {
    if (!TEST_DB) return;
    const dated = Date.now() - 2 * DAY;
    fakeMailbox(new Map([["old-dated", dated]]));
    await poll.pollEmailChannel(CH);
    const job = (await pendingJobs()).find((j) => j.task_identifier === "incoming-message")!;
    const { processIncomingMessage } = await import("@/lib/workers/incoming-message-worker");
    await processIncomingMessage(job.payload as never, { logger: { info() {}, warn() {}, error() {}, debug() {} } } as never);
    const conv = await db.query.conversations.findFirst({ where: eq(s.conversations.channel_id, CH), columns: { last_message_at: true } });
    expect(Math.abs(conv!.last_message_at!.getTime() - dated)).toBeLessThan(1000);
  });
});

describe("sweepEmailChannels", () => {
  it("polls every active gmail channel", async () => {
    if (!TEST_DB) return;
    vi.spyOn(GmailProvider.prototype, "listNewMessages").mockResolvedValue(["a"]);
    vi.spyOn(GmailProvider.prototype, "fetchMessage").mockResolvedValue(email("a", "a@x.pl", 1700000001000));
    const r = await poll.sweepEmailChannels();
    expect(r.channels).toBe(1);
    expect(r.ingested).toBe(1);
  });
});

it.each(["revoked", "reconnected", "rotated"])("polls Gmail after refresh: %s", async (mode) => {
  await db.update(s.channels).set({
    token_encrypted: encryptTokens({ access_token: "old", refresh_token: "rt", expires_at: 1 }),
  }).where(eq(s.channels.id, CH));
  const replacement = encryptTokens({ access_token: "replacement" });
  const list = vi.spyOn(GmailProvider.prototype, "listNewMessages").mockResolvedValue([]);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    if (mode !== "revoked") await db.update(s.channels).set({ token_encrypted: replacement }).where(eq(s.channels.id, CH));
    if (mode === "rotated") return Response.json({ access_token: "late", expires_in: 3600 });
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  });
  if (mode === "revoked") {
    await expect(poll.pollEmailChannel(CH)).rejects.toThrow("reconnect required");
    expect(list).not.toHaveBeenCalled();
    expect((await db.query.channels.findFirst({ where: eq(s.channels.id, CH) }))?.status).toBe("needs_reauth");
    return;
  }
  await poll.pollEmailChannel(CH);
  expect(decryptTokens(list.mock.calls[0]![0].token_encrypted).access_token).toBe("replacement");
  expect(await db.query.channels.findFirst({ where: eq(s.channels.id, CH) })).toMatchObject({ status: "active", token_encrypted: replacement });
});
