import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import { eq, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let sweep: typeof import("./handle-sweep");
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let closeQueue: typeof import("@/lib/queue/client").closeQueue;

const WS = "bbbbbbbb-0000-0000-0000-0000000000c1";
const realFetch = globalThis.fetch;

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  sweep = await import("./handle-sweep");
  ({ encryptTokens } = await import("@/lib/crypto"));
  ({ closeQueue } = await import("@/lib/queue/client"));
});

const fetchCalls: string[] = [];
let creatorResponse: () => Response = () => new Response("Not Found", { status: 404 });
let graphResponse: () => Response = () => new Response("Not Found", { status: 404 });

beforeEach(async () => {
  if (!TEST_DB) return;
  fetchCalls.length = 0;
  creatorResponse = () => new Response("Not Found", { status: 404 });
  graphResponse = () => new Response("Not Found", { status: 404 });
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    fetchCalls.push(url);
    if (url.includes("/post/publish/creator_info/query/")) return creatorResponse();
    if (url.includes("graph.facebook.com")) return graphResponse();
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "HB", slug: `hb-${WS}` });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  if (closeQueue) await closeQueue();
});

const creatorInfo = {
  creator_nickname: "Creator",
  creator_avatar_url: "https://example.com/avatar",
  privacy_level_options: ["SELF_ONLY"],
  comment_disabled: false,
  duet_disabled: false,
  stitch_disabled: false,
  max_video_post_duration_sec: 300,
};

function creatorOk(username?: string) {
  return () => Response.json({
    data: { ...creatorInfo, ...(username ? { creator_username: username } : {}) },
    error: { code: "ok" },
  });
}

async function channel(opts: {
  platform: "facebook" | "instagram" | "youtube" | "telegram" | "tiktok";
  platformId: string;
  token: string;
  status?: "active" | "needs_reauth";
  username?: string | null;
  metadata?: Record<string, unknown>;
  deletedAt?: Date | null;
}) {
  const [row] = await db
    .insert(s.channels)
    .values({
      workspace_id: WS,
      platform: opts.platform,
      platform_id: opts.platformId,
      display_name: `ch-${opts.platformId}`,
      username: opts.username ?? null,
      token_encrypted: encryptTokens({ access_token: opts.token }),
      webhook_secret: "sec",
      status: opts.status ?? "active",
      metadata: opts.metadata ?? {},
      deleted_at: opts.deletedAt ?? null,
    })
    .returning({ id: s.channels.id });
  return row.id;
}

async function rowOf(id: string) {
  return db.query.channels.findFirst({ where: eq(s.channels.id, id) });
}

describe("backfillChannelHandles (real Postgres)", () => {
  it("fills a Facebook page username and makes no calls on the second run", async () => {
    if (!TEST_DB) return;
    const id = await channel({ platform: "facebook", platformId: "FB1", token: "FBTOK" });
    graphResponse = () => Response.json({ username: "flowgrammer.ai", id: "FB1" });
    const first = await sweep.backfillChannelHandles();
    expect(first).toEqual({ checked: 1, filled: 1 });
    expect((await rowOf(id))?.username).toBe("flowgrammer.ai");
    expect(fetchCalls).toHaveLength(1);
    fetchCalls.length = 0;
    const second = await sweep.backfillChannelHandles();
    expect(second).toEqual({ checked: 0, filled: 0 });
    expect(fetchCalls).toHaveLength(0);
  });

  it("fills a TikTok creator username", async () => {
    if (!TEST_DB) return;
    const id = await channel({ platform: "tiktok", platformId: "TT1", token: "TTTOK" });
    creatorResponse = creatorOk("flowgrammer");
    const r = await sweep.backfillChannelHandles();
    expect(r).toEqual({ checked: 1, filled: 1 });
    expect((await rowOf(id))?.username).toBe("flowgrammer");
  });

  it("remembers a Facebook page without username and makes no calls on the second run", async () => {
    if (!TEST_DB) return;
    const id = await channel({ platform: "facebook", platformId: "FB2", token: "FBTOK" });
    graphResponse = () => Response.json({ id: "FB2" });
    const r = await sweep.backfillChannelHandles();
    expect(r).toEqual({ checked: 1, filled: 0 });
    const row = await rowOf(id);
    expect(row?.username).toBeNull();
    expect(typeof (row?.metadata as { handle_checked_at?: unknown })?.handle_checked_at).toBe("string");
    fetchCalls.length = 0;
    await sweep.backfillChannelHandles();
    expect(fetchCalls).toHaveLength(0);
  });

  it("treats a Graph HTTP 500 as an error: no handle_checked_at, no throw, retried next run", async () => {
    if (!TEST_DB) return;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await channel({ platform: "facebook", platformId: "FB3", token: "FBTOK" });
    graphResponse = () => new Response("boom", { status: 500 });
    await expect(sweep.backfillChannelHandles()).resolves.toEqual({ checked: 1, filled: 0 });
    const row = await rowOf(id);
    expect(row?.username).toBeNull();
    expect((row?.metadata as { handle_checked_at?: unknown })?.handle_checked_at).toBeUndefined();
    expect(fetchCalls).toHaveLength(1);
    await sweep.backfillChannelHandles();
    expect(fetchCalls).toHaveLength(2);
  });

  it("skips channels with an existing username, soft-deleted, needs_reauth and other platforms", async () => {
    if (!TEST_DB) return;
    const existing = await channel({ platform: "facebook", platformId: "FB4", token: "FBTOK", username: "kept" });
    const deleted = await channel({ platform: "facebook", platformId: "FB5", token: "FBTOK", deletedAt: new Date() });
    const reauth = await channel({ platform: "facebook", platformId: "FB6", token: "FBTOK", status: "needs_reauth" });
    const youtube = await channel({ platform: "youtube", platformId: "YT1", token: "YTTOK" });
    const instagram = await channel({ platform: "instagram", platformId: "IG1", token: "IGTOK" });
    const telegram = await channel({ platform: "telegram", platformId: "TG1", token: "TGTOK" });
    const r = await sweep.backfillChannelHandles();
    expect(r).toEqual({ checked: 0, filled: 0 });
    expect(fetchCalls).toHaveLength(0);
    expect((await rowOf(existing))?.username).toBe("kept");
    for (const id of [deleted, reauth, youtube, instagram, telegram]) {
      expect((await rowOf(id))?.username).toBeNull();
    }
  });

  it("preserves other metadata keys when writing handle_checked_at", async () => {
    if (!TEST_DB) return;
    const id = await channel({ platform: "facebook", platformId: "FB7", token: "FBTOK", metadata: { retained: "yes" } });
    graphResponse = () => Response.json({ id: "FB7" });
    await sweep.backfillChannelHandles();
    expect((await rowOf(id))?.metadata).toMatchObject({ retained: "yes", handle_checked_at: expect.any(String) });
  });
});
