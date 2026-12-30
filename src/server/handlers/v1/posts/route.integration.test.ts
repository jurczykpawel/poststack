import { describeIdempotencyKeyReuse } from "@/lib/api/__fixtures__/idempotency-key-cases";
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { createHash } from "crypto";
import { eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import missingPost from "../../../../../tests/fixtures/provider-docs/x-get-deleted-tweet.json";

const { licensed } = vi.hoisted(() => ({ licensed: { value: false } }));
vi.mock("@/lib/license/gate", async (original) => ({
  ...await original<typeof import("@/lib/license/gate")>(),
  hasFeature: vi.fn(async (feature: string) => feature === "api_access" || licensed.value),
}));

const TEST_DB = process.env.TEST_DATABASE_URL;
const KEY = "sk_live_posts_key_abcd000000000001";
const OTHER_KEY = "sk_live_posts_other_abcd0000000002";
const READ_KEY = "sk_live_posts_read_abcd00000000003";
const WRITE_KEY = "sk_live_posts_write_abcd0000000004";
const UNRELATED_KEY = "sk_live_posts_unrelated_abcd000005";

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let app: Hono;

const WS = "c0ffee08-0000-4000-8000-000000000d01";
const OTHER_WS = "c0ffee08-0000-4000-8000-000000000d02";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  const { buildApp } = await import("@/server/app");
  app = buildApp();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  licensed.value = false;
  for (const ws of [WS, OTHER_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, ws));
  await db.insert(s.workspaces).values([
    { id: WS, name: "W", slug: `w-${WS}` },
    { id: OTHER_WS, name: "O", slug: `o-${OTHER_WS}` },
  ]);
  const hash = (k: string) => createHash("sha256").update(k).digest("hex");
  await db.insert(s.apiKeys).values([
    { workspace_id: WS, name: "k", key_hash: hash(KEY), key_prefix: "sk_live_ps" },
    { workspace_id: WS, name: "reader", key_hash: hash(READ_KEY), key_prefix: "sk_live_pr", scopes: ["posts:read"] },
    { workspace_id: WS, name: "writer", key_hash: hash(WRITE_KEY), key_prefix: "sk_live_pw", scopes: ["posts:write"] },
    { workspace_id: WS, name: "unrelated", key_hash: hash(UNRELATED_KEY), key_prefix: "sk_live_pu", scopes: ["stats:read"] },
    { workspace_id: OTHER_WS, name: "o", key_hash: hash(OTHER_KEY), key_prefix: "sk_live_po" },
  ]);
});

afterAll(async () => {
  if (!TEST_DB) return;
  for (const ws of [WS, OTHER_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, ws));
  await db.$client.end();
});

function call(method: string, path: string, body?: unknown, key: string | null = KEY) {
  return app.request(`/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createOne(over: Record<string, unknown> = {}, key = KEY) {
  const res = await call("POST", "/posts", { platform: "instagram", description: "hi", ...over }, key);
  return { res, json: await res.json() };
}

it("stores a Story mode override and clears it back to channel inheritance", async () => {
  const { res, json } = await createOne({ autoStoryMode: "media" });
  expect(res.status).toBe(201);
  expect(json.data.autoStoryMode).toBe("media");
  const fetched = await call("GET", `/posts/${json.data.id}`);
  expect((await fetched.json()).data.autoStoryMode).toBe("media");
  const cleared = await call("PATCH", `/posts/${json.data.id}`, { autoStoryMode: null });
  expect((await cleared.json()).data.autoStoryMode).toBeNull();
  expect((await call("PATCH", `/posts/${json.data.id}`, { autoStoryMode: "other" })).status).toBe(422);
});

async function deliveryFixture(workspaceId = WS, key = KEY, text: string | null = "Comment", id?: string) {
  const { json } = await createOne({ firstComment: text }, key);
  const [channel] = await db.insert(s.channels).values({
    workspace_id: workspaceId, platform: "instagram", platform_id: json.data.id,
    token_encrypted: "unused", webhook_secret: "unused",
  }).returning();
  const [delivery] = await db.insert(s.deliveries).values({
    id,
    workspace_id: workspaceId, channel_id: channel!.id, format: "reel",
    payload: { firstComment: text }, scheduled_at: new Date("2030-01-02T08:30:00.000Z"),
    updated_at: new Date("2030-01-02T09:00:00.000Z"),
  }).returning();
  await db.update(s.posts).set({ delivery_id: delivery!.id }).where(eq(s.posts.id, json.data.id));
  return { postId: json.data.id as string, delivery: delivery!, channelId: channel!.id };
}

describe.skipIf(!TEST_DB)("/api/v1/posts", () => {
  it("reads and removes only a sent X post in its workspace", async () => {
    const f = await deliveryFixture();
    const id = missingPost.errors[0].resource_id;
    const { encryptTokens } = await import("@/lib/crypto");
    await db.update(s.channels).set({ platform: "twitter", token_encrypted: encryptTokens({ access_token: "fixture-x" }) }).where(eq(s.channels.id, f.channelId));
    await db.update(s.deliveries).set({ status: "sent", provider_handle: id }).where(eq(s.deliveries.id, f.delivery.id));
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ data: { id } }))
      .mockResolvedValueOnce(Response.json({ data: { deleted: true } })).mockResolvedValueOnce(Response.json(missingPost)).mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetcher);
    try {
      const path = `/posts/${f.postId}/platform`;
      expect((await call("GET", path, undefined, null)).status).toBe(401);
      expect((await call("DELETE", path, undefined, READ_KEY)).status).toBe(403);
      expect((await call("GET", path, undefined, WRITE_KEY)).status).toBe(403);
      expect((await call("DELETE", path, undefined, OTHER_KEY)).status).toBe(404);
      expect(fetcher).not.toHaveBeenCalled();
      expect((await (await call("GET", path)).json()).data).toMatchObject({ exists: true, platformPostId: id });
      expect((await (await call("DELETE", path)).json()).data).toEqual({ deleted: true });
      expect((await (await call("GET", path)).json()).data).toMatchObject({ exists: false, providerStatus: 404 });
      expect((await (await call("GET", path)).json()).data).toMatchObject({ exists: false, providerStatus: 404 });
      expect((await call("GET", `/posts/${f.postId}`)).status).toBe(200);
    } finally { vi.unstubAllGlobals(); }
  });

  it("reports provider failures with only class and status diagnostics", async () => {
    const f = await deliveryFixture();
    const { encryptTokens } = await import("@/lib/crypto");
    await db.update(s.channels).set({ platform: "twitter", token_encrypted: encryptTokens({ access_token: "fixture-x" }) }).where(eq(s.channels.id, f.channelId));
    await db.update(s.deliveries).set({ status: "sent", provider_handle: "123" }).where(eq(s.deliveries.id, f.delivery.id));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 429 })));
    try {
      const response = await call("GET", `/posts/${f.postId}/platform`);
      expect(response.status).toBe(502);
      expect((await response.json()).error.code).toBe("provider_error");
      expect(log).toHaveBeenCalledWith("[posts/platform] X operation failed", { errorClass: "RateLimitedError", providerStatus: 429 });
    } finally { vi.unstubAllGlobals(); log.mockRestore(); }
  });

  it("rejects platform operations on pending and non-X posts", async () => {
    const f = await deliveryFixture();
    expect((await call("DELETE", `/posts/${f.postId}/platform`)).status).toBe(409);
    await db.update(s.deliveries).set({ status: "sent", provider_handle: "123" }).where(eq(s.deliveries.id, f.delivery.id));
    expect((await call("DELETE", `/posts/${f.postId}/platform`)).status).toBe(409);
  });

  it.each(["scheduled", "held"] as const)("PATCH updates the %s publish payload consumed by the worker", async (status) => {
    const { postId, delivery } = await deliveryFixture();
    const [asset] = await db.insert(s.media).values({ workspace_id: WS, checksum: "original", storage_key: "old", url: "https://example.com/old.mp4", kind: "video" }).returning();
    const [replacement] = await db.insert(s.media).values({ workspace_id: WS, checksum: "replacement", storage_key: "new", url: "https://example.com/new.mp4", kind: "video" }).returning();
    await db.update(s.posts).set({ status: "scheduled", video_url: asset!.url, cover_url: "https://example.com/old.jpg", hashtags: "#sale" }).where(eq(s.posts.id, postId));
    await db.update(s.deliveries).set({ status, payload: { format: "reel", media: [{ mediaId: asset!.id }], caption: "old", options: { keepOption: true, coverUrl: "https://example.com/old.jpg" } } }).where(eq(s.deliveries.id, delivery.id));
    expect((await call("PATCH", `/posts/${postId}`, { description: "Price 99", firstComment: "Details" })).status).toBe(200);
    expect((await call("PATCH", `/posts/${postId}`, { description: "x".repeat(3000), scheduledDate: "2031-01-01T00:00:00.000Z" })).status).toBe(422);
    expect((await db.query.posts.findFirst({ where: eq(s.posts.id, postId) }))!.description).toBe("Price 99");
    expect((await db.query.deliveries.findFirst({ where: eq(s.deliveries.id, delivery.id) }))!.scheduled_at).toEqual(delivery.scheduled_at);
    let changed = await db.query.deliveries.findFirst({ where: eq(s.deliveries.id, delivery.id) });
    expect(changed!.payload).toMatchObject({ caption: "Price 99\n\n#sale", firstComment: "Details", media: [{ mediaId: asset!.id }], options: { keepOption: true } });
    expect((await call("PATCH", `/posts/${postId}`, { videoUrl: replacement!.url, firstComment: null, coverUrl: null })).status).toBe(200);
    changed = await db.query.deliveries.findFirst({ where: eq(s.deliveries.id, delivery.id) });
    expect(changed!.payload).toMatchObject({ caption: "Price 99\n\n#sale", media: [{ mediaId: replacement!.id }] });
    expect(changed!.payload).not.toHaveProperty("firstComment");
    expect(changed!.payload).not.toHaveProperty("options.coverUrl");
    await db.update(s.deliveries).set({ status: "sending" }).where(eq(s.deliveries.id, delivery.id));
    const late = await call("PATCH", `/posts/${postId}`, { description: "late" });
    expect(late.status).toBe(409);
    expect((await late.json()).error.message).toContain("already publishing");
    expect((await db.query.posts.findFirst({ where: eq(s.posts.id, postId) }))!.description).toBe("Price 99");
  });
  it("refuses a library file that is not a picture as the cover when saving", async () => {
    const url = "https://example.com/brief.pdf";
    await db.insert(s.media).values({ workspace_id: WS, checksum: `pdf${Math.random()}`, storage_key: "pdf", url, kind: "document" });
    const { postId } = await deliveryFixture();
    for (const res of [await call("POST", "/posts", { platform: "instagram", coverUrl: url }), await call("PATCH", `/posts/${postId}`, { coverUrl: url })]) {
      expect(res.status).toBe(422);
      expect((await res.json()).error.message).toContain("cover must be an image");
    }
    expect((await db.query.posts.findFirst({ where: eq(s.posts.id, postId) }))!.cover_url).toBeNull();
  });
  it("waits for a delivery claim and rejects the edit after it becomes sending", async () => {
    const { postId, delivery } = await deliveryFixture();
    let ready!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const claiming = db.transaction(async (tx) => {
      await tx.update(s.deliveries).set({ status: "sending" }).where(eq(s.deliveries.id, delivery.id));
      ready();
      await gate;
    });
    await entered;
    const editing = call("PATCH", `/posts/${postId}`, { description: "Changed after claim" });
    try {
      const { sql } = await import("drizzle-orm");
      await vi.waitFor(async () => {
        const locks = await db.execute(sql`select count(*)::int as n from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%deliveries%'`);
        expect(locks.rows[0].n).toBeGreaterThan(0);
      });
      release();
      await claiming;
      expect((await editing).status).toBe(409);
      expect((await db.query.posts.findFirst({ where: eq(s.posts.id, postId) }))!.description).toBe("hi");
    } finally { release(); await claiming; await editing; }
  });
  it.each(["cancel", "publish-now"])("%s requires a write scope and keeps TikTok confirmation", async (action) => {
    const { delivery } = await deliveryFixture();
    expect((await call("POST", `/deliveries/${delivery.id}/${action}`, undefined, null)).status).toBe(401);
    expect((await call("POST", `/deliveries/${delivery.id}/${action}`, undefined, READ_KEY)).status).toBe(403);
    await db.update(s.deliveries).set({ tiktok_confirmation: "required", status: "held" }).where(eq(s.deliveries.id, delivery.id));
    expect((await call("POST", `/deliveries/${delivery.id}/${action}`)).status).toBe(action === "cancel" ? 204 : 409);
  });
  it("cancel resets the editorial post and exposes delivery on nested content posts", async () => {
    const content = (await (await call("POST", "/content", { title: "Scheduled campaign" })).json()).data;
    const { postId, delivery, channelId } = await deliveryFixture();
    await db.update(s.posts).set({ content_id: content.id, status: "scheduled" }).where(eq(s.posts.id, postId));
    const before = (await (await call("GET", `/content/${content.id}`)).json()).data.posts[0];
    expect(before.delivery).toMatchObject({ id: delivery.id, status: "scheduled", scheduledFor: "2030-01-02T08:30:00.000Z" });
    expect((await call("POST", `/deliveries/${delivery.id}/cancel`, undefined, OTHER_KEY)).status).toBe(404);
    expect((await call("POST", `/deliveries/${delivery.id}/cancel`)).status).toBe(204);
    for (const row of [
      (await (await call("GET", `/posts/${postId}`)).json()).data,
      (await (await call("GET", `/content/${content.id}`)).json()).data.posts[0],
    ]) expect(row).toMatchObject({ status: "planned", deliveryId: null, delivery: null });
    expect((await call("POST", `/deliveries/${delivery.id}/cancel`)).status).toBe(409);
    const [asset] = await db.insert(s.media).values({ workspace_id: WS, checksum: "republish", storage_key: "republish", url: "https://example.com/reel.mp4", kind: "video" }).returning();
    await db.update(s.posts).set({ video_url: asset!.url }).where(eq(s.posts.id, postId));
    expect((await call("POST", `/posts/${postId}/publish`, { channelId, when: "2030-01-03T08:30:00.000Z" })).status).toBe(200);
  });
  it.each(["scheduled", "held"] as const)("publish-now reuses one job for %s and rejects deliveries that are sending", async (status) => {
    const { delivery } = await deliveryFixture();
    expect((await call("POST", `/deliveries/${delivery.id}/publish-now`, undefined, OTHER_KEY)).status).toBe(404);
    await db.update(s.deliveries).set({ status }).where(eq(s.deliveries.id, delivery.id));
    const results = await Promise.all([1, 2].map(() => call("POST", `/deliveries/${delivery.id}/publish-now`)));
    expect(results.map(r => r.status)).toEqual([200, 200]);
    const { sql } = await import("drizzle-orm");
    const jobs = await db.execute(sql`select * from graphile_worker.jobs where key = ${`publish:${delivery.id}`}`);
    expect(jobs.rows).toHaveLength(1);
    expect(new Date(jobs.rows[0].run_at as string).getTime()).toBeLessThanOrEqual(Date.now());
    await db.update(s.deliveries).set({ status: "sending" }).where(eq(s.deliveries.id, delivery.id));
    expect((await call("POST", `/deliveries/${delivery.id}/publish-now`)).status).toBe(409);
    const res = await call("PATCH", `/posts/${(await db.query.posts.findFirst({ where: eq(s.posts.delivery_id, delivery.id) }))!.id}`, { description: "too late" });
    expect(res.status).toBe(409);
  });
  it.each(["scheduled", "held"] as const)("publish-now refuses a %s delivery whose channel was removed and leaves it as it was", async (status) => {
    const { delivery, channelId } = await deliveryFixture();
    await db.update(s.deliveries).set({ status }).where(eq(s.deliveries.id, delivery.id));
    await db.update(s.channels).set({ deleted_at: new Date(), status: "disabled" }).where(eq(s.channels.id, channelId));
    const { addJobTx } = await import("@/lib/queue/client");
    await addJobTx(db, "publish", { postId: delivery.id }, { runAt: delivery.scheduled_at, jobKey: `publish:${delivery.id}` });
    const state = async () => ({
      delivery: await db.query.deliveries.findFirst({ where: eq(s.deliveries.id, delivery.id) }),
      post: await db.query.posts.findFirst({ where: eq(s.posts.delivery_id, delivery.id) }),
      job: (await db.execute(sql`select run_at from graphile_worker.jobs where key = ${`publish:${delivery.id}`}`)).rows,
    });
    const before = await state();
    expect((await call("POST", `/deliveries/${delivery.id}/publish-now`, undefined, OTHER_KEY)).status).toBe(404);
    const res = await call("POST", `/deliveries/${delivery.id}/publish-now`);
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toBe("The channel for this post was removed, so it cannot be published.");
    expect(await state()).toEqual(before);
  });
  it("persists TikTok choices through create, list, read and patch with workspace isolation", async () => {
    const options = { tiktokPublishMode: "direct", tiktokPrivacyLevel: "PUBLIC_TO_EVERYONE", tiktokDisableComment: false, tiktokDisableDuet: true, tiktokDisableStitch: false, tiktokBrandContentToggle: true, tiktokBrandOrganicToggle: false, tiktokCoverTimestampMs: 1234 };
    const { res, json } = await createOne({ platform: "tiktok", ...options });
    expect(res.status).toBe(201);
    expect(json.data).toMatchObject(options);
    expect((await (await call("GET", `/posts/${json.data.id}`)).json()).data).toMatchObject(options);
    expect((await (await call("GET", "/posts")).json()).data.items[0]).toMatchObject(options);
    expect((await call("PATCH", `/posts/${json.data.id}`, { tiktokPrivacyLevel: "SELF_ONLY" }, OTHER_KEY)).status).toBe(404);
    const cleared = await (await call("PATCH", `/posts/${json.data.id}`, { tiktokPrivacyLevel: null, tiktokBrandContentToggle: false })).json();
    expect(cleared.data).toMatchObject({ tiktokPrivacyLevel: null, tiktokPublishMode: "direct", tiktokBrandContentToggle: false });
  });
  it.each([{ tiktokPrivacyLevel: "invalid" }, { tiktokPublishMode: "auto" }, { tiktokDisableComment: "false" }, { tiktokCoverTimestampMs: -1 }])("rejects invalid TikTok options %j", async options => {
    expect((await createOne({ platform: "tiktok", ...options })).res.status).toBe(422);
  });

  it("requires content from the post workspace on create", async () => {
    const content = await (await call("POST", "/content", { title: "Shared material" })).json();
    const contentId = content.data.id;
    const rejected = await createOne({ contentId }, OTHER_KEY);
    expect(rejected.res.status).toBe(404);
    expect(await db.query.posts.findMany({ where: eq(s.posts.workspace_id, OTHER_WS) })).toHaveLength(0);
    const own = await createOne({ contentId });
    expect(own.res.status).toBe(201);
    const detail = await (await call("GET", `/content/${contentId}`)).json();
    expect(detail.data.posts.map((p: { id: string }) => p.id)).toEqual([own.json.data.id]);
  });

  it("keeps the post unchanged when its requested content is unavailable", async () => {
    const content = await (await call("POST", "/content", { title: "Material" })).json();
    const contentId = content.data.id;
    const other = await createOne({}, OTHER_KEY);
    const patch = await call("PATCH", `/posts/${other.json.data.id}`, { contentId, description: "changed" }, OTHER_KEY);
    expect(patch.status).toBe(404);
    const unchanged = await (await call("GET", `/posts/${other.json.data.id}`, undefined, OTHER_KEY)).json();
    expect(unchanged.data).toMatchObject({ contentId: null, description: "hi" });
    const own = await createOne();
    expect((await call("PATCH", `/posts/${own.json.data.id}`, { description: "updated" })).status).toBe(200);
    expect((await call("PATCH", `/posts/${own.json.data.id}`, { contentId })).status).toBe(200);
    const detail = await (await call("GET", `/content/${contentId}`)).json();
    expect(detail.data.posts.map((p: { id: string }) => p.id)).toEqual([own.json.data.id]);
  });

  it("returns 404 for an unavailable content reference", async () => {
    const { res } = await createOne({ contentId: "00000000-0000-4000-8000-000000000000" });
    expect(res.status).toBe(404);
  });

  it("scopes related posts when reading content", async () => {
    const content = await (await call("POST", "/content", { title: "Material" })).json();
    const own = await createOne({ contentId: content.data.id });
    await db.insert(s.posts).values({ workspace_id: OTHER_WS, content_id: content.data.id, platform: "instagram", description: "Other post" });
    const detail = await (await call("GET", `/content/${content.data.id}`)).json();
    expect(detail.data.posts.map((p: { id: string }) => p.id)).toEqual([own.json.data.id]);
  });

  it("returns null delivery before publishing", async () => {
    const { json } = await createOne();
    const detail = await (await call("GET", `/posts/${json.data.id}`)).json();
    expect(detail.data.delivery).toBeNull();
  });

  it("reads the requested schedule after publishing", async () => {
    const f = await deliveryFixture();
    await db.update(s.posts).set({ delivery_id: null, video_url: "https://cdn.test/video.mp4" }).where(eq(s.posts.id, f.postId));
    const { publishPost } = await import("@/lib/content/publish");
    const when = "2030-01-02T08:30:00.000Z";
    await publishPost({ postId: f.postId, channelId: f.channelId, when }, WS, {
      registerMedia: async (url, workspaceId) => {
        const [media] = await db.insert(s.media).values({
          workspace_id: workspaceId, checksum: f.postId, storage_key: "test", kind: "video", url,
        }).returning();
        return { id: media!.id };
      },
    });
    const detail = await (await call("GET", `/posts/${f.postId}`, undefined, READ_KEY)).json();
    expect(detail.data.scheduledDate).toBe(when);
    expect(detail.data.delivery).toMatchObject({
      channelId: f.channelId, status: "scheduled", scheduledFor: when,
      firstComment: { status: "not_attempted", reason: "awaiting_publish", commentId: null, attempts: 0, lastError: null },
    });
  });

  it("reads sent and failed first comments with delivery details", async () => {
    const f = await deliveryFixture(WS, KEY, "Comment", "c0ffee08-0000-4000-8000-000000000d03");
    await db.update(s.deliveries).set({
      status: "sent", provider_handle: "platform-post-1", attempts: 1,
      last_error: "access_token=fake_delivery_token",
      updated_at: new Date("2030-01-02T09:00:00.000Z"),
    }).where(eq(s.deliveries.id, f.delivery.id));
    const [comment] = await db.insert(s.outboundDeliveries).values({
      workspace_id: WS, channel_id: f.channelId, delivery_key: `first-comment:${f.delivery.id}`,
      task_name: "outgoing-first-comment", payload: {}, status: "sent",
      platform_message_id: "comment-1", attempts: 1,
    }).returning();
    const detail = await (await call("GET", `/posts/${f.postId}`)).json();
    expect(detail.data.delivery).toEqual({
      id: "c0ffee08-0000-4000-8000-000000000d03", channelId: f.channelId, status: "sent", scheduledFor: "2030-01-02T08:30:00.000Z",
      attempts: 1, lastError: "access_token=[REDACTED]", platformPostId: "platform-post-1",
      updatedAt: "2030-01-02T09:00:00.000Z", storySegments: null, storySegmentsPending: false,
      firstComment: { status: "sent", commentId: "comment-1", attempts: 1, lastError: null },
    });
    await db.update(s.outboundDeliveries).set({
      status: "failed", last_error: "Bearer fake_comment_token", platform_message_id: null, attempts: 2,
    }).where(eq(s.outboundDeliveries.id, comment!.id));
    const failed = await (await call("GET", `/posts/${f.postId}`)).json();
    expect(failed.data.delivery.firstComment).toEqual({
      status: "failed", commentId: null, attempts: 2, lastError: "Bearer [REDACTED]",
    });
  });

  it("evaluates missing first-comment rows using current settings", async () => {
    const f = await deliveryFixture();
    await db.update(s.deliveries).set({ status: "sent" }).where(eq(s.deliveries.id, f.delivery.id));
    const read = async () => (await (await call("GET", `/posts/${f.postId}`)).json()).data.delivery.firstComment;
    expect(await read()).toEqual({
      status: "not_attempted", reason: "unlicensed", commentId: null, attempts: 0, lastError: null,
    });
    await db.update(s.deliveries).set({ payload: { firstComment: " " } }).where(eq(s.deliveries.id, f.delivery.id));
    expect(await read()).toMatchObject({ status: "not_attempted", reason: "no_text" });
    licensed.value = true;
    await db.update(s.deliveries).set({ payload: { firstComment: "comment" } }).where(eq(s.deliveries.id, f.delivery.id));
    expect(await read()).toEqual({ status: "not_attempted", commentId: null, attempts: 0, lastError: null });
    await db.update(s.channels).set({ platform: "linkedin" }).where(eq(s.channels.id, f.channelId));
    expect(await read()).toMatchObject({ status: "not_attempted", reason: "unsupported_platform" });
  });

  it("lists each delivery only within its workspace", async () => {
    const a = await deliveryFixture();
    const b = await deliveryFixture(OTHER_WS, OTHER_KEY);
    const draft = await createOne({}, OTHER_KEY);
    await db.update(s.deliveries).set({ status: "sent" }).where(eq(s.deliveries.id, b.delivery.id));
    await db.insert(s.outboundDeliveries).values({
      workspace_id: WS, channel_id: a.channelId, delivery_key: `first-comment:${b.delivery.id}`,
      task_name: "outgoing-first-comment", payload: {}, status: "sent", platform_message_id: "other-comment",
    });
    expect((await call("GET", `/posts/${a.postId}`, undefined, OTHER_KEY)).status).toBe(404);
    const list = await (await call("GET", "/posts", undefined, OTHER_KEY)).json();
    expect(list.data.items).toHaveLength(2);
    expect(list.data.items.find((p: { id: string }) => p.id === draft.json.data.id).delivery).toBeNull();
    expect(list.data.items.find((p: { id: string }) => p.id === b.postId).delivery).toMatchObject({
      id: b.delivery.id, status: "sent", firstComment: { status: "not_attempted", reason: "unlicensed" },
    });
    expect(JSON.stringify(list)).not.toContain("other-comment");
    expect(JSON.stringify(list)).not.toContain(a.delivery.id);
    // Even an inconsistent post link must not select a different workspace's ledger.
    await db.update(s.posts).set({ delivery_id: a.delivery.id }).where(eq(s.posts.id, b.postId));
    const detail = await (await call("GET", `/posts/${b.postId}`, undefined, OTHER_KEY)).json();
    expect(detail.data.delivery).toBeNull();
    const second = await deliveryFixture();
    const own = await (await call("GET", "/posts")).json();
    expect(own.data.items.map((p: { delivery: { id: string } }) => p.delivery.id).sort())
      .toEqual([a.delivery.id, second.delivery.id].sort());
  });

  it("keeps an empty-scope key working for post creation", async () => {
    const { res, json } = await createOne();
    expect(res.status).toBe(201);
    expect(json.data).toMatchObject({ platform: "instagram", description: "hi" });
    expect(json.data.id).toBeTruthy();
  });

  it("rejects a post with no platform (422)", async () => {
    expect((await call("POST", "/posts", { description: "no platform" })).status).toBe(422);
  });

  it("lists posts scoped to the workspace", async () => {
    const { json } = await createOne();
    await createOne({}, OTHER_KEY);
    const list = await (await call("GET", "/posts")).json();
    expect(Array.isArray(list.data.items)).toBe(true);
    const ids = list.data.items.map((p: { id: string }) => p.id);
    expect(ids).toContain(json.data.id);
    expect(ids).toHaveLength(1); // OTHER_WS post excluded
  });

  it("GET item; PATCH updates; 404 on unknown", async () => {
    const { json } = await createOne();
    expect((await call("GET", `/posts/${json.data.id}`)).status).toBe(200);
    const patched = await call("PATCH", `/posts/${json.data.id}`, { description: "edited" });
    expect(patched.status).toBe(200);
    expect((await patched.json()).data.description).toBe("edited");
    expect((await call("GET", "/posts/00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("DELETE removes it (then GET is 404)", async () => {
    const { json } = await createOne();
    expect((await call("DELETE", `/posts/${json.data.id}`)).status).toBe(204);
    expect((await call("GET", `/posts/${json.data.id}`)).status).toBe(404);
  });

  it("publish requires a channelId (422)", async () => {
    const { json } = await createOne();
    expect((await call("POST", `/posts/${json.data.id}/publish`, {})).status).toBe(422);
  });

  it("applies posts:read to list and detail reads", async () => {
    const { json } = await createOne();

    expect((await call("GET", "/posts", undefined, READ_KEY)).status).toBe(200);
    expect((await call("GET", `/posts/${json.data.id}`, undefined, READ_KEY)).status).toBe(200);

    for (const key of [WRITE_KEY, UNRELATED_KEY]) {
      expect((await call("GET", "/posts", undefined, key)).status).toBe(403);
      expect((await call("GET", `/posts/${json.data.id}`, undefined, key)).status).toBe(403);
    }
  });

  it("applies posts:write to create, update, and delete", async () => {
    const { json } = await createOne();

    for (const key of [READ_KEY, UNRELATED_KEY]) {
      const statuses = [
        (await call("POST", "/posts", { platform: "instagram", description: "scoped" }, key)).status,
        (await call("PATCH", `/posts/${json.data.id}`, { description: "scoped" }, key)).status,
        (await call("DELETE", `/posts/${json.data.id}`, undefined, key)).status,
      ];
      expect(statuses).toEqual([403, 403, 403]);
    }

    const created = await createOne({ description: "writer-created" }, WRITE_KEY);
    expect(created.res.status).toBe(201);
    expect((await call("PATCH", `/posts/${created.json.data.id}`, { description: "writer-updated" }, WRITE_KEY)).status).toBe(200);
    expect((await call("DELETE", `/posts/${created.json.data.id}`, undefined, WRITE_KEY)).status).toBe(204);
  });

  it("requires posts:write before validating publish input", async () => {
    const { json } = await createOne();

    expect((await call("POST", `/posts/${json.data.id}/publish`, {}, READ_KEY)).status).toBe(403);
    expect((await call("POST", `/posts/${json.data.id}/publish`, {}, UNRELATED_KEY)).status).toBe(403);
    expect((await call("POST", `/posts/${json.data.id}/publish`, {}, WRITE_KEY)).status).toBe(422);
  });

  it("is tenant-isolated: another workspace cannot read, patch, or delete (404)", async () => {
    const { json } = await createOne();
    expect((await call("GET", `/posts/${json.data.id}`, undefined, OTHER_KEY)).status).toBe(404);
    expect((await call("PATCH", `/posts/${json.data.id}`, { description: "x" }, OTHER_KEY)).status).toBe(404);
    expect((await call("DELETE", `/posts/${json.data.id}`, undefined, OTHER_KEY)).status).toBe(404);
    expect(await db.query.posts.findFirst({ where: eq(s.posts.id, json.data.id) })).toBeTruthy();
  });

  it("401 without auth", async () => {
    expect((await call("GET", "/posts", undefined, null)).status).toBe(401);
  });
});

describe.skipIf(!TEST_DB)("article URL", () => {
  it("round trips the source URL through create and read", async () => {
    const { res, json } = await createOne({ platform: "linkedin", title: "Title", articleUrl: "https://example.com/article" });
    expect(res.status).toBe(201);
    expect(json.data.articleUrl).toBe("https://example.com/article");
    const read = await call("GET", `/posts/${json.data.id}`);
    expect((await read.json()).data.articleUrl).toBe("https://example.com/article");
  });
  it.each(["not a URL", "file:///article", "https://user:password@example.com"])("rejects invalid article URL %s", async (articleUrl) => {
    expect((await createOne({ platform: "linkedin", articleUrl })).res.status).toBe(422);
  });
});

it.each(["tomorrow", "not-a-date", "2030-01-02T10:00:00+99:00", "1e10", "NOW", "now ", "01/02/2030", "2030-01-02T10:00:00", "2030-01-02T10:00:00\u0000Z"])(
  "rejects invalid publish time %j before creating a delivery", async (when) => {
    licensed.value = true;
    const f = await deliveryFixture();
    await db.update(s.posts).set({ delivery_id: null, video_url: "https://example.com/validation.mp4" }).where(eq(s.posts.id, f.postId));
    await db.insert(s.media).values({
      workspace_id: WS, checksum: "publish-validation", storage_key: "publish-validation",
      url: "https://example.com/validation.mp4", kind: "video",
    });
    const res = await call("POST", `/posts/${f.postId}/publish`, { channelId: f.channelId, when });
    expect(res.status).toBe(422);
    expect((await res.json()).error.details).toEqual(expect.arrayContaining([expect.objectContaining({ path: "when" })]));
    expect(await db.select().from(s.deliveries).where(eq(s.deliveries.workspace_id, WS))).toHaveLength(1);
  },
);

describe.skipIf(!TEST_DB)("post platform must be a publishing platform", () => {
  it("rejects an unknown platform on create and update", async () => {
    const res = await call("POST", "/posts", { platform: "myspace" });
    expect(res.status).toBe(422);
    expect((await res.json()).error.details[0].path).toBe("platform");
    const created = await call("POST", "/posts", { platform: "instagram" });
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id;
    expect((await call("PATCH", `/posts/${id}`, { platform: "myspace" })).status).toBe(422);
  });

  it("accepts any letter case and the older twitter name, and keeps a post with an older value editable", async () => {
    const twitter = await call("POST", "/posts", { platform: "twitter" });
    expect(twitter.status).toBe(201);
    expect((await twitter.json()).data.platform).toBe("x");
    const mixed = await call("POST", "/posts", { platform: " Instagram " });
    expect(mixed.status).toBe(201);
    const id = (await mixed.json()).data.id;
    expect((await db.query.posts.findFirst({ where: eq(s.posts.id, id) }))!.platform).toBe("instagram");
    await db.update(s.posts).set({ platform: "Twitter" }).where(eq(s.posts.id, id));
    const read = (await (await call("GET", `/posts/${id}`)).json()).data;
    expect(read.platform).toBe("Twitter");
    expect((await call("PATCH", `/posts/${id}`, { platform: read.platform, title: "Edited" })).status).toBe(200);
    expect((await db.query.posts.findFirst({ where: eq(s.posts.id, id) }))!).toMatchObject({ platform: "x", title: "Edited" });
  });
});


describe.skipIf(!TEST_DB)("unknown request fields", () => {
  const paths = async (res: Response) => {
    expect(res.status).toBe(422);
    return ((await res.json()).error.details as { path: string }[]).map((d) => d.path);
  };
  const stored = () => db.select().from(s.posts).where(eq(s.posts.workspace_id, WS));

  it("refuses them on create, names each one and stores nothing", async () => {
    expect(await paths(await call("POST", "/posts", { platform: "instagram", scheduledAtt: "2030-01-01T08:00:00Z" }))).toEqual(["scheduledAtt"]);
    expect(await stored()).toHaveLength(0);
  });

  it("refuses them on update and keeps the post as it was", async () => {
    const { json } = await createOne();
    expect(await paths(await call("PATCH", `/posts/${json.data.id}`, { description: "new", descripton: "typo" }))).toEqual(["descripton"]);
    expect((await stored())[0]!.description).toBe("hi");
  });

  it("names unknown fields inside fixed-shape objects by their full path", async () => {
    const res = await call("POST", "/posts", {
      platform: "youtube",
      autoReply: { keywords: [{ value: "go", matchTyp: "exact" }], dmText: "x", ruleId: "r" },
      youtubeChapters: [{ start: 0, title: "a" }, { start: 20, title: "b", titel: "b" }, { start: 40, title: "c" }],
      youtubeLocalizations: { en: { title: "t", desc: "d" } },
    });
    expect((await paths(res)).sort()).toEqual([
      "autoReply.keywords.0.matchTyp", "autoReply.ruleId", "youtubeChapters.1.titel", "youtubeLocalizations.en.desc",
    ]);
    expect(await stored()).toHaveLength(0);
  });

  it("tells a client that sends a read post back which fields to remove", async () => {
    const { json } = await createOne();
    const res = await call("PATCH", `/posts/${json.data.id}`, json.data);
    expect(res.status).toBe(422);
    const details = (await res.json()).error.details as { path: string; message: string }[];
    for (const field of ["id", "createdAt", "status"]) {
      expect(details).toContainEqual({ path: field, message: expect.stringContaining(`"${field}". Remove it`) });
    }
  });
});

describe.skipIf(!TEST_DB)("correcting a post that was not sent", () => {
  const helpers = { logger: { info() {}, error() {} } } as unknown as import("graphile-worker").JobHelpers;
  const videoUrl = "https://cdn.example/clip.mp4";
  let services: {
    processPublish: typeof import("@/lib/deliveries/publish-worker").processPublish;
    retryPost: typeof import("@/lib/deliveries/service").retryPost;
    editDeliveryText: typeof import("@/lib/content/service").editDeliveryText;
    patchPost: typeof import("@/lib/content/service").patchPost;
    PermanentError: typeof import("@/lib/providers/errors").PermanentError;
    TransientError: typeof import("@/lib/providers/errors").TransientError;
  };
  beforeAll(async () => {
    services = {
      ...await import("@/lib/deliveries/publish-worker"), ...await import("@/lib/deliveries/service"),
      ...await import("@/lib/content/service"), ...await import("@/lib/providers/errors"),
    };
  });
  afterEach(() => vi.restoreAllMocks());

  async function queued(platform: "facebook" | "instagram" | "youtube" | "threads" | "tiktok" = "facebook", fields: Record<string, unknown> = {}, format?: string) {
    const { encryptTokens } = await import("@/lib/crypto");
    const [channel] = await db.insert(s.channels).values({
      workspace_id: WS, platform, platform_id: `acct-${Math.random()}`, status: "active", connection_mode: "manual_token",
      token_encrypted: encryptTokens({ access_token: "T" }), webhook_secret: "wh",
    }).returning();
    const film = platform === "youtube" || platform === "tiktok";
    if (film) await db.insert(s.media).values({ workspace_id: WS, checksum: `v${Math.random()}`, storage_key: "v", url: videoUrl, kind: "video" });
    const { json } = await createOne({ platform, description: "old text", ...(film ? { title: "Old title", mediaUrls: [videoUrl] } : {}), ...fields });
    const postId = json.data.id as string;
    const published = await call("POST", `/posts/${postId}/publish`, { channelId: channel!.id, ...(format ? { format } : {}) });
    expect(published.status).toBe(200);
    return { postId, id: (await published.json()).data.delivery.id as string, channelId: channel!.id };
  }
  const row = async (id: string) => (await db.query.deliveries.findFirst({ where: eq(s.deliveries.id, id) }))!;
  const description = async (id: string) => (await db.query.posts.findFirst({ where: eq(s.posts.id, id) }))!.description;
  const caption = async (id: string) => ((await row(id)).payload as { caption?: string }).caption;
  const jobs = async (id: string) => (await db.execute(sql`select 1 from graphile_worker.jobs where key = ${`publish:${id}`}`)).rows.length;
  const run = (id: string) => services.processPublish({ postId: id }, helpers);
  async function refused(platform?: "facebook" | "youtube" | "threads") {
    const provider = platform === "youtube" ? (await import("@/lib/providers/youtube")).youtubeProvider
      : (await import("@/lib/providers/meta")).metaProvider;
    const publish = vi.spyOn(provider, "publish").mockRejectedValueOnce(new services.PermanentError("description too long")).mockResolvedValue({ providerHandle: "sent-1" });
    const f = await queued(platform);
    await run(f.id);
    expect((await row(f.id)).status).toBe("failed");
    await db.execute(sql`select graphile_worker.remove_job(${`publish:${f.id}`})`);
    return { ...f, publish };
  }
  const edits = {
    api: async (f: { postId: string }, text: string) => { expect((await call("PATCH", `/posts/${f.postId}`, { description: text })).status).toBe(200); },
    queue: async (f: { id: string }, text: string) => services.editDeliveryText(f.id, WS, text),
    card: async (f: { postId: string }, text: string) => { await services.patchPost(f.postId, WS, { description: text, language: "en" }); },
  };

  it.each(["FREE", "PRO"].flatMap((plan) => (["api", "queue", "card"] as const).map((path) => [plan, path] as const)))("%s: saves through %s without sending, then Retry sends the new text once", async (plan, path) => {
    licensed.value = plan === "PRO";
    const f = await refused();
    const before = await row(f.id);
    await edits[path](f, "new text");
    expect(await row(f.id)).toMatchObject({ status: "failed", last_error: before.last_error, attempts: before.attempts, updated_at: before.updated_at });
    expect(await jobs(f.id)).toBe(0);
    await services.retryPost(f.id, WS);
    await run(f.id);
    await run(f.id);
    expect(f.publish).toHaveBeenCalledTimes(2);
    expect(f.publish.mock.calls[1]![0].request.caption).toBe("new text");
    expect((await row(f.id)).status).toBe("sent");
  });

  it.each(["edit", "retry"] as const)("Edit and Retry at once, %s first: one send with the new text", async (first) => {
    const f = await refused();
    const waiting = (n: number) => vi.waitFor(async () => {
      const r = await db.execute(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      expect(Number(r.rows[0]!.n)).toBeGreaterThanOrEqual(n);
    }, { timeout: 5000 });
    const ops = { edit: () => services.editDeliveryText(f.id, WS, "new text"), retry: () => services.retryPost(f.id, WS) };
    const running: Promise<unknown>[] = [];
    await db.transaction(async (tx) => {
      await tx.select().from(s.deliveries).where(eq(s.deliveries.id, f.id)).for("update");
      running.push(ops[first]());
      await waiting(1);
      running.push(ops[first === "edit" ? "retry" : "edit"]());
      await waiting(2);
    });
    await Promise.all(running);
    await run(f.id);
    expect(f.publish).toHaveBeenCalledTimes(2);
    expect(f.publish.mock.calls[1]![0].request.caption).toBe("new text");
    expect([await description(f.postId), await caption(f.id)]).toEqual(["new text", "new text"]);
  });

  it("two Retry clicks after an edit send once, and an edit during the send is refused", async () => {
    const f = await refused();
    await edits.api(f, "new text");
    const seen = { status: "failed", attempts: (await row(f.id)).attempts };
    const clicks = await Promise.allSettled([services.retryPost(f.id, WS, seen), services.retryPost(f.id, WS, seen)]);
    expect(clicks.map((c) => c.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await jobs(f.id)).toBe(1);
    f.publish.mockImplementation(async () => {
      expect((await call("PATCH", `/posts/${f.postId}`, { description: "late" })).status).toBe(409);
      return { providerHandle: "sent-1" };
    });
    await run(f.id);
    await run(f.id);
    expect(f.publish).toHaveBeenCalledTimes(2);
    expect([await description(f.postId), await caption(f.id)]).toEqual(["new text", "new text"]);
  });

  it("stays locked when sent or unconfirmed, after the channel is removed, and for another workspace", async () => {
    const f = await refused();
    const patch = (key?: string) => call("PATCH", `/posts/${f.postId}`, { description: "new text" }, key);
    for (const status of ["unknown", "sending", "processing", "sent"] as const) {
      await db.update(s.deliveries).set({ status }).where(eq(s.deliveries.id, f.id));
      expect((await patch()).status).toBe(409);
      await expect(services.editDeliveryText(f.id, WS, "new text")).rejects.toMatchObject({ status: 409 });
    }
    await db.update(s.deliveries).set({ status: "failed" }).where(eq(s.deliveries.id, f.id));
    expect((await patch(OTHER_KEY)).status).toBe(404);
    await expect(services.editDeliveryText(f.id, OTHER_WS, "new text")).rejects.toMatchObject({ status: 404 });
    expect((await call("PATCH", `/posts/${f.postId}`, { scheduledDate: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(409);
    await db.update(s.channels).set({ deleted_at: new Date() }).where(eq(s.channels.id, f.channelId));
    expect((await patch()).status).toBe(409);
    expect([await description(f.postId), await caption(f.id)]).toEqual(["old text", "old text"]);
  });

  it("refuses a correction the platform would not accept and keeps the stored text", async () => {
    const f = await queued("threads");
    await db.update(s.deliveries).set({ status: "failed" }).where(eq(s.deliveries.id, f.id));
    expect((await call("PATCH", `/posts/${f.postId}`, { description: "x".repeat(501) })).status).toBe(422);
    await expect(services.editDeliveryText(f.id, WS, "x".repeat(501))).rejects.toMatchObject({ status: 422 });
    expect([await description(f.postId), await caption(f.id)]).toEqual(["old text", "old text"]);
  });

  it.each(["scheduled", "held", "failed"] as const)("a %s post whose YouTube upload already started keeps its content", async (status) => {
    const f = await refused("youtube");
    const { encryptString } = await import("@/lib/crypto");
    const url = "https://upload.googleapis.com/sess1";
    const payload = { ...(await row(f.id)).payload as object, _youtubeUploadSession: encryptString(url) };
    await db.update(s.deliveries).set({ status, payload }).where(eq(s.deliveries.id, f.id));
    const before = await row(f.id);
    const res = await call("PATCH", `/posts/${f.postId}`, { title: "New title" });
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toContain("upload to YouTube has already started");
    await expect(services.editDeliveryText(f.id, WS, "new text")).rejects.toThrow("upload to YouTube has already started");
    expect(await row(f.id)).toEqual(before);
    expect(await description(f.postId)).toBe("old text");
    expect((await call("PATCH", `/posts/${f.postId}`, { notes: "checked" })).status).toBe(200);
    if (status !== "failed") {
      expect((await call("PATCH", `/posts/${f.postId}`, { scheduledDate: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(200);
      return;
    }
    await services.retryPost(f.id, WS);
    await run(f.id);
    expect(f.publish.mock.calls[1]![0]).toMatchObject({ uploadSession: url, request: { title: "Old title" } });
  });

  it("a failed YouTube post with a started upload can be canceled and published again with new content", async () => {
    const f = await refused("youtube");
    await db.update(s.deliveries).set({ payload: { ...(await row(f.id)).payload as object, _youtubeUploadSession: "stored" } }).where(eq(s.deliveries.id, f.id));
    expect((await call("POST", `/deliveries/${f.id}/cancel`)).status).toBe(204);
    expect((await call("PATCH", `/posts/${f.postId}`, { title: "New title" })).status).toBe(200);
    const again = await call("POST", `/posts/${f.postId}/publish`, { channelId: f.channelId });
    expect(again.status).toBe(200);
    await run((await again.json()).data.delivery.id);
    expect(f.publish.mock.calls[1]![0].request.title).toBe("New title");
    expect(f.publish.mock.calls[1]![0].uploadSession).toBeUndefined();
  });

  it.each([
    ["youtube", { youtubeTags: ["old"], youtubeDefaultLanguage: "en", youtubePrivacy: "unlisted", aiDisclosure: "ai_generated" },
      { youtubeTags: null, youtubeDefaultLanguage: null, aiDisclosure: null }, ["tags", "defaultLanguage", "aiDisclosed", "aiDisclosure"], { privacyStatus: "unlisted", youtubeFormatMode: "auto" }],
    ["tiktok", { tiktokPublishMode: "inbox", tiktokPrivacyLevel: "SELF_ONLY", tiktokDisableDuet: true },
      { tiktokPrivacyLevel: null }, ["privacyLevel"], { publishMode: "inbox", disableDuet: true }],
  ] as const)("a cleared %s option leaves the planned post, the others stay", async (platform, fields, cleared, gone, kept) => {
    const f = await queued(platform, fields);
    const options = async () => ((await row(f.id)).payload as { options: Record<string, unknown> }).options;
    const before = await options();
    for (const name of gone) expect(before).toHaveProperty(name);
    expect((await call("PATCH", `/posts/${f.postId}`, { description: "new text" })).status).toBe(200);
    expect(await options()).toEqual(before);
    expect((await call("PATCH", `/posts/${f.postId}`, cleared)).status).toBe(200);
    const after = await options();
    for (const name of gone) expect(after).not.toHaveProperty(name);
    expect(after).toMatchObject(kept);
  });

  const failedNow = (id: string) => db.update(s.deliveries).set({ status: "failed" }).where(eq(s.deliveries.id, id));

  it.each(["mediaUrls", "mediaUrl"])("a photo sent as a Story from %s stays a Story when the same file comes with the new text", async (field) => {
    const mediaUrls = [`https://cdn.example/${field}.jpg`];
    await db.insert(s.media).values({ workspace_id: WS, checksum: `i${Math.random()}`, storage_key: "i", url: mediaUrls[0]!, kind: "image" });
    const f = await queued("instagram", field === "mediaUrl" ? { mediaUrl: mediaUrls[0] } : { mediaUrls }, "story");
    await failedNow(f.id);
    expect((await call("PATCH", `/posts/${f.postId}`, { description: "new text", mediaUrls })).status).toBe(200);
    expect(await row(f.id)).toMatchObject({ format: "story", payload: { format: "story", caption: "new text" } });
  });

  it("an option the post no longer has does not come back from an older payload", async () => {
    const f = await queued("youtube");
    const payload = (await row(f.id)).payload as { options: Record<string, unknown> };
    await db.update(s.deliveries).set({ payload: { ...payload, options: { ...payload.options, privacyStatus: "public" } } }).where(eq(s.deliveries.id, f.id));
    expect((await call("PATCH", `/posts/${f.postId}`, { youtubePrivacy: null })).status).toBe(200);
    expect(((await row(f.id)).payload as typeof payload).options).toEqual(payload.options);
  });

  it("new TikTok Direct Post settings need a new publish, other corrections do not", async () => {
    const f = await queued("tiktok", { tiktokPublishMode: "inbox" });
    await failedNow(f.id);
    const before = await row(f.id);
    const res = await call("PATCH", `/posts/${f.postId}`, { tiktokPublishMode: "direct", tiktokPrivacyLevel: "PUBLIC_TO_EVERYONE" });
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toContain("tiktokConsent");
    expect(await row(f.id)).toEqual(before);
    expect((await call("PATCH", `/posts/${f.postId}`, { description: "new text" })).status).toBe(200);
    expect(await caption(f.id)).toBe("new text");
  });

  it("a refused TikTok Direct Post keeps the video and the AI label the creator agreed to", async () => {
    const f = await queued("tiktok", { tiktokPublishMode: "inbox", aiDisclosure: "ai_generated" });
    await db.update(s.posts).set({ tiktok_publish_mode: "direct", tiktok_privacy_level: "PUBLIC_TO_EVERYONE" }).where(eq(s.posts.id, f.postId));
    await failedNow(f.id);
    const before = await row(f.id);
    for (const change of [{ mediaUrls: ["https://cdn.example/other.mp4"] }, { aiDisclosure: null }]) {
      expect((await call("PATCH", `/posts/${f.postId}`, change)).status).toBe(409);
    }
    expect(await row(f.id)).toEqual(before);
    expect((await call("PATCH", `/posts/${f.postId}`, { description: "new text", mediaUrls: [videoUrl], aiDisclosure: "ai_generated" })).status).toBe(200);
  });

  const direct = { tiktokPublishMode: "direct", tiktokPrivacyLevel: "PUBLIC_TO_EVERYONE" };
  const NEEDS_CONSENT = "TikTok Direct Post requires tiktokConsent: true";
  const other = "https://cdn.example/other.mp4";
  const logs = () => db.select().from(s.auditLogs).where(eq(s.auditLogs.workspace_id, WS));
  async function queuedDirect(status: "scheduled" | "held") {
    const f = await queued("tiktok", { tiktokPublishMode: "inbox" });
    await db.update(s.posts).set({ tiktok_publish_mode: "direct", tiktok_privacy_level: "PUBLIC_TO_EVERYONE" }).where(eq(s.posts.id, f.postId));
    await db.update(s.deliveries).set({ status }).where(eq(s.deliveries.id, f.id));
    await db.insert(s.media).values({ workspace_id: WS, checksum: `o${Math.random()}`, storage_key: "o", url: other, kind: "video" });
    return f;
  }
  const state = async (f: { id: string; postId: string }) => ({ delivery: await row(f.id), post: await db.query.posts.findFirst({ where: eq(s.posts.id, f.postId) }) });
  const changes: [string, Record<string, unknown>][] = [
    ["file", { mediaUrls: [other] }], ["settings", { tiktokDisableDuet: false }], ["AI label", { aiDisclosure: "ai_generated" }],
  ];

  it.each((["scheduled", "held"] as const).flatMap((status) => changes.map(([name, change]) => ({ status, name, change }))))(
    "a new $name of a $status TikTok Direct Post needs tiktokConsent", async ({ status, change }) => {
      const f = await queuedDirect(status);
      const before = await state(f);
      for (const tiktokConsent of [undefined, false]) {
        const res = await call("PATCH", `/posts/${f.postId}`, { ...change, description: "new text", tiktokConsent });
        expect(res.status).toBe(422);
        expect((await res.json()).error.message).toContain(NEEDS_CONSENT);
      }
      expect(await state(f)).toEqual(before);
      expect(await logs()).toHaveLength(0);
      expect((await call("PATCH", `/posts/${f.postId}`, { ...change, tiktokConsent: true })).status).toBe(200);
      const all = await logs();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ actor_type: "api_key", action: "tiktok.submission_confirmed", target_id: f.postId,
        metadata: { channelId: f.channelId, postIds: [f.postId], mode: "schedule", submissionHash: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    });

  it("turning a scheduled inbox post into a Direct Post needs tiktokConsent", async () => {
    const f = await queued("tiktok", { tiktokPublishMode: "inbox" });
    const before = await state(f);
    expect((await call("PATCH", `/posts/${f.postId}`, direct)).status).toBe(422);
    expect(await state(f)).toEqual(before);
    expect((await call("PATCH", `/posts/${f.postId}`, { ...direct, tiktokConsent: true })).status).toBe(200);
    expect(await row(f.id)).toMatchObject({ payload: { options: { publishMode: "direct" } } });
    expect(await logs()).toHaveLength(1);
  });

  it("corrections that leave the TikTok file and settings as confirmed need no tiktokConsent", async () => {
    const f = await queuedDirect("scheduled");
    for (const change of [
      { description: "new text" }, { scheduledDate: "2030-01-05T08:00:00Z" }, { notes: "n" },
      { ...direct, mediaUrls: [videoUrl], aiDisclosure: null }, { description: "with consent", tiktokConsent: true },
      { tiktokPublishMode: "inbox" },
    ]) expect((await call("PATCH", `/posts/${f.postId}`, change)).status, JSON.stringify(change)).toBe(200);
    const inbox = await queued("tiktok", { tiktokPublishMode: "inbox" });
    expect((await call("PATCH", `/posts/${inbox.postId}`, { tiktokDisableDuet: true })).status).toBe(200);
    const facebook = await queued("facebook", direct);
    expect((await call("PATCH", `/posts/${facebook.postId}`, { tiktokDisableDuet: true })).status).toBe(200);
    expect(await logs()).toHaveLength(0);
  });

  it("tiktokConsent does not reopen a failed post and is not a post field", async () => {
    const f = await queuedDirect("scheduled");
    await failedNow(f.id);
    expect((await call("PATCH", `/posts/${f.postId}`, { tiktokDisableDuet: false, tiktokConsent: true })).status).toBe(409);
    expect((await createOne({ tiktokConsent: true })).res.status).toBe(422);
  });

  it("YouTube translations saved on a post for another platform do not block its text", async () => {
    const f = await queued("facebook", { youtubeLocalizations: { pl: { title: "Tytuł", description: "Opis" } } });
    await edits.api(f, "new text");
    expect(await caption(f.id)).toBe("new text");
  });

  it("YouTube translations keep their default language", async () => {
    const f = await queued("youtube", { youtubeDefaultLanguage: "en", youtubeLocalizations: { pl: { title: "Tytuł", description: "Opis" } } });
    const before = await row(f.id);
    expect((await call("PATCH", `/posts/${f.postId}`, { youtubeDefaultLanguage: null })).status).toBe(422);
    expect(await row(f.id)).toEqual(before);
    expect((await call("PATCH", `/posts/${f.postId}`, { youtubeDefaultLanguage: null, youtubeLocalizations: null })).status).toBe(200);
  });

  it("without a saved YouTube upload, Retry starts it with the corrected title", async () => {
    const f = await refused("youtube");
    expect((await call("PATCH", `/posts/${f.postId}`, { title: "New title" })).status).toBe(200);
    await services.retryPost(f.id, WS);
    await run(f.id);
    expect(f.publish.mock.calls[1]![0].request.title).toBe("New title");
    expect(f.publish.mock.calls[1]![0].uploadSession).toBeUndefined();
  });
});

describeIdempotencyKeyReuse(() => ({
  path: "/posts",
  table: "posts",
  workspaces: [WS, OTHER_WS],
  keys: [KEY, OTHER_KEY],
  repeatStatus: 201,
  body: { platform: "facebook", description: "first", mediaUrls: ["https://example.com/a.jpg", "https://example.com/b.jpg"] },
  other: { platform: "facebook", description: "second" },
  patch: { description: "edited" },
  field: "description",
  insertWithoutHash: (workspace_id, idempotency_key) => db.insert(s.posts).values({ workspace_id, idempotency_key, platform: "facebook" }),
  request: (method, path, body, apiKey, headers) => app.request(`/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }),
}));
