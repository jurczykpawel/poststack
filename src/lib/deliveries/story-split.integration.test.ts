import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { JobHelpers } from "graphile-worker";
import type { Hono } from "hono";

const { fetchInstagramStoryClips } = vi.hoisted(() => ({ fetchInstagramStoryClips: vi.fn() }));
vi.mock("@/lib/stories/segments", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/stories/segments")>(), fetchInstagramStoryClips }));

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let app: Hono;
let processPublish: typeof import("./publish-worker").processPublish;
let metaProvider: typeof import("@/lib/providers/meta").metaProvider;
let TransientError: typeof import("@/lib/providers/errors").TransientError;
let workspaceId: string;
const key = "sk_live_story_split_integration_0123456";
const auth = { authorization: `Bearer ${key}`, "content-type": "application/json" };
const helpers = { logger: { info() {}, error() {} } } as unknown as JobHelpers;
const clips = [1, 2, 3].map(i => `https://bucket.example/clip-${i}.mp4`);

beforeAll(async () => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL!;
  process.env.ENCRYPTION_KEY = "test-encryption-key-at-least-32-characters-long";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db")); s = await import("@/db/schema");
  app = (await import("@/server/app")).buildApp();
  ({ processPublish } = await import("./publish-worker"));
  ({ metaProvider } = await import("@/lib/providers/meta"));
  ({ TransientError } = await import("@/lib/providers/errors"));
  workspaceId = await (await import("../../../tests/helpers/workspace")).seedWorkspace(db, s, { slug: `story-split-${Date.now()}` });
  await db.insert(s.apiKeys).values({ workspace_id: workspaceId, name: "story", key_hash: createHash("sha256").update(key).digest("hex"), key_prefix: key.slice(0, 16), scopes: ["posts:write", "posts:read"] });
});
beforeEach(async () => {
  await licenseInstance("pro");
  await db.delete(s.posts).where(eq(s.posts.workspace_id, workspaceId));
  await db.delete(s.deliveries).where(eq(s.deliveries.workspace_id, workspaceId));
  await db.delete(s.media).where(eq(s.media.workspace_id, workspaceId));
  await db.delete(s.channels).where(eq(s.channels.workspace_id, workspaceId));
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  fetchInstagramStoryClips.mockReset().mockResolvedValue(clips);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.delete(s.workspaces).where(eq(s.workspaces.id, workspaceId));
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.$client.end();
});

const post = (path: string, body: unknown) => app.request(`/api/v1${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
async function publishStoryVideo(platform: "instagram" | "facebook", durationSec: number) {
  const { encryptTokens } = await import("@/lib/crypto");
  const [channel] = await db.insert(s.channels).values({ workspace_id: workspaceId, platform, platform_id: "1784", status: "active", connection_mode: "manual_token", token_encrypted: encryptTokens({ access_token: "PAGE_TOKEN" }), webhook_secret: "wh" }).returning();
  await db.insert(s.media).values({ workspace_id: workspaceId, checksum: `c${durationSec}`, storage_key: "k", url: "https://cdn.example/long", kind: "video", duration_sec: durationSec });
  const created = await post("/posts", { platform, mediaUrls: ["https://cdn.example/long"], description: "Story" });
  expect(created.status).toBe(201);
  const published = await post(`/posts/${(await created.json()).data.id}/publish`, { channelId: channel!.id, format: "story" });
  expect(published.status).toBe(200);
  return (await published.json()).data as { delivery: { id: string }; storySegments: number | null };
}
const delivery = (id: string) => db.query.deliveries.findFirst({ where: and(eq(s.deliveries.id, id), eq(s.deliveries.workspace_id, workspaceId)) });
/** A platform call that waits until the test answers it. */
function held<T>() {
  let enter!: () => void, answer!: (value: T) => void, fail!: (error: unknown) => void;
  const entered = new Promise<void>(r => { enter = r; });
  const result = new Promise<T>((resolve, reject) => { answer = resolve; fail = reject; });
  return { entered, answer, fail, call: () => { enter(); return result; } };
}
const ageAttempt = (id: string) => db.update(s.deliveries).set({ attempt_started_at: new Date(Date.now() - 20 * 60_000) }).where(eq(s.deliveries.id, id));

/** Part 1 is out and part 2 is waiting for the platform when the run is declared stuck, retried and reworded. */
async function retriedDuringPartTwo() {
  const id = (await publishStoryVideo("instagram", 125)).delivery.id;
  const second = held<{ providerHandle: string }>();
  const pub = vi.spyOn(metaProvider, "publishStory")
    .mockResolvedValueOnce({ providerHandle: "S1" })
    .mockImplementationOnce(second.call);
  const first = processPublish({ postId: id }, helpers);
  await second.entered;
  await ageAttempt(id);
  const { stuckSendingSweep } = await import("./publish-worker");
  await stuckSendingSweep();
  expect((await delivery(id))?.status).toBe("unknown");
  await (await import("./service")).retryPost(id, workspaceId, { status: "unknown", attempts: 1 });
  const [linked] = await db.select().from(s.posts).where(eq(s.posts.delivery_id, id));
  const patched = await app.request(`/api/v1/posts/${linked!.id}`, { method: "PATCH", headers: auth, body: JSON.stringify({ description: "Corrected" }) });
  expect(patched.status).toBe(200);
  return { id, pub, second, first };
}

describe("Instagram Story video over 60 s", () => {
  it("API reports the clip count; the worker publishes the clips in order and a retry never repeats a published clip", async () => {
    const result = await publishStoryVideo("instagram", 125);
    expect(result.storySegments).toBe(3);
    const pub = vi.spyOn(metaProvider, "publishStory")
      .mockResolvedValueOnce({ providerHandle: "S1" })
      .mockRejectedValueOnce(new TransientError("container not ready", "pre_commit"))
      .mockResolvedValueOnce({ providerHandle: "S2" })
      .mockResolvedValueOnce({ providerHandle: "S3" });

    await processPublish({ postId: result.delivery.id }, helpers);
    expect(await delivery(result.delivery.id)).toMatchObject({ status: "scheduled", payload: { _storyClipHandles: ["S1"] } });
    await db.update(s.deliveries).set({ scheduled_at: new Date(Date.now() - 1000) }).where(eq(s.deliveries.id, result.delivery.id));
    await processPublish({ postId: result.delivery.id }, helpers);
    await processPublish({ postId: result.delivery.id }, helpers);

    expect(pub.mock.calls.map(call => call[0].mediaUrl)).toEqual([clips[0], clips[1], clips[1], clips[2]]);
    expect(pub.mock.calls[0]![0]).toMatchObject({ accountId: "1784", mediaKind: "video", channelMetadata: { subKind: "instagram" } });
    expect(fetchInstagramStoryClips).toHaveBeenCalledWith("https://cdn.example/long", `stories/${result.delivery.id}`);
    expect(await delivery(result.delivery.id)).toMatchObject({ status: "sent", provider_handle: "S1", payload: { _storyClipHandles: ["S1", "S2", "S3"] } });
  });

  it.each(["scheduled", "failed"] as const)("a %s Story with a published part takes a new description, keeps its files and sends only the rest", async (status) => {
    const { PermanentError } = await import("@/lib/providers/errors");
    const result = await publishStoryVideo("instagram", 125);
    const id = result.delivery.id;
    const pub = vi.spyOn(metaProvider, "publishStory")
      .mockResolvedValueOnce({ providerHandle: "S1" })
      .mockRejectedValueOnce(status === "failed" ? new PermanentError("refused") : new TransientError("container not ready", "pre_commit"))
      .mockResolvedValueOnce({ providerHandle: "S2" })
      .mockResolvedValueOnce({ providerHandle: "S3" });
    await processPublish({ postId: id }, helpers);
    expect((await delivery(id))?.status).toBe(status);
    const [linked] = await db.select().from(s.posts).where(eq(s.posts.delivery_id, id));
    const patch = (body: unknown) => app.request(`/api/v1/posts/${linked!.id}`, { method: "PATCH", headers: auth, body: JSON.stringify(body) });
    const files = await patch({ mediaUrls: ["https://cdn.example/other"] });
    expect(files.status).toBe(409);
    expect((await files.json()).error.message).toContain("Part of this Story is already published");
    expect((await patch({ description: "Corrected", mediaUrls: ["https://cdn.example/long"] })).status).toBe(200);
    expect(await delivery(id)).toMatchObject({ payload: { caption: "Corrected", _storyClipHandles: ["S1"] } });
    if (status === "failed") await (await import("./service")).retryPost(id, workspaceId);
    await db.update(s.deliveries).set({ scheduled_at: new Date(Date.now() - 1000) }).where(eq(s.deliveries.id, id));
    await processPublish({ postId: id }, helpers);
    expect(pub.mock.calls.map(call => call[0].mediaUrl)).toEqual([clips[0], clips[1], clips[1], clips[2]]);
    expect(await delivery(id)).toMatchObject({ status: "sent", payload: { _storyClipHandles: ["S1", "S2", "S3"] } });
  });

  it("a part finished after a retry is kept, the old run stops and the new one sends only the rest", async () => {
    const { id, pub, second, first } = await retriedDuringPartTwo();
    second.answer({ providerHandle: "S2" });
    await first;
    expect(pub).toHaveBeenCalledTimes(2);
    expect(await delivery(id)).toMatchObject({ status: "scheduled", attempts: 1, payload: { caption: "Corrected", _retriedAtAttempt: 1, _storyClipHandles: ["S1", "S2"] } });
    pub.mockResolvedValueOnce({ providerHandle: "S3" });
    await processPublish({ postId: id }, helpers);
    expect(pub.mock.calls.map(call => call[0].mediaUrl)).toEqual(clips);
    expect(await delivery(id)).toMatchObject({ status: "sent", payload: { caption: "Corrected", _retriedAtAttempt: 1, _storyClipHandles: ["S1", "S2", "S3"] } });
  });

  it("an old run answered after a new one took over sends no further part and changes nothing", async () => {
    const { id, pub, second, first } = await retriedDuringPartTwo();
    const again = held<{ providerHandle: string }>();
    pub.mockImplementationOnce(again.call).mockResolvedValueOnce({ providerHandle: "S3" });
    const next = processPublish({ postId: id }, helpers);
    await again.entered;
    const before = await delivery(id);
    second.answer({ providerHandle: "S2-old" });
    await first;
    expect(await delivery(id)).toEqual(before);
    expect(pub).toHaveBeenCalledTimes(3);
    again.answer({ providerHandle: "S2" });
    await next;
    // Part 2 was already on its way when the old run lost the delivery, so it goes out twice.
    expect(pub.mock.calls.map(call => call[0].mediaUrl)).toEqual([clips[0], clips[1], clips[1], clips[2]]);
    expect(await delivery(id)).toMatchObject({ status: "sent", payload: { _storyClipHandles: ["S1", "S2", "S3"] } });
  });

  it("each published part restarts the stuck-run window", async () => {
    const id = (await publishStoryVideo("instagram", 125)).delivery.id;
    const second = held<{ providerHandle: string }>(), third = held<{ providerHandle: string }>();
    vi.spyOn(metaProvider, "publishStory").mockResolvedValueOnce({ providerHandle: "S1" }).mockImplementationOnce(second.call).mockImplementationOnce(third.call);
    const running = processPublish({ postId: id }, helpers);
    await second.entered;
    await ageAttempt(id);
    second.answer({ providerHandle: "S2" });
    await third.entered;
    await (await import("./publish-worker")).stuckSendingSweep();
    const during = (await delivery(id))?.status;
    third.answer({ providerHandle: "S3" });
    await running;
    expect(during).toBe("sending");
    expect((await delivery(id))?.status).toBe("sent");
  });

  it("a part of the old video is not counted as a part of the video that replaced it", async () => {
    const id = (await publishStoryVideo("instagram", 125)).delivery.id;
    const first = held<{ providerHandle: string }>();
    const pub = vi.spyOn(metaProvider, "publishStory").mockImplementationOnce(first.call);
    const old = processPublish({ postId: id }, helpers);
    await first.entered;
    await ageAttempt(id);
    await (await import("./publish-worker")).stuckSendingSweep();
    await (await import("./service")).retryPost(id, workspaceId, { status: "unknown", attempts: 1 });
    const [file] = await db.insert(s.media).values({ workspace_id: workspaceId, checksum: "other", storage_key: "k2", url: "https://cdn.example/other", kind: "video", duration_sec: 125 }).returning();
    const { payload } = (await delivery(id))!;
    await db.update(s.deliveries).set({ payload: { ...(payload as object), media: [{ mediaId: file!.id }] } }).where(eq(s.deliveries.id, id));
    first.answer({ providerHandle: "OLD" });
    await old;
    expect((await delivery(id))?.payload).not.toHaveProperty("_storyClipHandles");
    pub.mockResolvedValueOnce({ providerHandle: "N1" }).mockResolvedValueOnce({ providerHandle: "N2" }).mockResolvedValueOnce({ providerHandle: "N3" });
    await processPublish({ postId: id }, helpers);
    expect(await delivery(id)).toMatchObject({ status: "sent", payload: { _storyClipHandles: ["N1", "N2", "N3"] } });
  });

  it("a part sent before Retry still counts when an edit points at the same file by its library address", async () => {
    const id = (await publishStoryVideo("instagram", 125)).delivery.id;
    const library = (await db.query.media.findFirst({ where: eq(s.media.workspace_id, workspaceId) }))!;
    const [source] = await db.insert(s.media).values({ workspace_id: workspaceId, checksum: "source", source_url: "https://files.example/long.mp4", url: "https://files.example/long.mp4", storage_key: "pending", kind: "video", canonical_id: library.id }).returning();
    await db.update(s.deliveries).set({ payload: sql`${s.deliveries.payload} || ${JSON.stringify({ media: [{ mediaId: source!.id }] })}::jsonb` }).where(eq(s.deliveries.id, id));
    const first = held<{ providerHandle: string }>();
    const pub = vi.spyOn(metaProvider, "publishStory").mockImplementationOnce(first.call);
    const old = processPublish({ postId: id }, helpers);
    await first.entered;
    await ageAttempt(id);
    await (await import("./publish-worker")).stuckSendingSweep();
    await (await import("./service")).retryPost(id, workspaceId, { status: "unknown", attempts: 1 });
    await db.update(s.deliveries).set({ payload: sql`${s.deliveries.payload} || ${JSON.stringify({ media: [{ mediaId: library.id }] })}::jsonb` }).where(eq(s.deliveries.id, id));
    first.answer({ providerHandle: "S1" });
    await old;
    pub.mockResolvedValueOnce({ providerHandle: "S2" }).mockResolvedValueOnce({ providerHandle: "S3" });
    await processPublish({ postId: id }, helpers);
    expect(await delivery(id)).toMatchObject({ status: "sent", payload: { _storyClipHandles: ["S1", "S2", "S3"] } });
  });

  it("publishes a 60 s video as one Story without splitting", async () => {
    const result = await publishStoryVideo("instagram", 60);
    expect(result.storySegments).toBe(1);
    const pub = vi.spyOn(metaProvider, "publishStory").mockResolvedValue({ providerHandle: "ONE" });
    await processPublish({ postId: result.delivery.id }, helpers);
    expect(fetchInstagramStoryClips).not.toHaveBeenCalled();
    expect(pub).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mediaUrl: "https://cdn.example/long" }));
    expect((await delivery(result.delivery.id))?.status).toBe("sent");
  });

  it("does not split Facebook Stories", async () => {
    const result = await publishStoryVideo("facebook", 120);
    expect(result.storySegments).toBeNull();
    const pub = vi.spyOn(metaProvider, "publishStory").mockResolvedValue({ providerHandle: "FB" });
    await processPublish({ postId: result.delivery.id }, helpers);
    expect(fetchInstagramStoryClips).not.toHaveBeenCalled();
    expect(pub).toHaveBeenCalledOnce();
  });
});
