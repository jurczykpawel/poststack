import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import commentThreads from "../../../tests/fixtures/inbox/youtube-comment-threads.json";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let poll: typeof import("./poll");
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let closeQueue: typeof import("@/lib/queue/client").closeQueue;

const WS = "11110000-0000-0000-0000-0000000000a1";
const CH = "11110000-0000-0000-0000-0000000000a2";
const YT_CHANNEL_ID = "UCmychannel";
const realFetch = globalThis.fetch;
/** `days` ago, at a whole second. */
const daysAgo = (days: number) => new Date(Math.floor(Date.now() / 1000) * 1000 - days * 86_400_000).toISOString();
commentThreads.response.items[0].snippet.topLevelComment.snippet.publishedAt = daysAgo(3);

function ytThread(id: string, publishedAt: string, author = `UCviewer-${id}`) {
  return {
    id: `t-${id}`,
    snippet: {
      videoId: "VIDx",
      topLevelComment: { id, snippet: { authorDisplayName: `viewer ${id}`, authorChannelId: { value: author }, textOriginal: `hello ${id}`, publishedAt, updatedAt: publishedAt } },
    },
  };
}

// commentThreads.list mock with controllable response.
let nextResponse: () => Response;
function setThreads(items: unknown[], etag = 'W/"e1"') {
  nextResponse = () => new Response(JSON.stringify({ etag, items }), { status: 200, headers: { "content-type": "application/json" } });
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
  ({ encryptTokens } = await import("@/lib/crypto"));
  ({ closeQueue } = await import("@/lib/queue/client"));
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.execute(sql`delete from webhook_events where event_key like ${`yt-comment:${CH}:%`}`);
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "YT", slug: `yt-${WS}` });
  // A connected YouTube channel with a still-valid access token (no refresh needed).
  await db.insert(s.channels).values({
    id: CH, workspace_id: WS, platform: "youtube", platform_id: YT_CHANNEL_ID, display_name: "My Channel", username: "@mine",
    token_encrypted: encryptTokens({ access_token: "at", refresh_token: "rt", expires_at: Math.floor(Date.now() / 1000) + 3600 }),
    webhook_secret: "s", status: "active",
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.execute(sql`delete from webhook_events where event_key like ${`yt-comment:${CH}:%`}`);
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  if (closeQueue) await closeQueue();
});

/** videos.list answer, shaped as in https://developers.google.com/youtube/v3/docs/videos/list; unknown ids are omitted. */
function videoList(titles: Record<string, string>) {
  const items = Object.entries(titles).map(([id, title]) => ({ kind: "youtube#video", etag: "v", id, snippet: { publishedAt: "2026-01-01T00:00:00Z", channelId: YT_CHANNEL_ID, title } }));
  return Response.json({ kind: "youtube#videoListResponse", etag: "l", items, pageInfo: { totalResults: items.length, resultsPerPage: items.length } });
}

function mockFetch() {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/commentThreads")) return nextResponse();
    if (url.includes("/videos?")) return videoList({ VIDx: "Video x" });
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

describe("pollYouTubeChannel (real Postgres)", () => {
  it.each(["closed", "snoozed"] as const)("emits a %s-to-open transition only for a newly ingested comment", async (status) => {
    if (!TEST_DB) return;
    const [contact] = await db.insert(s.contacts).values({ workspace_id: WS }).returning();
    await db.insert(s.contactChannels).values({ contact_id: contact.id, channel_id: CH, platform_sender_id: "UCexampleauthor" });
    const [conversation] = await db.insert(s.conversations).values({ workspace_id: WS, channel_id: CH, contact_id: contact.id, platform: "youtube", thread_type: "comment", thread_ref: "example-video", status }).returning();
    await db.update(s.channels).set({ status: "paused" }).where(eq(s.channels.id, CH));
    const fetchImpl = vi.fn(async () => Response.json(commentThreads.response)) as typeof fetch;
    expect((await poll.pollYouTubeChannel(CH, { fetchImpl })).ingested).toBe(1);
    const events = () => db.select().from(s.events).where(and(eq(s.events.workspace_id, WS), eq(s.events.type, "conversation.updated")));
    const emitted = await events();
    expect(emitted).toHaveLength(1);
    expect(emitted[0].payload).toMatchObject({ workspaceId: WS, conversationId: conversation.id, contactId: contact.id, channelId: CH,
      previous: { status, is_automation_paused: false, assigned_to: null }, current: { status: "open", is_automation_paused: false, assigned_to: null } });
    await poll.pollYouTubeChannel(CH, { fetchImpl });
    expect(await events()).toHaveLength(1);
    // A different comment in the same already open thread is activity, with no state transition.
    const next = structuredClone(commentThreads.response);
    next.items[0].snippet.topLevelComment.id = "example-comment-next";
    next.items[0].snippet.topLevelComment.snippet.publishedAt = daysAgo(2);
    await poll.pollYouTubeChannel(CH, { fetchImpl: vi.fn(async () => Response.json(next)) as typeof fetch });
    expect(await events()).toHaveLength(1);
  });

  it("emits comment.received once per newly ingested comment on a licensed instance", async () => {
    if (!TEST_DB) return;
    const { licenseInstance } = await import("@/lib/license/__fixtures__/license-instance");
    const { clearLicense } = await import("@/lib/license/gate");
    await licenseInstance();
    try {
      const fetchImpl = vi.fn(async () => Response.json(commentThreads.response)) as typeof fetch;
      await poll.pollYouTubeChannel(CH, { fetchImpl });
      await poll.pollYouTubeChannel(CH, { fetchImpl });
      const emitted = await db.select().from(s.events).where(and(eq(s.events.workspace_id, WS), eq(s.events.type, "comment.received")));
      const [logged] = await db.select().from(s.commentLogs).where(eq(s.commentLogs.channel_id, CH));
      expect(emitted).toHaveLength(1);
      expect(emitted[0].payload).toMatchObject({ workspaceId: WS, channelId: CH, platform: "youtube", commentId: logged.id, conversationId: logged.conversation_id, direction: "inbound" });
    } finally {
      await clearLicense();
    }
  });

  it("ingests new comments into per-video comment threads + logs + persists the cursor", async () => {
    if (!TEST_DB) return;
    mockFetch();
    const newest = daysAgo(4);
    setThreads([ytThread("c2", newest), ytThread("c1", daysAgo(5))], 'W/"page2"');
    const r = await poll.pollYouTubeChannel(CH);
    expect(r.ingested).toBe(2);
    expect(r.quotaSpent).toBe(2); // commentThreads.list + videos.list

    const logs = await db.query.commentLogs.findMany({ where: eq(s.commentLogs.channel_id, CH) });
    expect(logs).toHaveLength(2);
    expect(logs.every((l) => l.conversation_id !== null && l.post_id === "VIDx")).toBe(true);

    const convs = await db.query.conversations.findMany({ where: eq(s.conversations.workspace_id, WS) });
    expect(convs.every((c) => c.thread_type === "comment" && c.thread_ref === "VIDx")).toBe(true);

    const ch = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { last_comment_cursor: true } });
    const cursor = JSON.parse(ch!.last_comment_cursor!);
    expect(cursor.etag).toBe('W/"page2"');
    expect(cursor.sincePublishedAt).toBe(newest);
  });

  it("dedups on re-poll (unique platform_comment_id) — no duplicate logs", async () => {
    if (!TEST_DB) return;
    mockFetch();
    setThreads([ytThread("c1", daysAgo(5))]);
    await poll.pollYouTubeChannel(CH);
    // same comment returned again (e.g. cursor over-fetch)
    setThreads([ytThread("c1", daysAgo(5))]);
    const r2 = await poll.pollYouTubeChannel(CH);
    expect(r2.ingested).toBe(0);
    const logs = await db.query.commentLogs.findMany({ where: eq(s.commentLogs.channel_id, CH) });
    expect(logs).toHaveLength(1);
  });

  it("returns notModified and counts 1 quota unit on a 304", async () => {
    if (!TEST_DB) return;
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 304 })) as typeof fetch;
    const r = await poll.pollYouTubeChannel(CH);
    expect(r.notModified).toBe(true);
    expect(r.ingested).toBe(0);
    expect(r.quotaSpent).toBe(1);
  });

  it("skips the channel's own comments (self-loop guard)", async () => {
    if (!TEST_DB) return;
    mockFetch();
    setThreads([ytThread("own", daysAgo(1), YT_CHANNEL_ID), ytThread("viewer", daysAgo(2))]);
    const r = await poll.pollYouTubeChannel(CH);
    expect(r.ingested).toBe(1); // only the viewer's comment
    const logs = await db.query.commentLogs.findMany({ where: eq(s.commentLogs.channel_id, CH) });
    expect(logs.map((l) => l.platform_comment_id)).toEqual(["viewer"]);
  });
});

describe("video title of a comment (real Postgres)", () => {
  const titles = async () => (await db.select({ t: s.commentLogs.post_title }).from(s.commentLogs).where(eq(s.commentLogs.channel_id, CH))).map((r) => r.t);
  const api = (videos: () => Response) => vi.fn(async (input: RequestInfo | URL) => (String(input).includes("/videos?") ? videos() : nextResponse())) as unknown as typeof fetch;
  const videoCalls = (f: typeof fetch) => (f as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => new URL(String(c[0]))).filter((u) => u.pathname.endsWith("/videos"));
  const on = (id: string, videoId: string, published: string) => {
    const t = ytThread(id, published);
    t.snippet.videoId = videoId;
    return t;
  };

  it("asks once for two comments under one video, and not again once the title is stored", async () => {
    if (!TEST_DB) return;
    const fetchImpl = api(() => videoList({ VIDx: "Video x" }));
    setThreads([ytThread("t2", daysAgo(4)), ytThread("t1", daysAgo(5))]);
    expect((await poll.pollYouTubeChannel(CH, { fetchImpl })).quotaSpent).toBe(2);
    expect(await titles()).toEqual(["Video x", "Video x"]);
    setThreads([ytThread("t3", daysAgo(3))]);
    expect((await poll.pollYouTubeChannel(CH, { fetchImpl })).quotaSpent).toBe(1);
    expect(await titles()).toEqual(["Video x", "Video x", "Video x"]);
    expect(videoCalls(fetchImpl).map((u) => [u.searchParams.get("part"), u.searchParams.get("id")])).toEqual([["snippet", "VIDx"]]);
  });

  it("asks for at most 50 videos per request", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ status: "paused" }).where(eq(s.channels.id, CH));
    const fetchImpl = api(() => videoList({}));
    setThreads(Array.from({ length: 51 }, (_, i) => on(`m${i}`, `VID${i}`, daysAgo(2))));
    expect((await poll.pollYouTubeChannel(CH, { fetchImpl })).quotaSpent).toBe(3);
    expect(videoCalls(fetchImpl).map((u) => u.searchParams.get("id")!.split(",").length)).toEqual([50, 1]);
  });

  it("accepts the comment without a title when videos.list fails, and logs it", async () => {
    if (!TEST_DB) return;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    setThreads([ytThread("f1", daysAgo(4))]);
    const r = await poll.pollYouTubeChannel(CH, { fetchImpl: api(() => new Response("quotaExceeded", { status: 403 })) });
    expect(r).toMatchObject({ ingested: 1, quotaSpent: 2 });
    expect(await titles()).toEqual([null]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("videos.list 403"));
  });
});

describe("freshYouTubeAccessToken", () => {
  it.each([false, true])("checks a comment 401 against the refreshed token (reconnected=%s)", async (reconnected) => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ username: "known", token_encrypted: encryptTokens({ access_token: "old", refresh_token: "rt", expires_at: 1 }) }).where(eq(s.channels.id, CH));
    globalThis.fetch = vi.fn(async () => Response.json({ access_token: "fresh", expires_in: 3600 })) as typeof fetch;
    const fetchImpl = vi.fn(async () => {
      if (reconnected) await db.update(s.channels).set({ token_encrypted: encryptTokens({ access_token: "replacement" }) }).where(eq(s.channels.id, CH));
      return new Response(null, { status: 401 });
    });
    await poll.pollYouTubeChannel(CH, { fetchImpl: fetchImpl as typeof fetch });
    expect(fetchImpl).toHaveBeenCalled();
    expect((await db.query.channels.findFirst({ where: eq(s.channels.id, CH) }))?.status).toBe(reconnected ? "active" : "needs_reauth");
  });

  it("refreshes + persists when the stored token is near expiry", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels)
      .set({ token_encrypted: encryptTokens({ access_token: "stale", refresh_token: "rt", expires_at: Math.floor(Date.now() / 1000) - 10 }) })
      .where(eq(s.channels.id, CH));
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "fresh", expires_in: 3600 });
      return new Response("nf", { status: 404 });
    }) as typeof fetch;
    const ch = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { id: true, workspace_id: true, token_encrypted: true } });
    const token = await poll.freshYouTubeAccessToken(ch!);
    expect(token).toBe("fresh");
  });
});

it.each(["link", "preview", "source"])("keeps YouTube comment %s", async (check) => {
  await db.insert(s.autoReplyRules).values({ workspace_id: WS, channel_id: CH, name: "Review comments", trigger_type: "comment_keyword", trigger_config: { keywords: [{ value: "hello", match_type: "contains" }] }, response_type: "text", response_config: { text: "Thanks", reply_mode: "public" }, requires_approval: true, cooldown_seconds: 0 });
  mockFetch();
  setThreads([ytThread("source-first", daysAgo(5), "UCviewer")]);
  await poll.pollYouTubeChannel(CH);
  setThreads([ytThread("source-latest", daysAgo(4), "UCviewer")]);
  await poll.pollYouTubeChannel(CH);
  const logs = await db.select().from(s.commentLogs).where(eq(s.commentLogs.channel_id, CH));
  if (check === "link") expect(logs.map(l => l.post_url)).toEqual(["https://www.youtube.com/watch?v=VIDx", "https://www.youtube.com/watch?v=VIDx"]);
  const conv = await db.query.conversations.findFirst({ where: eq(s.conversations.channel_id, CH) });
  if (check === "preview") expect(conv?.last_message_preview).toBe("hello source-latest");
  const drafts = await db.select().from(s.pendingApprovals).where(eq(s.pendingApprovals.channel_id, CH));
  expect(drafts).toHaveLength(2);
  if (check === "source") expect(drafts.map(d => d.inbound_comment_id).sort()).toEqual(logs.map(l => l.id).sort());
});

describe("YouTube @handle backfill (real Postgres)", () => {
  beforeEach(async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ username: null }).where(eq(s.channels.id, CH));
  });
  const username = async () => (await db.select({ u: s.channels.username }).from(s.channels).where(eq(s.channels.id, CH)))[0]!.u;
  const mine = (body: unknown, status = 200) => vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/channels?")) return new Response(JSON.stringify(body), { status });
    return Response.json({ etag: 'W/"e"', items: [] });
  }) as unknown as typeof fetch;
  const channelCalls = (f: typeof fetch) => (f as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).includes("/channels?")).length;

  it("fills a null username once from channels.list, then makes no more calls", async () => {
    if (!TEST_DB) return;
    const fetchImpl = mine({ items: [{ id: YT_CHANNEL_ID, snippet: { title: "My Channel", customUrl: "@flowgrammer-ai" } }] });
    await poll.pollYouTubeChannel(CH, { fetchImpl });
    expect(await username()).toBe("@flowgrammer-ai");
    expect(channelCalls(fetchImpl)).toBe(1);
    await poll.pollYouTubeChannel(CH, { fetchImpl });
    expect(channelCalls(fetchImpl)).toBe(1);
  });

  it("never breaks the poll when channels.list fails", async () => {
    if (!TEST_DB) return;
    const fetchImpl = mine({ error: "boom" }, 500);
    await expect(poll.pollYouTubeChannel(CH, { fetchImpl })).resolves.toMatchObject({ notModified: false });
    expect(await username()).toBeNull();
  });

  const meta = async () => (await db.select({ m: s.channels.metadata }).from(s.channels).where(eq(s.channels.id, CH)))[0]!.m as Record<string, unknown>;

  it("does not write the handle to a channel soft-deleted while channels.list is in flight", async () => {
    if (!TEST_DB) return;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/channels?")) {
        await db.update(s.channels).set({ deleted_at: new Date(), status: "disabled" }).where(eq(s.channels.id, CH));
        return new Response(JSON.stringify({ items: [{ id: YT_CHANNEL_ID, snippet: { title: "x", customUrl: "@gone" } }] }), { status: 200 });
      }
      return Response.json({ etag: 'W/"e"', items: [] });
    }) as unknown as typeof fetch;
    await poll.pollYouTubeChannel(CH, { fetchImpl });
    expect(await username()).toBeNull();
  });

  it("an answer without a handle is remembered: no call on the next poll, and the call counts in quotaSpent", async () => {
    if (!TEST_DB) return;
    const fetchImpl = mine({ items: [{ id: YT_CHANNEL_ID, snippet: { title: "My Channel" } }] });
    const first = await poll.pollYouTubeChannel(CH, { fetchImpl });
    expect(channelCalls(fetchImpl)).toBe(1);
    expect(typeof (await meta()).handle_checked_at).toBe("string");
    expect(first.quotaSpent).toBe((await poll.pollYouTubeChannel(CH, { fetchImpl })).quotaSpent + 1);
    await poll.pollYouTubeChannel(CH, { fetchImpl });
    expect(channelCalls(fetchImpl)).toBe(1);
    await db.update(s.channels).set({ metadata: { handle_checked_at: new Date(Date.now() - 8 * 86400_000).toISOString() } }).where(eq(s.channels.id, CH));
    await poll.pollYouTubeChannel(CH, { fetchImpl });
    expect(channelCalls(fetchImpl)).toBe(2);
  });

  it("an error is not remembered: the next poll asks again", async () => {
    if (!TEST_DB) return;
    const fetchImpl = mine({ error: "boom" }, 500);
    await poll.pollYouTubeChannel(CH, { fetchImpl });
    await poll.pollYouTubeChannel(CH, { fetchImpl });
    expect(channelCalls(fetchImpl)).toBe(2);
    expect((await meta()).handle_checked_at).toBeUndefined();
  });
});

describe("channelsDueForPoll", () => {
  const NOW = Date.parse("2026-06-10T00:00:00Z");
  const SLOT = 15 * 60_000;
  const daysAgo = (d: number) => JSON.stringify({ etag: null, sincePublishedAt: new Date(NOW - d * 86400_000).toISOString() });
  const rows = (active: number, quiet: number): { id: string; last_comment_cursor: string | null }[] =>
    Array.from({ length: active + quiet }, (_, i) => ({ id: `channel-${i}`, last_comment_cursor: daysAgo(i < active ? 1 : 30) }));
  /** Polls per channel id over `runs` consecutive 15-minute runs. */
  const tally = (list: ReturnType<typeof rows>, runs: number) => {
    const seen = new Map<string, number>(list.map((r) => [r.id, 0]));
    for (let run = 0; run < runs; run++) {
      for (const r of poll.channelsDueForPoll(list, NOW + run * SLOT)) seen.set(r.id, seen.get(r.id)! + 1);
    }
    return [...seen.values()];
  };

  it.each([10, 62])("polls all %i quiet channels on every run", (n) => {
    if (!TEST_DB) return;
    expect(tally(rows(0, n), 4)).toEqual(Array(n).fill(4));
  });

  it("100 channels, 10 active: quiet ones every 2nd run, within the daily budget", () => {
    if (!TEST_DB) return;
    const list = rows(10, 90);
    expect(tally(list, 2)).toEqual([...Array(10).fill(2), ...Array(90).fill(1)]);
    expect(tally(list, 96).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(6000);
  });

  it.each([[400, 40], [200, 60]])("%i channels, %i active: quiet ones once in 16 runs", (total, active) => {
    if (!TEST_DB) return;
    expect(tally(rows(active, total - active), 16)).toEqual([...Array(active).fill(16), ...Array(total - active).fill(1)]);
  });

  it("treats a comment from 6 days ago or a missing cursor as active, 8 days ago as quiet", () => {
    if (!TEST_DB) return;
    const probes = [{ id: "six", last_comment_cursor: daysAgo(6) }, { id: "eight", last_comment_cursor: daysAgo(8) }, { id: "new", last_comment_cursor: null }];
    const seen = tally([...probes, ...rows(0, 800)], 16);
    expect(seen.slice(0, 3)).toEqual([16, 1, 16]);
  });
});

describe("sweepYouTubeChannels (real Postgres)", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("splits many quiet channels across consecutive runs", async () => {
    if (!TEST_DB) return;
    const quiet = JSON.stringify({ etag: 'W/"q"', sincePublishedAt: "2020-01-01T00:00:00Z" });
    await db.delete(s.channels).where(eq(s.channels.id, CH));
    await db.insert(s.channels).values(Array.from({ length: 100 }, (_, i) => ({
      id: `11110000-0000-0000-0001-${String(i).padStart(12, "0")}`, workspace_id: WS, platform: "youtube" as const,
      platform_id: `UCquiet${i}`, display_name: `Quiet ${i}`, username: `@q${i}`, webhook_secret: "s", status: "active" as const,
      token_encrypted: encryptTokens({ access_token: "at", refresh_token: "rt", expires_at: Math.floor(Date.now() / 1000) + 3600 }),
      last_comment_cursor: quiet,
    })));
    const polled: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      polled.push(new URL(String(input)).searchParams.get("allThreadsRelatedToChannelId")!);
      return new Response(null, { status: 304 });
    }) as typeof fetch;
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const first = await poll.sweepYouTubeChannels();
    expect(first.quotaSpent).toBeLessThan(100);
    vi.setSystemTime(start + 15 * 60_000);
    const second = await poll.sweepYouTubeChannels();
    expect(first.quotaSpent + second.quotaSpent).toBe(100);
    expect(new Set(polled).size).toBe(100);
  });
});

describe("old comments are not acted on", () => {
  const rule = () => db.insert(s.autoReplyRules).values({ workspace_id: WS, channel_id: CH, name: "Reply", trigger_type: "comment_keyword", trigger_config: { keywords: [{ value: "hello", match_type: "contains" }] }, response_type: "text", response_config: { text: "Thanks", reply_mode: "public" }, cooldown_seconds: 0 });
  const replies = async () => (await db.execute(sql`select j.id from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = ${"outgoing-comment"}`)).rowCount;
  const logs = () => db.$count(s.commentLogs, eq(s.commentLogs.channel_id, CH));

  it("skips a comment published more than 30 days ago on a first poll after reconnecting", async () => {
    if (!TEST_DB) return;
    await rule();
    mockFetch();
    setThreads([ytThread("young", daysAgo(29)), ytThread("ancient", daysAgo(40))]);
    expect((await poll.pollYouTubeChannel(CH)).ingested).toBe(1);
    expect(await logs()).toBe(1);
    expect(await replies()).toBe(1);
  });

  /** Poll one matching comment and send the queued reply, as the worker would. */
  async function answer(published: string) {
    await rule();
    const sends = vi.fn();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/commentThreads")) return nextResponse();
      if (String(input).includes("/videos?")) return videoList({});
      sends();
      return Response.json({ id: "our-reply" });
    }) as typeof fetch;
    setThreads([ytThread("answered", published)]);
    await poll.pollYouTubeChannel(CH);
    const { rows } = await db.execute(sql`select j.payload from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = ${"outgoing-comment"}`);
    const { processOutgoingComment } = await import("@/lib/workers/outgoing-comment-worker");
    await processOutgoingComment(rows[0].payload as never, { job: { id: "1", attempts: 1, max_attempts: 5 }, logger: { info: () => {}, warn: () => {}, error: () => {} } } as never);
    await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
    expect(sends).toHaveBeenCalledTimes(1);
    expect(await deliveries()).toBe(1);
    return sends;
  }
  const deliveries = () => db.$count(s.outboundDeliveries, eq(s.outboundDeliveries.channel_id, CH));
  const sweep = async () => (await import("@/lib/workers/cron")).cronTaskList["prune-old-messages"]();
  const again = async (published: string) => {
    expect(await logs()).toBe(0);
    expect(await deliveries()).toBe(0);
    setThreads([ytThread("answered", published)], 'W/"e2"');
    await poll.pollYouTubeChannel(CH);
    expect(await replies()).toBe(0);
  };

  it("does not answer a comment again after its 31-day-old send record was removed", async () => {
    if (!TEST_DB) return;
    const sends = await answer(daysAgo(29));
    const old = new Date(Date.now() - 31 * 86_400_000);
    await db.update(s.commentLogs).set({ created_at: old }).where(eq(s.commentLogs.channel_id, CH));
    await db.update(s.outboundDeliveries).set({ created_at: old }).where(eq(s.outboundDeliveries.channel_id, CH));
    await sweep();
    // Even with an empty cursor, the comment is now too old to be handled.
    await db.update(s.channels).set({ last_comment_cursor: null }).where(eq(s.channels.id, CH));
    await again(daysAgo(31));
    expect(sends).toHaveBeenCalledTimes(1);
  });

  it("does not answer a comment again after the channel was removed, erased and reconnected", async () => {
    if (!TEST_DB) return;
    const published = daysAgo(10);
    const sends = await answer(published);
    await db.update(s.channels).set({ deleted_at: new Date(Date.now() - 7 * 86_400_000), status: "disabled" }).where(eq(s.channels.id, CH));
    await sweep();
    await db.update(s.channels).set({ deleted_at: null, status: "active" }).where(eq(s.channels.id, CH));
    await again(published);
    expect(sends).toHaveBeenCalledTimes(1);
  });
});

it.each(["invalid_grant", "invalid_client"])("checks the Google refresh error before reading comments: %s", async (error) => {
  await db.update(s.channels).set({
    token_encrypted: encryptTokens({ access_token: "old", refresh_token: "rt", expires_at: 1 }),
  }).where(eq(s.channels.id, CH));
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error }, { status: 400 }));
  const result = poll.pollYouTubeChannel(CH);
  if (error === "invalid_grant") await expect(result).resolves.toMatchObject({ ingested: 0 });
  else await expect(result).rejects.toThrow();
  expect((await db.query.channels.findFirst({ where: eq(s.channels.id, CH) }))?.status)
    .toBe(error === "invalid_grant" ? "needs_reauth" : "active");
});

it("ingests comments when only the direct YouTube app accepts the token", async () => {
  if (!TEST_DB) return;
  vi.stubEnv("YOUTUBE_CLIENT_ID", "direct").stubEnv("YOUTUBE_CLIENT_SECRET", "secret");
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ access_token: "fresh", expires_in: 3600 }));
  vi.stubGlobal("fetch", request);
  try {
    await db.update(s.channels).set({ token_encrypted: encryptTokens({ access_token: "old", refresh_token: "rt", expires_at: 1 }) }).where(eq(s.channels.id, CH));
    const fetchImpl = vi.fn(async () => Response.json(commentThreads.response)) as typeof fetch;
    expect((await poll.pollYouTubeChannel(CH, { fetchImpl })).ingested).toBe(1);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("reads comments with the token connected during refresh (denied=%s)", async (denied) => {
  if (!TEST_DB) return;
  const replacement = encryptTokens({ access_token: "replacement" });
  await db.update(s.channels).set({ username: "known", token_encrypted: encryptTokens({ access_token: "old", refresh_token: "rt", expires_at: 1 }) }).where(eq(s.channels.id, CH));
  globalThis.fetch = vi.fn(async () => {
    await db.update(s.channels).set({ token_encrypted: replacement }).where(eq(s.channels.id, CH));
    return denied ? Response.json({ error: "invalid_grant" }, { status: 400 }) : Response.json({ access_token: "late", expires_in: 3600 });
  }) as typeof fetch;
  const request = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ items: [] }));
  await poll.pollYouTubeChannel(CH, { fetchImpl: request as typeof fetch });
  expect(new Headers(request.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer replacement");
  expect(await db.query.channels.findFirst({ where: eq(s.channels.id, CH) })).toMatchObject({ status: "active", token_encrypted: replacement });
});
