import tiktokDocs from "../../../tests/fixtures/provider-docs/tiktok.json";
import tiktokRecorded from "@/lib/providers/__fixtures__/recorded/tiktok-direct-self-only.json";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { JobHelpers } from "graphile-worker";
import { eq, sql } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";
import { replayFetch, pageOf, type RecordedExchange } from "@/lib/providers/__fixtures__/recorded/replay";
import fbReelRec from "@/lib/providers/__fixtures__/recorded/facebook-reel-published.json";
import fbVideoRec from "@/lib/providers/__fixtures__/recorded/facebook-video-post-handle.json";
import fbPhotoRec from "@/lib/providers/__fixtures__/recorded/facebook-photo-published.json";
import ytPrivateRec from "@/lib/providers/__fixtures__/recorded/youtube-upload-private.json";
import zernioDocs from "../../../tests/fixtures/provider-docs/zernio.json";
import { matchRule, type RuleCandidate } from "@/lib/rules/matcher";

// Alerts leave through the pinned webhook connector, not globalThis.fetch.
const { alertPost } = vi.hoisted(() => ({ alertPost: vi.fn(async (_url: string, _init: RequestInit) => new Response()) }));
vi.mock("@/lib/webhooks/safe-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/webhooks/safe-target")>()),
  safeFetchWebhook: alertPost,
}));

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let drainChannel: typeof import("@/lib/channels/drain").drainChannel;
let errs: typeof import("@/lib/providers/errors");
let processPublish: typeof import("./publish-worker").processPublish;
let stuckSendingSweep: typeof import("./publish-worker").stuckSendingSweep;
let seedWorkspace: typeof import("../../../tests/helpers/workspace").seedWorkspace;
let WS = "";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "test-encryption-key-at-least-32-characters-long";
  process.env.JWT_SECRET ??= "test-secret-at-least-32-characters-long";
  process.env.APP_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  schema = await import("@/db/schema");
  ({ encryptTokens } = await import("@/lib/crypto"));
  ({ drainChannel } = await import("@/lib/channels/drain"));
  errs = await import("@/lib/providers/errors");
  ({ processPublish, stuckSendingSweep } = await import("./publish-worker"));
  ({ seedWorkspace } = await import("../../../tests/helpers/workspace"));
  WS = await seedWorkspace(db, schema, { slug: `pub-${Date.now()}` });
  // first_comment + auto_story are PRO (publishing area) — license the instance so the enqueue
  // tests exercise the licensed path; the negative (toggle-off) tests pass regardless.
  await licenseInstance();
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
  await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS));
  await db.$client.end();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  // FK-safe wipe of the per-test rows (keep the workspace).
  await db.delete(schema.autoReplyRules).where(eq(schema.autoReplyRules.workspace_id, WS));
  await db.delete(schema.posts).where(eq(schema.posts.workspace_id, WS));
  await db.delete(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS));
  await db.delete(schema.content).where(eq(schema.content.workspace_id, WS));
  await db.delete(schema.events).where(eq(schema.events.workspace_id, WS));
  await db.delete(schema.media).where(eq(schema.media.workspace_id, WS));
  await db.delete(schema.channels).where(eq(schema.channels.workspace_id, WS));
  await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const helpers = { logger: { info() {}, error() {} } } as unknown as JobHelpers;

async function scenario(channelStatus: "active" | "paused" | "needs_reauth" | "disabled" = "active") {
  const [c] = await db
    .insert(schema.channels)
    .values({
      workspace_id: WS,
      platform: "tiktok", // a registered publish provider that isn't gated by inbound webhook routing
      platform_id: `ACCT-${Math.random()}`,
      connection_mode: "manual_token",
      status: channelStatus,
      token_encrypted: encryptTokens({ access_token: "T" }),
      webhook_secret: "wh",
    })
    .returning();
  const [m] = await db
    .insert(schema.media)
    .values({ workspace_id: WS, checksum: `c${Math.random()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: "video" })
    .returning();
  const [p] = await db
    .insert(schema.deliveries)
    .values({
      workspace_id: WS,
      channel_id: c!.id,
      format: "video",
      status: "scheduled",
      payload: { format: "video", media: [{ mediaId: m!.id }], caption: "hi" },
      scheduled_at: sql`now()`,
      run_at: sql`now()`,
    })
    .returning();
  return { channelId: c!.id, postId: p!.id };
}
/**
 * AIDISC2: merge into the delivery payload what `publishPost()` puts there once a declaration resolves.
 * The audit trail is deliberately built from the payload — the object actually sent — rather than
 * recomputed from the post row, so a test that only sets the post's columns proves nothing about it.
 * Keeps the scenario's real media reference so the publish still reaches its success branch.
 */
async function withDisclosurePayload(
  deliveryId: string,
  aiDisclosure: { level: string; levelSource?: string; note: string | null; noteSource?: string } | null,
  aiDisclosed?: boolean,
) {
  const existing = (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, deliveryId) }))!;
  const payload = existing.payload as Record<string, unknown>;
  await db
    .update(schema.deliveries)
    .set({
      payload: {
        ...payload,
        options: {
          ...((payload.options as Record<string, unknown>) ?? {}),
          ...(aiDisclosure ? { aiDisclosure: { levelSource: "post", noteSource: "post", ...aiDisclosure } } : {}),
          ...(aiDisclosed !== undefined ? { aiDisclosed } : {}),
        },
      },
    })
    .where(eq(schema.deliveries.id, deliveryId));
}

const status = async (id: string) =>
  (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, id) }))!.status;

async function publishJobByKey(jobKey: string): Promise<{ run_at: string } | null> {
  const r = await db.execute(
    sql`select run_at from graphile_worker.jobs where task_identifier='publish' and key=${jobKey}`,
  );
  return (r.rows[0] as { run_at: string } | undefined) ?? null;
}

it("publishes the payload saved before the worker claims the delivery", async () => {
  const { postId } = await scenario();
  const { tiktokProvider } = await import("@/lib/providers/tiktok");
  const publish = vi.spyOn(tiktokProvider, "publish").mockResolvedValue({ providerHandle: "updated_post" });
  const original = db.query.channels.findFirst.bind(db.query.channels);
  let ready!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(r => { ready = r; });
  const gate = new Promise<void>(r => { release = r; });
  const lookup = vi.spyOn(db.query.channels, "findFirst").mockImplementationOnce((...args) => {
    const query = original(...args);
    const execute = query.execute.bind(query);
    query.execute = async () => {
      const channel = await execute();
      ready();
      await gate;
      return channel;
    };
    return query;
  });
  const running = processPublish({ postId }, helpers);
  try {
    await entered;
    const row = (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }))!;
    await db.update(schema.deliveries).set({ payload: { ...row.payload as object, caption: "Price 99" } }).where(eq(schema.deliveries.id, postId));
    release();
    await running;
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0][0].request).toMatchObject({ caption: "Price 99" });
  } finally {
    release();
    await running;
    lookup.mockRestore();
    publish.mockRestore();
  }
});

async function linkEditorial(
  deliveryId: string,
  postStatus = "scheduled",
  extra: Partial<typeof schema.posts.$inferInsert> = {},
) {
  const [content] = await db.insert(schema.content).values({ workspace_id: WS, title: "x" }).returning();
  const [p] = await db
    .insert(schema.posts)
    .values({ workspace_id: WS, content_id: content!.id, platform: "instagram", status: postStatus, delivery_id: deliveryId, ...extra })
    .returning();
  return p!.id;
}

// Capture the enqueue at the queue boundary (version-independent — the graphile `jobs` view does
// not expose the payload column) and skip the real add so no stray job leaks into later suites.
async function spyFirstCommentEnqueue() {
  const qc = await import("@/lib/queue/client");
  return vi.spyOn(qc, "addJob").mockResolvedValue(undefined);
}
function firstCommentCall(spy: ReturnType<typeof vi.fn>) {
  const call = spy.mock.calls.find((c) => c[0] === "outgoing-first-comment");
  return call ? { payload: call[1], opts: call[2] } : null;
}

describe("publish worker (AUD27)", () => {
  it.each(["paused", "needs_reauth", "disabled", "removed"] as const)("does not resend after recovering a %s channel", async (state) => {
    if (!TEST_DB) return;
    const { channelId, postId } = await scenario(state === "removed" ? "disabled" : state);
    const channel = eq(schema.channels.id, channelId);
    if (state === "removed") await db.update(schema.channels).set({ deleted_at: new Date() }).where(channel);
    await db.update(schema.deliveries).set({ status: "sending" }).where(eq(schema.deliveries.id, postId));
    const publish = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish").mockResolvedValue({ providerHandle: "unexpected" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("unknown");
      await db.update(schema.channels).set({ status: "active", deleted_at: null }).where(channel);
      await drainChannel(channelId);
      expect(await status(postId)).toBe("unknown");
      await processPublish({ postId }, helpers);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
    }
  });

  it.each(["scheduled", "youtube"] as const)("holds a paused channel's %s post", async (kind) => {
    if (!TEST_DB) return;
    const { channelId, postId } = await scenario("paused");
    if (kind === "youtube") {
      const session = (await import("@/lib/crypto")).encryptString("https://www.googleapis.com/upload/youtube/v3/videos?upload_id=example");
      await db.update(schema.channels).set({ platform: "youtube" }).where(eq(schema.channels.id, channelId));
      await db.update(schema.deliveries).set({
        status: "sending",
        payload: sql`${schema.deliveries.payload} || ${JSON.stringify({ _youtubeUploadSession: session })}::jsonb`,
      }).where(eq(schema.deliveries.id, postId));
    }
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("held");
  });

  it("a post whose channel was removed before publishing shows failed too", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await scenario();
    const [post] = await db.insert(schema.posts).values({ workspace_id: WS, platform: "tiktok", delivery_id: postId, status: "scheduled" }).returning();
    await db.update(schema.channels).set({ deleted_at: new Date() }).where(eq(schema.channels.id, channelId));
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("failed");
    expect((await db.query.posts.findFirst({ where: eq(schema.posts.id, post!.id) }))!.status).toBe("failed");
  });

  it("publishes Direct Post with saved settings and registered duration", async () => {
    const { postId } = await scenario();
    const delivery = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
    const payload = delivery!.payload as import("@/lib/providers/types").PublishRequest;
    await db.update(schema.media).set({ duration_sec: 30 }).where(eq(schema.media.id, payload.media[0]!.mediaId));
    await db.update(schema.deliveries).set({ payload: { ...payload, options: { publishMode: "direct", privacyLevel: "PUBLIC_TO_EVERYONE", disableComment: true, brandContentToggle: true } } }).where(eq(schema.deliveries.id, postId));
    vi.stubEnv("TIKTOK_PULL_URL_PREFIX", "https://cdn/");
    let body: Record<string, unknown> = {};
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("creator_info/query/")) return Response.json({ data: { creator_nickname: "Creator", creator_avatar_url: "https://example.com/avatar", privacy_level_options: ["PUBLIC_TO_EVERYONE"], comment_disabled: true, duet_disabled: false, stitch_disabled: false, max_video_post_duration_sec: 300 }, error: { code: "ok" } });
      if (!url.includes("/post/publish/video/init/")) throw new Error("Unexpected request");
      body = JSON.parse(String(init?.body));
      return Response.json({ data: { publish_id: "direct_id" }, error: { code: "ok" } });
    }));
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("processing");
    expect(body).toMatchObject({ source_info: { source: "PULL_FROM_URL", video_url: "https://cdn/x.mp4" }, post_info: { title: "hi", privacy_level: "PUBLIC_TO_EVERYONE", disable_comment: true, brand_content_toggle: true } });
  });

  it("passes registered media duration to the real TikTok provider before initialization", async () => {
    const { postId } = await scenario();
    const delivery = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
    const payload = delivery!.payload as import("@/lib/providers/types").PublishRequest;
    await db.update(schema.media).set({ duration_sec: 301 }).where(eq(schema.media.id, payload.media[0]!.mediaId));
    await db.update(schema.deliveries).set({ payload: { ...payload, options: { publishMode: "direct", privacyLevel: "SELF_ONLY", durationSec: 1 } } }).where(eq(schema.deliveries.id, postId));
    const mock = vi.fn(async (url: string) => {
      if (!url.includes("creator_info/query/")) throw new Error("Unexpected publish initialization");
      return Response.json({ data: { creator_nickname: "Creator", creator_avatar_url: "https://example.com/avatar", privacy_level_options: ["SELF_ONLY"], comment_disabled: false, duet_disabled: false, stitch_disabled: false, max_video_post_duration_sec: 300 }, error: { code: "ok" } });
    });
    vi.stubGlobal("fetch", mock);
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("held");
    const failed = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
    expect(failed!.last_error).toContain("duration exceeds 300");
    expect(mock).toHaveBeenCalledOnce();
  });

  it("recovers the same completed YouTube upload after losing its final response and restarting the job", async () => {
    const { postId, channelId } = await scenario();
    await db.update(schema.channels).set({ platform: "youtube" }).where(eq(schema.channels.id, channelId));
    const session = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=example";
    const mediaFetch = vi.spyOn(await import("@/lib/media/ssrf"), "safeFetch").mockResolvedValue(new Response(null, { headers: { "content-length": "4" } }));
    let restarted = false, initialized = 0, uploads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") { initialized++; return new Response(null, { headers: { location: session } }); }
      expect(String(input)).toBe(session);
      const range = new Headers(init?.headers).get("content-range");
      if (range === "bytes 0-3/4") uploads++;
      if (!restarted) throw new Error("connection closed after upload");
      expect(range).toBe("bytes */4");
      return Response.json({ kind: "youtube#video", id: "one-completed-video" }, { status: 201 });
    }));
    mediaFetch.mockImplementation(async (_url, init) => init?.method === "HEAD"
      ? new Response(null, { headers: { "content-length": "4" } })
      : new Response(new Uint8Array([1, 2, 3, 4]), { status: 206, headers: { "content-range": "bytes 0-3/4" } }));
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("processing");
      await db.update(schema.deliveries).set({ status: "sending", attempt_started_at: new Date(Date.now() - 20 * 60_000) }).where(eq(schema.deliveries.id, postId));
      await stuckSendingSweep();
      expect(await status(postId)).toBe("processing");
      restarted = true;
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      expect(initialized).toBe(1);
      expect(uploads).toBe(1);
      const stored = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
      expect(stored!.provider_handle).toBe("one-completed-video");
    } finally { mediaFetch.mockRestore(); }
  });

  it("persists an encrypted YouTube session and reuses it after a fresh job without creating another video", async () => {
    const { postId, channelId } = await scenario();
    await db.update(schema.channels).set({ platform: "youtube" }).where(eq(schema.channels.id, channelId));
    const provider = (await import("@/lib/providers/youtube")).youtubeProvider;
    const url = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=example";
    const spy = vi.spyOn(provider, "publish").mockImplementationOnce(async ({ saveUploadSession }) => {
      await saveUploadSession!(url);
      const stored = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
      expect(stored!.provider_handle).toBeNull();
      expect(typeof (stored!.payload as Record<string, unknown>)._youtubeUploadSession).toBe("string");
      expect(JSON.stringify(stored)).not.toContain(url);
      throw new Error("worker stopped before receiving the final response");
    }).mockImplementationOnce(async ({ uploadSession }) => {
      expect(uploadSession).toBe(url);
      return { providerHandle: "one-video" };
    });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("processing");
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      const stored = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
      expect(stored!.provider_handle).toBe("one-video");
      expect((stored!.payload as Record<string, unknown>)._youtubeUploadSession).toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(2);
    } finally { spy.mockRestore(); }
  });

  it("scheduled + healthy -> sent, stores provider_handle", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    const spy = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish").mockResolvedValue({ providerHandle: "post_xyz" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      const row = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
      expect(row!.provider_handle).toBe("post_xyz");
      expect(row!.sent_at).toBeInstanceOf(Date);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([0, 60_000])("uses the application clock for a delivery due in %s ms", async delayMs => {
    const { postId } = await scenario();
    const applicationNow = Date.now() + 60_000;
    const when = new Date(applicationNow + delayMs);
    await db.update(schema.deliveries).set({ scheduled_at: when, run_at: when }).where(eq(schema.deliveries.id, postId));
    const publish = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish").mockResolvedValue({ providerHandle: "clock-post" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(applicationNow);
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe(delayMs ? "scheduled" : "sent");
      expect(publish).toHaveBeenCalledTimes(delayMs ? 0 : 1);
      if (delayMs) expect(await publishJobByKey(`publish:${postId}`)).not.toBeNull();
    } finally {
      vi.useRealTimers();
      publish.mockRestore();
    }
  });

  it("UNIFY P2.2: publishing an IG post with auto_reply provisions a comment→DM rule scoped to the media id", async () => {
    if (!TEST_DB) return;
    const [c] = await db
      .insert(schema.channels)
      .values({ workspace_id: WS, platform: "instagram", platform_id: `IG-${Math.random()}`, connection_mode: "derived", status: "active", token_encrypted: encryptTokens({ access_token: "T" }), webhook_secret: "wh" })
      .returning();
    const [m] = await db
      .insert(schema.media)
      .values({ workspace_id: WS, checksum: `c${Math.random()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: "video" })
      .returning();
    const [d] = await db
      .insert(schema.deliveries)
      .values({ workspace_id: WS, channel_id: c!.id, format: "video", status: "scheduled", payload: { format: "video", media: [{ mediaId: m!.id }], caption: "hi" }, scheduled_at: sql`now()`, run_at: sql`now()` })
      .returning();
    // editorial post linked to the delivery, carrying the auto-reply config
    await db.insert(schema.posts).values({
      workspace_id: WS,
      platform: "instagram",
      delivery_id: d!.id,
      status: "scheduled",
      auto_reply: { keywords: [{ value: "link", matchType: "contains" }], dmText: "Here you go!", replyMode: "dm" },
    });

    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "IG_MEDIA_777" });
    try {
      await processPublish({ postId: d!.id }, helpers);
      expect(await status(d!.id)).toBe("sent");
      const rule = await db.query.autoReplyRules.findFirst({ where: eq(schema.autoReplyRules.workspace_id, WS) });
      expect(rule!.trigger_type).toBe("comment_keyword");
      expect((rule!.trigger_config as { post_id?: string }).post_id).toBe("IG_MEDIA_777");
      expect(rule!.channel_id).toBe(c!.id);
    } finally {
      spy.mockRestore();
    }
  });

  it("channel needs_reauth -> post held (not attempted)", async () => {
    if (!TEST_DB) return;
    const { postId, channelId } = await scenario("needs_reauth");
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("held");
    // Not silent: the reason is on the delivery and integrators get post.held.
    const row = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
    expect(row?.last_error).toMatch(/reconnect/i);
    const held = (await db.query.events.findMany({ where: eq(schema.events.type, "post.held") })).find(e => e.subject_id === postId);
    expect(held?.payload).toMatchObject({ channelId, platform: "tiktok", status: "held", reason: row?.last_error });
  });

  it("channel disabled -> post held with a reason that says to enable it", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario("disabled");
    await processPublish({ postId }, helpers);
    const row = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
    expect(row).toMatchObject({ status: "held", last_error: "The channel is disabled. Enable it to publish this post." });
  });

  it("a pre-mutation media failure (missing media) fails cleanly without calling publish [PSA2]", async () => {
    if (!TEST_DB) return;
    const tt = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const [c] = await db
      .insert(schema.channels)
      .values({ workspace_id: WS, platform: "tiktok", platform_id: `A2-${Math.random()}`, connection_mode: "manual_token", status: "active", token_encrypted: encryptTokens({ access_token: "T" }), webhook_secret: "wh" })
      .returning();
    const [p] = await db
      .insert(schema.deliveries)
      .values({ workspace_id: WS, channel_id: c!.id, format: "video", status: "scheduled", payload: { format: "video", media: [{ mediaId: crypto.randomUUID() }] }, scheduled_at: sql`now()`, run_at: sql`now()` })
      .returning();
    const spy = vi.spyOn(tt, "publish");
    try {
      await processPublish({ postId: p!.id }, helpers);
      expect(await status(p!.id)).toBe("failed");
      expect(spy).not.toHaveBeenCalled(); // never reached the external publish
    } finally {
      spy.mockRestore();
    }
  });

  const drains = async (id: string) => (await db.execute(sql`select key from graphile_worker.jobs where key = ${`drain-channel:${id}`}`)).rows;

  it.each([
    ["active", false], ["active", true], ["paused", false],
  ] as const)("rejects an old token after the channel becomes %s (drain interrupted: %s)", async (state, interrupted) => {
    if (!TEST_DB) return;
    const { postId, channelId } = await scenario();
    const alert = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert").mockResolvedValue();
    const publish = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish")
      .mockImplementationOnce(async () => {
        await db.update(schema.channels).set(state === "paused" ? { status: state } : { token_encrypted: encryptTokens({ access_token: "replacement" }) }).where(eq(schema.channels.id, channelId));
        throw new errs.TokenInvalidError("old");
      }).mockResolvedValue({ providerHandle: "once" });
    const drain = vi.spyOn(await import("@/lib/channels/drain"), "drainIfActive");
    try {
      if (interrupted) {
        drain.mockRejectedValueOnce(new Error("drain interrupted"));
        await expect(processPublish({ postId }, helpers)).rejects.toThrow("drain interrupted");
        expect(await status(postId)).toBe("held");
        expect(await drains(channelId)).toHaveLength(0);
      }
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("held");
      expect((await db.query.channels.findFirst({ where: eq(schema.channels.id, channelId) }))?.status).toBe(state);
      expect(alert).not.toHaveBeenCalled();
      expect(await drains(channelId)).toHaveLength(state === "paused" ? 0 : 1);
      if (state === "paused") {
        await processPublish({ postId }, helpers);
        expect(await status(postId)).toBe("held");
        expect(await drains(channelId)).toHaveLength(0);
        expect(publish).toHaveBeenCalledTimes(1);
        return;
      }
      await (await import("@/lib/channels/drain")).drainChannel(channelId);
      expect(await status(postId)).toBe("scheduled");
      await processPublish({ postId }, helpers);
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish.mock.calls[1]![0].tokens.accessToken).toBe("replacement");
    } finally {
      drain.mockRestore();
      publish.mockRestore();
      alert.mockRestore();
    }
  });

  it("dead token during publish -> channel needs_reauth + post held", async () => {
    if (!TEST_DB) return;
    const { postId, channelId } = await scenario();
    const tt = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const spy = vi.spyOn(tt, "publish").mockRejectedValue(new errs.TokenInvalidError("token dead"));
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("held");
      const ch = await db.query.channels.findFirst({ where: eq(schema.channels.id, channelId) });
      expect(ch!.status).toBe("needs_reauth");
      expect(await drains(channelId)).toHaveLength(0);
      const held = (await db.query.events.findMany({ where: eq(schema.events.type, "post.held") }))[0];
      expect(held.payload).toMatchObject({ workspaceId: WS, channelId, platform: "tiktok", status: "held", reason: "token dead" });
    } finally {
      spy.mockRestore();
    }
  });

  it("retry after a crash mid-send (status 'sending', no reconcile) -> unknown", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    await db.update(schema.deliveries).set({ status: "sending", attempt_started_at: new Date(Date.now() - 16 * 60_000) }).where(eq(schema.deliveries.id, postId));
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("unknown");
  });

  it.each([null, "an earlier attempt could not reach the platform"])("a second job during a running send waits for its claim to expire (reason before the send: %s)", async (reason) => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    await db.update(schema.deliveries).set({ last_error: reason }).where(eq(schema.deliveries.id, postId));
    const editorialId = await linkEditorial(postId);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { release = r; });
    const spy = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish").mockImplementation(async () => {
      entered();
      await gate;
      return { providerHandle: "post_once", url: "https://www.tiktok.com/@me/video/1" };
    });
    const first = processPublish({ postId }, helpers);
    try {
      await started;
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sending");
      const claim = (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }))!.attempt_started_at!;
      expect(new Date((await publishJobByKey(`publish:${postId}`))!.run_at).getTime()).toBe(claim.getTime() + 15 * 60_000);
      release();
      await first;
      const row = (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }))!;
      expect(row).toMatchObject({ status: "sent", provider_handle: "post_once", payload: { _publishedUrl: "https://www.tiktok.com/@me/video/1" } });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await events(editorialId)).not.toContain("post.unknown");
    } finally {
      release();
      await first;
      spy.mockRestore();
    }
  });

  const editorialStatus = async (deliveryId: string) =>
    (await db.query.posts.findFirst({ where: eq(schema.posts.delivery_id, deliveryId) }))!.status;
  const events = async (subjectId: string) =>
    (await db.query.events.findMany({ where: eq(schema.events.subject_id, subjectId) })).map((e) => e.type);

  it("an 'unknown' landing emits an event and reflects editorial as needs_attention [PSA3]", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    const editorialId = await linkEditorial(postId);
    await db.update(schema.deliveries).set({ status: "sending" }).where(eq(schema.deliveries.id, postId));
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("unknown");
    expect(await editorialStatus(postId)).toBe("needs_attention");
    // APIFIX1: the event is keyed to the editorial post, with the delivery id in the payload.
    expect(await events(editorialId)).toContain("post.unknown");
    const ev = (await db.query.events.findMany({ where: eq(schema.events.subject_id, editorialId) })).find((e) => e.type === "post.unknown");
    expect(ev!.payload).toMatchObject({ workspaceId: WS, deliveryId: postId, platform: "tiktok", status: "unknown", reason: expect.any(String) });
  });

  it("a Facebook answer cut off after 200 leaves the delivery unknown, with one publish request sent", async () => {
    if (!TEST_DB) return;
    const { postId, channelId } = await scenario();
    await linkEditorial(postId);
    await db.update(schema.channels).set({ platform: "facebook" }).where(eq(schema.channels.id, channelId));
    await db.update(schema.deliveries).set({ format: "text", payload: { format: "text", media: [], caption: "hi" } }).where(eq(schema.deliveries.id, postId));
    const request = vi.fn(async (_url: string) => new Response('{"id":"17', { status: 200 }));
    vi.stubGlobal("fetch", request);
    await expect(processPublish({ postId }, helpers)).rejects.toThrow("did not confirm");
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("unknown");
    expect(await editorialStatus(postId)).toBe("needs_attention");
    expect(request.mock.calls.map(([url]) => url.split("/").pop())).toEqual(["feed"]);
  });

  it("post.published is keyed to the editorial post id, with the delivery id in the payload [APIFIX1]", async () => {
    if (!TEST_DB) return;
    const { postId, channelId } = await scenario();
    const editorialId = await linkEditorial(postId);
    const spy = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish").mockResolvedValue({ providerHandle: "post_abc" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      const published = (await db.query.events.findMany({ where: eq(schema.events.subject_id, editorialId) })).find((e) => e.type === "post.published");
      expect(published).toBeTruthy(); // subject id resolves via GET /posts/{id}
      expect(published!.subject_type).toBe("post");
      expect(published!.payload).toMatchObject({ workspaceId: WS, channelId, platform: "tiktok", status: "published", publishedAt: expect.any(String), firstComment: { status: "not_attempted" } });
      expect((published!.payload as { deliveryId?: string }).deliveryId).toBe(postId);
      // and nothing was emitted under the delivery id
      const underDelivery = (await db.query.events.findMany({ where: eq(schema.events.subject_id, postId) })).filter((e) => e.type.startsWith("post."));
      expect(underDelivery).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  // ── AIDISC1: the ai_disclosure_sent audit trail written onto the editorial post at publish ────
  it("published post's ai_disclosure_sent records what actually went out, from the post's own declared level [AIDISC1]", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario(); // channel platform = tiktok
    const editorialId = await linkEditorial(postId, "scheduled", {
      platform: "tiktok",
      ai_disclosure: "ai_generated",
      ai_disclosure_note: "This video was made with AI.",
    });
    await withDisclosurePayload(postId, { level: "ai_generated", note: "This video was made with AI." }, true);
    const spy = vi
      .spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish")
      .mockResolvedValue({ providerHandle: "post_disc1" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      const row = await db.query.posts.findFirst({ where: eq(schema.posts.id, editorialId) });
      const sent = row!.ai_disclosure_sent as Record<string, unknown>;
      expect(sent).toMatchObject({
        level: "ai_generated",
        platform: "tiktok",
        field: "post_info.is_aigc",
        value: true,
        supported: true,
        note: "This video was made with AI.",
      });
      expect(typeof sent.reason).toBe("string");
      expect(typeof sent.at).toBe("string");
      expect(new Date(sent.at as string).toISOString()).toBe(sent.at); // a real ISO timestamp
    } finally {
      spy.mockRestore();
    }
  });

  it("ai_disclosure 'none' records that the platform HAS a field we deliberately left unset, with a null note", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    const editorialId = await linkEditorial(postId, "scheduled", {
      platform: "tiktok",
      ai_disclosure: "none",
      // A stray note should never surface once the level is 'none'.
      ai_disclosure_note: "leftover text",
    });
    const spy = vi
      .spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish")
      .mockResolvedValue({ providerHandle: "post_disc2" });
    try {
      await processPublish({ postId }, helpers);
      const row = await db.query.posts.findFirst({ where: eq(schema.posts.id, editorialId) });
      const sent = row!.ai_disclosure_sent as Record<string, unknown>;
      // `value: null` = nothing was sent (nothing was declared), while `supported: true` + a field name
      // still prove the platform offers one — the audit trail keeps "no field exists" and "we chose not
      // to set the field" apart. `consistent` holds because sending nothing is exactly what was required.
      expect(sent).toMatchObject({
        level: "none",
        platform: "tiktok",
        field: "post_info.is_aigc",
        value: null,
        sentFlag: null,
        consistent: true,
        supported: true,
        note: null,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("a platform with no native disclosure field records supported=false, field=null, value=null", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario(); // still delivers via the tiktok provider (mocked)
    const editorialId = await linkEditorial(postId, "scheduled", {
      platform: "facebook", // no AI-disclosure API field exists for Facebook
      ai_disclosure: "ai_assisted",
      ai_disclosure_note: "Partially AI-assisted.",
    });
    // Facebook has no native field, so publishPost emits the audit object but no `aiDisclosed` flag.
    await withDisclosurePayload(postId, { level: "ai_assisted", note: "Partially AI-assisted." });
    const spy = vi
      .spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish")
      .mockResolvedValue({ providerHandle: "post_disc3" });
    try {
      await processPublish({ postId }, helpers);
      const row = await db.query.posts.findFirst({ where: eq(schema.posts.id, editorialId) });
      const sent = row!.ai_disclosure_sent as Record<string, unknown>;
      expect(sent).toMatchObject({
        level: "ai_assisted",
        platform: "facebook",
        field: null,
        value: null,
        supported: false,
        note: "Partially AI-assisted.",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("a failure building the ai_disclosure_sent audit trail never loses the publish result, and is logged [best-effort]", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    await linkEditorial(postId, "scheduled", { platform: "tiktok", ai_disclosure: "ai_generated" });
    const spy = vi
      .spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish")
      .mockResolvedValue({ providerHandle: "post_disc_fail" });
    const findFirstSpy = vi.spyOn(db.query.posts, "findFirst").mockRejectedValueOnce(new Error("boom"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent"); // the publish result is preserved despite the audit failure
      expect(errSpy).toHaveBeenCalled(); // the failure was logged, not silently swallowed
    } finally {
      spy.mockRestore();
      findFirstSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  // The evidence record has to be an OBSERVATION, not just a recomputation of our own policy — these
  // two assert the difference. `value` is what the rule requires, `sentFlag` is what the outgoing
  // request actually carried, and `consistent` is the tripwire that catches the plumbing silently
  // dropping the flag while the audit trail keeps happily claiming the field was set.
  it("records the flag observed in the outgoing request, and marks it consistent with the rule [AIDISC1]", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    const editorialId = await linkEditorial(postId, "scheduled", { platform: "tiktok", ai_disclosure: "ai_generated" });
    await withDisclosurePayload(postId, { level: "ai_generated", note: null }, true);
    const spy = vi
      .spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish")
      .mockResolvedValue({ providerHandle: "post_disc_obs" });
    try {
      await processPublish({ postId }, helpers);
      const row = await db.query.posts.findFirst({ where: eq(schema.posts.id, editorialId) });
      expect(row!.ai_disclosure_sent).toMatchObject({ value: true, sentFlag: true, consistent: true });
    } finally {
      spy.mockRestore();
    }
  });

  it("flags inconsistency when the request carried no flag but the rule required one [AIDISC1]", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    const editorialId = await linkEditorial(postId, "scheduled", { platform: "tiktok", ai_disclosure: "ai_generated" });
    // The declaration resolved and rode along, but the normalized flag never made it into the request —
    // exactly the plumbing drift the audit trail has to expose rather than paper over.
    await withDisclosurePayload(postId, { level: "ai_generated", note: null });
    const spy = vi
      .spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish")
      .mockResolvedValue({ providerHandle: "post_disc_drift" });
    try {
      await processPublish({ postId }, helpers);
      const row = await db.query.posts.findFirst({ where: eq(schema.posts.id, editorialId) });
      // Records the truth — nothing was sent — instead of asserting the rule's value as fact.
      expect(row!.ai_disclosure_sent).toMatchObject({ value: true, sentFlag: null, consistent: false });
    } finally {
      spy.mockRestore();
    }
  });

  it("a held delivery reflects editorial as held; drain reflects it back to scheduled [PSA3]", async () => {
    if (!TEST_DB) return;
    const { postId, channelId } = await scenario("needs_reauth");
    await linkEditorial(postId);
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("held");
    expect(await editorialStatus(postId)).toBe("held");

    await db.update(schema.channels).set({ status: "active" }).where(eq(schema.channels.id, channelId));
    await drainChannel(channelId);
    expect(await status(postId)).toBe("scheduled");
    expect(await editorialStatus(postId)).toBe("scheduled");
  });

  it("stuckSendingSweep surfaces deliveries stuck in 'sending' past the window, leaving fresh ones [PSA3]", async () => {
    if (!TEST_DB) return;
    const { postId: stuck, channelId } = await scenario();
    const stuckEditorialId = await linkEditorial(stuck);
    await db
      .update(schema.deliveries)
      .set({ status: "sending", attempt_started_at: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(schema.deliveries.id, stuck));
    const [freshRow] = await db
      .insert(schema.deliveries)
      .values({ workspace_id: WS, channel_id: channelId, format: "video", status: "sending", payload: { format: "video", media: [] }, scheduled_at: sql`now()`, run_at: sql`now()`, attempt_started_at: new Date() })
      .returning();
    const fresh = freshRow!.id;

    const n = await stuckSendingSweep();
    expect(n).toBeGreaterThanOrEqual(1);
    expect(await status(stuck)).toBe("unknown");
    expect(await editorialStatus(stuck)).toBe("needs_attention");
    expect(await events(stuckEditorialId)).toContain("post.unknown"); // APIFIX1: keyed to editorial post
    expect(await status(fresh)).toBe("sending"); // too recent to sweep
  });

  it("out of per-minute budget → releases the claim + re-enqueues with a future runAt [PSA14]", async () => {
    if (!TEST_DB) return;
    const { postId, channelId } = await scenario();
    await db.insert(schema.channelRateState).values({ channel_id: channelId, tokens: 0 });
    const t0 = Date.now();
    await expect(processPublish({ postId }, helpers)).resolves.toBeUndefined();
    expect(await status(postId)).toBe("scheduled");
    const job = await publishJobByKey(`publish:${postId}`);
    expect(job).toBeTruthy();
    expect(new Date(job!.run_at).getTime()).toBeGreaterThan(t0);
  });

  it("a delivery that can't be claimed consumes no rate-limit token [PSA14]", async () => {
    if (!TEST_DB) return;
    const { postId, channelId } = await scenario();
    await db.update(schema.deliveries).set({ status: "held" }).where(eq(schema.deliveries.id, postId));
    await processPublish({ postId }, helpers);
    const rate = await db.query.channelRateState.findFirst({ where: eq(schema.channelRateState.channel_id, channelId) });
    expect(rate).toBeUndefined();
  });

  it("a pre-commit transient error resets to scheduled + re-enqueues [PSA36]", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    const tt = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const spy = vi.spyOn(tt, "publish").mockRejectedValue(new errs.TransientError("first-step 503", "pre_commit"));
    try {
      const t0 = Date.now();
      await expect(processPublish({ postId }, helpers)).resolves.toBeUndefined();
      expect(await status(postId)).toBe("scheduled");
      const job = await publishJobByKey(`publish:${postId}`);
      expect(job).toBeTruthy();
      expect(new Date(job!.run_at).getTime()).toBeGreaterThan(t0);
    } finally {
      spy.mockRestore();
    }
  });

  it("a pre-commit rate-limit honours retryAfter when re-enqueuing [PSA36]", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    const tt = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const spy = vi.spyOn(tt, "publish").mockRejectedValue(new errs.RateLimitedError("429", 120, "pre_commit"));
    try {
      const t0 = Date.now();
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("scheduled");
      const job = await publishJobByKey(`publish:${postId}`);
      expect(new Date(job!.run_at).getTime()).toBeGreaterThan(t0 + 100_000);
    } finally {
      spy.mockRestore();
    }
  });

  it("a commit-uncertain transient stays 'sending' → 'unknown' on retry (PSA2) [PSA36]", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    const tt = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const spy = vi.spyOn(tt, "publish").mockRejectedValue(new errs.TransientError("final-step 503"));
    try {
      await expect(processPublish({ postId }, helpers)).rejects.toThrow();
      expect(await status(postId)).toBe("sending");
    } finally {
      spy.mockRestore();
    }
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("unknown");
  });

  // ── FIRSTCOMMENT1: auto first-comment on publish ────────────────────────────────────────────

  async function storyJob(postId: string) {
    const result = await db.execute<{ payload: unknown; key: string }>(sql`
      select p.payload, j.key from graphile_worker.jobs j
      join graphile_worker._private_jobs p on p.id = j.id
      where j.task_identifier = 'publish-story' and j.key = ${`auto-story:${postId}`}
    `);
    return result.rows[0] ?? null;
  }

  async function igScenario(
    opts: {
      defaultFirstComment?: string | null;
      firstCommentOverride?: string;
      defaultAutoStory?: boolean;
      autoStoryOverride?: boolean;
    } = {},
  ) {
    const [c] = await db
      .insert(schema.channels)
      .values({
        workspace_id: WS,
        platform: "instagram",
        platform_id: `IGF-${Math.random()}`,
        connection_mode: "derived",
        status: "active",
        token_encrypted: encryptTokens({ access_token: "T" }),
        webhook_secret: "wh",
        default_first_comment: opts.defaultFirstComment ?? null,
        default_auto_story: opts.defaultAutoStory ?? false,
      })
      .returning();
    const [m] = await db
      .insert(schema.media)
      .values({ workspace_id: WS, checksum: `c${Math.random()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: "video" })
      .returning();
    const payload: Record<string, unknown> = { format: "video", media: [{ mediaId: m!.id }], caption: "hi" };
    if (opts.firstCommentOverride !== undefined) payload.firstComment = opts.firstCommentOverride;
    if (opts.autoStoryOverride !== undefined) payload.autoStory = opts.autoStoryOverride;
    const [p] = await db
      .insert(schema.deliveries)
      .values({ workspace_id: WS, channel_id: c!.id, format: "video", status: "scheduled", payload, scheduled_at: sql`now()`, run_at: sql`now()` })
      .returning();
    return { channelId: c!.id, postId: p!.id };
  }

  it("enqueues a first-comment keyed to the publish handle when the channel has a default", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await igScenario({ defaultFirstComment: "Link in comments 👇" });
    const enqueue = await spyFirstCommentEnqueue();
    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "IG_MEDIA_1" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      const call = firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>);
      expect(call?.payload).toEqual({ channelId, postId: "IG_MEDIA_1", text: "Link in comments 👇", idempotencyKey: `first-comment:${postId}` });
      expect(call?.opts).toEqual({ jobKey: `first-comment:${postId}` });
    } finally {
      spy.mockRestore();
      enqueue.mockRestore();
    }
  });

  it("per-post firstComment override beats the channel default", async () => {
    if (!TEST_DB) return;
    const { postId } = await igScenario({ defaultFirstComment: "channel default", firstCommentOverride: "per-post wins" });
    const enqueue = await spyFirstCommentEnqueue();
    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "IG_MEDIA_2" });
    try {
      await processPublish({ postId }, helpers);
      const call = firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>);
      expect((call?.payload as { text: string }).text).toBe("per-post wins");
    } finally {
      spy.mockRestore();
      enqueue.mockRestore();
    }
  });

  it("does not enqueue a first-comment when neither default nor override is set", async () => {
    if (!TEST_DB) return;
    const { postId } = await igScenario();
    const enqueue = await spyFirstCommentEnqueue();
    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "IG_MEDIA_3" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      expect(firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>)).toBeNull();
    } finally {
      spy.mockRestore();
      enqueue.mockRestore();
    }
  });

  // ── STORY1: auto-Story on publish ───────────────────────────────────────────────────────────
  it("enqueues a publish-story keyed to the delivery when the channel default is on", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await igScenario({ defaultAutoStory: true });
    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "IG_MEDIA_S1" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      const call = await storyJob(postId);
      expect(call?.payload).toEqual({ channelId, deliveryId: postId, idempotencyKey: `auto-story:${postId}` });
      expect(call?.key).toBe(`auto-story:${postId}`);
    } finally {
      spy.mockRestore();
    }
  });

  it("a Facebook text post gets its first comment but no auto-Story", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await igScenario({ defaultAutoStory: true, defaultFirstComment: "Link below" });
    await db.update(schema.channels).set({ platform: "facebook" }).where(eq(schema.channels.id, channelId));
    await db.update(schema.deliveries).set({ format: "text", payload: { format: "text", media: [], caption: "hi" } }).where(eq(schema.deliveries.id, postId));
    const enqueue = await spyFirstCommentEnqueue();
    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "PAGE_1" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      expect(await storyJob(postId)).toBeNull();
      expect((firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>)?.payload as { postId: string }).postId).toBe("PAGE_1");
    } finally {
      spy.mockRestore();
      enqueue.mockRestore();
    }
  });

  it("per-post autoStory=true overrides a channel default of off", async () => {
    if (!TEST_DB) return;
    const { postId } = await igScenario({ defaultAutoStory: false, autoStoryOverride: true });
    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "IG_MEDIA_S2" });
    try {
      await processPublish({ postId }, helpers);
      expect(await storyJob(postId)).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("per-post autoStory=false overrides a channel default of on", async () => {
    if (!TEST_DB) return;
    const { postId } = await igScenario({ defaultAutoStory: true, autoStoryOverride: false });
    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "IG_MEDIA_S3" });
    try {
      await processPublish({ postId }, helpers);
      expect(await storyJob(postId)).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("does not enqueue a publish-story when auto-story is off (no default, no override)", async () => {
    if (!TEST_DB) return;
    const { postId } = await igScenario();
    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "IG_MEDIA_S4" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      expect(await storyJob(postId)).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  // PRO gate: first_comment + auto_story are publishing-area PRO features. On a FREE instance NEITHER
  // fires even with the toggles on — the server is the authority, not a stale stored toggle.
  it("does NOT enqueue first-comment or auto-story on a free (unlicensed) instance, toggles on", async () => {
    if (!TEST_DB) return;
    const gate = await import("@/lib/license/gate");
    const { channelId, postId } = await igScenario({ defaultFirstComment: "Link 👇", defaultAutoStory: true });
    await db.update(schema.channels).set({ default_auto_story_mode: "media" }).where(eq(schema.channels.id, channelId));
    const enqueue = await spyFirstCommentEnqueue();
    const spy = vi.spyOn((await import("@/lib/providers/meta")).metaProvider, "publish").mockResolvedValue({ providerHandle: "IG_MEDIA_FREE" });
    try {
      await gate.clearLicense(); // revert to free
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent"); // the post still publishes
      expect(firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>)).toBeNull(); // but no PRO automations
      expect(await storyJob(postId)).toBeNull();
      void channelId;
    } finally {
      spy.mockRestore();
      enqueue.mockRestore();
      await licenseInstance(); // restore PRO for any later tests
    }
  });

  it.each([
    ["queues the Threads comment when the scopes were never read", {}, true, true],
    ["queues the Threads comment when replies are granted", { granted_scopes: ["threads_manage_replies"] }, true, true],
    ["skips the Threads comment without the permission", { granted_scopes: ["threads_basic"] }, true, false],
    ["does not queue a Threads comment on a free instance", {}, false, false],
  ])("%s", async (_name, metadata, pro, queued) => {
    if (!TEST_DB) return;
    const { channelId, postId } = await igScenario({ defaultFirstComment: "hi" });
    await db.update(schema.channels).set({ platform: "threads", metadata }).where(eq(schema.channels.id, channelId));
    const enqueue = await spyFirstCommentEnqueue();
    const spy = vi.spyOn((await import("@/lib/providers/threads")).threadsProvider, "publish").mockResolvedValue({ providerHandle: "18000000000000001" });
    try {
      if (!pro) await (await import("@/lib/license/gate")).clearLicense();
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      expect(firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>) !== null).toBe(queued);
    } finally {
      spy.mockRestore();
      enqueue.mockRestore();
      if (!pro) await licenseInstance();
    }
  });

  it("publishes an X post whose saved default comment is too long, and leaves the comment to report it", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await igScenario({ defaultFirstComment: "a".repeat(281) });
    await db.update(schema.channels).set({ platform: "twitter" }).where(eq(schema.channels.id, channelId));
    const enqueue = await spyFirstCommentEnqueue();
    const spy = vi.spyOn((await import("@/lib/providers/x")).xProvider, "publish").mockResolvedValue({ providerHandle: "1445880548472328192" });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>)?.payload).toMatchObject({ postId: "1445880548472328192" });
    } finally {
      spy.mockRestore();
      enqueue.mockRestore();
    }
  });

  it("refuses a too long X comment before publishing, unless the instance would not send it", async () => {
    if (!TEST_DB) return;
    const { validateDeliveryRequest } = await import("./service");
    const request = { format: "text", media: [], caption: "hi", firstComment: "a".repeat(281) };
    await expect(validateDeliveryRequest(request, WS, "twitter")).rejects.toMatchObject({ status: 422, message: expect.stringContaining("shorten it by 1 character ") });
    await expect(validateDeliveryRequest({ ...request, firstComment: ` ${"a".repeat(280)} ` }, WS, "twitter")).resolves.toEqual([]);
    const gate = await import("@/lib/license/gate");
    try {
      await gate.clearLicense();
      await expect(validateDeliveryRequest(request, WS, "twitter")).resolves.toEqual([]);
    } finally { await licenseInstance(); }
  });

  it("redacts a token echoed in a provider error before persisting / emitting [PSA13]", async () => {
    if (!TEST_DB) return;
    const { postId } = await scenario();
    const editorialId = await linkEditorial(postId);
    const tt = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const spy = vi.spyOn(tt, "publish").mockRejectedValue(
      new errs.PermanentError("Graph 400 for https://x?access_token=EAABLEAKEDTOKEN999 — bad request"),
    );
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("failed");
      const row = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
      expect(row!.last_error).not.toContain("EAABLEAKEDTOKEN999");
      expect(row!.last_error).toContain("[REDACTED]");
      const ev = (await db.query.events.findMany({ where: eq(schema.events.subject_id, editorialId) })).find((e) => e.type === "post.failed");
      expect(JSON.stringify(ev!.payload)).not.toContain("EAABLEAKEDTOKEN999");
      expect(ev!.payload).toMatchObject({ workspaceId: WS, platform: "tiktok", status: "failed", reason: row!.last_error, error: row!.last_error });
    } finally {
      spy.mockRestore();
    }
  });
});

it("declines an existing scheduled delivery when publishing permission is missing", async () => {
  const { channelId, postId } = await scenario();
  await db.update(schema.channels).set({ platform: "facebook", metadata: { granted_scopes: ["pages_messaging"] } }).where(eq(schema.channels.id, channelId));
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await processPublish({ postId }, helpers);
  expect(await status(postId)).toBe("failed");
  expect(fetch).not.toHaveBeenCalled();
});

describe("TikTok delivery lifecycle", () => {
  const creator = { creator_nickname: "Creator", creator_avatar_url: "", privacy_level_options: ["SELF_ONLY"], comment_disabled: false, duet_disabled: false, stitch_disabled: false, max_video_post_duration_sec: 60 };
  async function direct() {
    const s = await scenario();
    const row = (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, s.postId) }))!;
    const payload = { ...row.payload as object, options: { publishMode: "direct", privacyLevel: "SELF_ONLY", disableComment: false } };
    await db.update(schema.deliveries).set({ payload }).where(eq(schema.deliveries.id, s.postId));
    await db.update(schema.media).set({ duration_sec: 30 }).where(eq(schema.media.workspace_id, WS));
    vi.stubEnv("TIKTOK_PULL_URL_PREFIX", "https://cdn/");
    return s;
  }
  function http(info = creator, final = "PROCESSING_DOWNLOAD") {
    const fn = vi.fn(async (url: unknown) => {
      if (String(url).includes("creator_info")) return Response.json({ data: info, error: { code: "ok" } });
      if (String(url).includes("status/fetch")) return Response.json({ data: { status: final, fail_reason: "duration_check_failed" }, error: { code: "ok" } });
      if (String(url).includes("video/init")) return Response.json({ data: { publish_id: "tt-publish-1" }, error: { code: "ok" } });
      throw new Error("Unexpected HTTP call");
    });
    vi.stubGlobal("fetch", fn);
    return fn;
  }
  it("stores the public TikTok video URL while retaining the recorded publish handle for polling", async () => {
    const { postId, channelId } = await direct();
    await linkEditorial(postId, "scheduled");
    await db.update(schema.channels).set({ username: "test_creator" }).where(eq(schema.channels.id, channelId));
    await db.update(schema.deliveries).set({ status: "processing", provider_handle: tiktokRecorded.providerHandle }).where(eq(schema.deliveries.id, postId));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(tiktokDocs.status.complete.body)));
    await processPublish({ postId }, helpers);
    expect(await db.query.posts.findFirst({ where: eq(schema.posts.delivery_id, postId) })).toMatchObject({
      published_url: "https://www.tiktok.com/@test_creator/video/7300000000000000000",
      platform_post_id: tiktokRecorded.providerHandle,
    });
    const { deliveryPostCard } = await import("@/lib/posts/preview");
    expect(await deliveryPostCard(WS, postId)).toMatchObject({ url: "https://www.tiktok.com/@test_creator/video/7300000000000000000" });
    await db.delete(schema.posts).where(eq(schema.posts.delivery_id, postId));
    expect(await deliveryPostCard(WS, postId)).toMatchObject({ url: "https://www.tiktok.com/@test_creator/video/7300000000000000000" });
  });
  it("requires verification after channel removal during TikTok processing", async () => {
    const { postId, channelId } = await direct();
    const calls = http();
    await processPublish({ postId }, helpers);
    expect(await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }))
      .toMatchObject({ status: "processing", provider_handle: "tt-publish-1" });
    const channel = eq(schema.channels.id, channelId);
    await db.update(schema.channels).set({ deleted_at: new Date() }).where(channel);
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("unknown");
    await db.update(schema.channels).set({ deleted_at: null }).where(channel);
    await processPublish({ postId }, helpers);
    expect(calls.mock.calls.filter(([url]) => String(url).includes("video/init"))).toHaveLength(1);
  });

  it("keeps accepted media processing, then records publication without another init", async () => {
    const { postId } = await direct();
    http();
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("processing");
    const processing = http(creator, "PROCESSING_DOWNLOAD");
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("processing");
    expect(processing).toHaveBeenCalledTimes(1);
    const calls = http(creator, "PUBLISH_COMPLETE");
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("sent");
    expect(calls).toHaveBeenCalledTimes(1);
    expect(String(calls.mock.calls[0]![0])).toContain("status/fetch");
  });
  it("completes an inbox delivery when TikTok reports SEND_TO_USER_INBOX", async () => {
    const { postId } = await scenario();
    await linkEditorial(postId, "scheduled");
    await db.update(schema.deliveries).set({ status: "processing", provider_handle: "inbox-publish-id" }).where(eq(schema.deliveries.id, postId));
    const fetch = vi.fn(async () => Response.json({ data: { status: "SEND_TO_USER_INBOX" }, error: { code: "ok" } }));
    vi.stubGlobal("fetch", fetch);
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("sent");
    const post = await db.query.posts.findFirst({ where: eq(schema.posts.delivery_id, postId) });
    expect(post).toMatchObject({ status: "published", platform_post_id: "inbox-publish-id" });
    await processPublish({ postId }, helpers);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("https://open.tiktokapis.com/v2/post/publish/status/fetch/", expect.objectContaining({ body: JSON.stringify({ publish_id: "inbox-publish-id" }) }));
  });
  it("records a final processing failure with its reason", async () => {
    const { postId } = await direct();
    http();
    await processPublish({ postId }, helpers);
    http(creator, "FAILED");
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("failed");
    expect((await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }))!.last_error).toContain("duration_check_failed");
  });
  it("holds changed interactions and emits a notification without init", async () => {
    const { postId } = await direct();
    const calls = http({ ...creator, comment_disabled: true });
    const alert = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert").mockResolvedValue();
    await processPublish({ postId }, helpers);
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ type: "delivery_held", workspaceId: WS, detail: expect.stringContaining(`/queue/${postId}/confirm`) }));
    alert.mockRestore();
    expect(await status(postId)).toBe("held");
    expect(calls).toHaveBeenCalledTimes(1);
    expect((await db.query.events.findMany({ where: eq(schema.events.type, "post.held") })).length).toBe(1);
  });
  it("always holds scheduled TikTok with the instance setting enabled", async () => {
    const { postId } = await direct();
    vi.stubEnv("TIKTOK_CONFIRM_AT_SEND", "true");
    http();
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("held");
  });
  it.each(["privacy", "duration", "cannot_post"])("holds %s changes until explicit confirmation", async (kind) => {
    const { postId, channelId } = await direct();
    const calls = http(kind === "privacy" ? { ...creator, privacy_level_options: ["PUBLIC_TO_EVERYONE"] } : kind === "duration" ? { ...creator, max_video_post_duration_sec: 10 } : creator);
    if (kind === "cannot_post") calls.mockImplementation(async () => Response.json({ error: { code: "spam_risk_too_many_posts" } }));
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("held");
    expect(calls).toHaveBeenCalledTimes(1);
    await drainChannel(channelId);
    expect(await status(postId)).toBe("held");
    const { rescheduleDelivery } = await import("./service");
    await expect(rescheduleDelivery(postId, WS, new Date(Date.now() + 60_000).toISOString())).rejects.toMatchObject({ status: 409 });
    http();
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("held");
  });
  it("valid confirmation queues exactly one send even with confirmation mode enabled", async () => {
    const { postId } = await direct();
    vi.stubEnv("TIKTOK_CONFIRM_AT_SEND", "true");
    http();
    await processPublish({ postId }, helpers);
    const { confirmTikTokDelivery } = await import("./tiktok-confirmation");
    const choices = { caption: "Confirmed caption", consent: true, disclosure: false, tiktokPublishMode: "direct", tiktokPrivacyLevel: "SELF_ONLY", tiktokDisableComment: true, tiktokDisableDuet: true, tiktokDisableStitch: true, tiktokBrandContentToggle: false, tiktokBrandOrganicToggle: false };
    await expect(confirmTikTokDelivery(postId, WS, "user", { ...choices, consent: false })).rejects.toMatchObject({ status: 422 });
    await expect(confirmTikTokDelivery(postId, WS, "user", { ...choices, tiktokPrivacyLevel: "PUBLIC_TO_EVERYONE" })).rejects.toMatchObject({ status: 422 });
    await expect(confirmTikTokDelivery(postId, "00000000-0000-0000-0000-000000000000", "user", choices)).rejects.toMatchObject({ status: 404 });
    await confirmTikTokDelivery(postId, WS, "user", choices);
    await expect(confirmTikTokDelivery(postId, WS, "user", choices)).rejects.toMatchObject({ status: 409 });
    expect(await status(postId)).toBe("scheduled");
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("processing");
    http(creator, "PUBLISH_COMPLETE");
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("sent");
  });
  it("retries status read failures without initializing another upload", async () => {
    const { postId } = await direct();
    http();
    await processPublish({ postId }, helpers);
    const calls = vi.fn(async (_url: unknown) => { throw new Error("offline"); });
    vi.stubGlobal("fetch", calls);
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("processing");
    expect(calls).toHaveBeenCalledTimes(1);
    expect(String(calls.mock.calls[0]?.[0])).not.toContain("init");
    http(creator, "PUBLISH_COMPLETE");
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("sent");
  });

  it("restores interrupted processing polls without another upload", async () => {
    const { postId } = await direct();
    http();
    await processPublish({ postId }, helpers);
    await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
    await db.update(schema.deliveries).set({ updated_at: new Date(Date.now() - 10 * 60_000) }).where(eq(schema.deliveries.id, postId));
    await stuckSendingSweep();
    expect(await publishJobByKey(`publish:${postId}`)).not.toBeNull();
    expect(await status(postId)).toBe("processing");
    const calls = http(creator, "PUBLISH_COMPLETE");
    await Promise.all([processPublish({ postId }, helpers), processPublish({ postId }, helpers)]);
    expect(await status(postId)).toBe("sent");
    expect(calls.mock.calls.every(([url]) => String(url).includes("status/fetch"))).toBe(true);
    expect((await db.query.events.findMany({ where: eq(schema.events.type, "post.published") })).length).toBe(1);
  });

  it("observes an instance confirmation change made after the worker cached settings", async () => {
    const { postId } = await direct();
    const config = await import("@/lib/settings/config");
    const { encryptString } = await import("@/lib/crypto");
    await config.setConfig("TIKTOK_CONFIRM_AT_SEND", "false");
    await config.getConfig("TIKTOK_CONFIRM_AT_SEND");
    await db.update(schema.instanceSettings).set({ value_encrypted: encryptString("true") }).where(eq(schema.instanceSettings.key, "TIKTOK_CONFIRM_AT_SEND"));
    try {
      http();
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("held");
    } finally { await config.clearConfig("TIKTOK_CONFIRM_AT_SEND"); }
  });
  it("defers a scheduled send when confirmation settings cannot be read", async () => {
    const { postId } = await direct();
    const config = await import("@/lib/settings/config");
    const read = vi.spyOn(config, "getConfig").mockRejectedValueOnce(new Error("unavailable"));
    const calls = http();
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("scheduled");
      expect(calls).not.toHaveBeenCalled();
      expect((await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }))!.last_error).toContain("settings unavailable");
    } finally { read.mockRestore(); }
  });


  // ── PROVFIX1: real provider code on recorded Graph responses (no provider mock) ───────────────
  // The handle PostStack stores must be what the first-comment job comments on AND what Facebook's
  // comment webhook reports as post_id, or per-post auto-replies never fire.
  describe("recorded Facebook publish → stored handle drives first comment and auto-reply (PROVFIX1)", () => {
    const cases = [
      ["reel", "reel", fbReelRec.exchanges, fbReelRec.providerHandle, fbReelRec.commentWebhook],
      ["video", "feed_post", [...fbVideoRec.exchanges, fbVideoRec.postIdLookup], fbVideoRec.derivedHandle, fbVideoRec.commentWebhook],
      ["photo", "feed_post", fbPhotoRec.exchanges, fbPhotoRec.providerHandle, fbPhotoRec.commentWebhook],
    ] as const;

    it.each(cases)("%s", async (kind, format, exchanges, handle, webhook) => {
      if (!TEST_DB) return;
      const page = pageOf((exchanges as readonly RecordedExchange[])[0]!.url);
      const [c] = await db.insert(schema.channels).values({
        workspace_id: WS, platform: "facebook", platform_id: page, connection_mode: "derived", status: "active",
        token_encrypted: encryptTokens({ access_token: "T" }), webhook_secret: "wh", default_first_comment: "Link 👇",
      }).returning();
      const [m] = await db.insert(schema.media).values({ workspace_id: WS, checksum: `c${Math.random()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: kind === "photo" ? "image" : "video" }).returning();
      const [d] = await db.insert(schema.deliveries).values({
        workspace_id: WS, channel_id: c!.id, format, status: "scheduled", scheduled_at: sql`now()`, run_at: sql`now()`,
        payload: { format, media: [{ mediaId: m!.id }], caption: "hi", options: { mediaKind: kind === "photo" ? "image" : "video" } },
      }).returning();
      await db.insert(schema.posts).values({
        workspace_id: WS, platform: "facebook", delivery_id: d!.id, status: "scheduled",
        auto_reply: { keywords: [{ value: "link", matchType: "contains" }], dmText: "Here you go!", replyMode: "dm" },
      });
      replayFetch([...(exchanges as readonly RecordedExchange[])]);
      const enqueue = await spyFirstCommentEnqueue();
      try {
        await processPublish({ postId: d!.id }, helpers);
        expect(await status(d!.id)).toBe("sent");
        const row = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, d!.id) });
        expect(row!.provider_handle).toBe(handle);
        expect(row!.provider_handle).toBe(webhook.value.post_id);
        expect((firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>)?.payload as { postId: string }).postId).toBe(handle);
        const rule = await db.query.autoReplyRules.findFirst({ where: eq(schema.autoReplyRules.workspace_id, WS) });
        const comment = { text: "link please", eventType: "comment" as const, postId: webhook.value.post_id };
        expect(matchRule(rule as unknown as RuleCandidate, comment)).toBe(true);
      } finally {
        enqueue.mockRestore();
      }
    });

    it("a private YouTube upload gets no first-comment job (YouTube answered 403 to it live)", async () => {
      if (!TEST_DB) return;
      const [c] = await db.insert(schema.channels).values({
        workspace_id: WS, platform: "youtube", platform_id: `UC-${Math.random()}`, connection_mode: "oauth", status: "active",
        token_encrypted: encryptTokens({ access_token: "T", refresh_token: "R" }), webhook_secret: "wh", default_first_comment: "Link 👇",
      }).returning();
      const [m] = await db.insert(schema.media).values({ workspace_id: WS, checksum: `c${Math.random()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: "video", duration_sec: 6, width: 1080, height: 1920 }).returning();
      const [d] = await db.insert(schema.deliveries).values({
        workspace_id: WS, channel_id: c!.id, format: "short", status: "scheduled", scheduled_at: sql`now()`, run_at: sql`now()`,
        payload: { format: "short", media: [{ mediaId: m!.id }], title: "t", options: { privacyStatus: "private" } },
      }).returning();
      const enqueue = await spyFirstCommentEnqueue();
      const spy = vi.spyOn((await import("@/lib/providers/youtube")).youtubeProvider, "publish").mockResolvedValue({ providerHandle: ytPrivateRec.providerHandle });
      try {
        await processPublish({ postId: d!.id }, helpers);
        expect(await status(d!.id)).toBe("sent");
        expect(firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>)).toBeNull();
      } finally {
        spy.mockRestore();
        enqueue.mockRestore();
      }
    });
  });
});

describe.skipIf(!TEST_DB)("stored article requests", () => {
  it("retains a legacy article as failed with a readable source URL error", async () => {
    const { channelId, postId } = await scenario();
    await db.update(schema.channels).set({ platform: "linkedin" }).where(eq(schema.channels.id, channelId));
    await db.update(schema.deliveries).set({ format: "article", payload: { format: "article", title: "Legacy article", media: [] } }).where(eq(schema.deliveries.id, postId));
    const editorialId = await linkEditorial(postId, "scheduled", { platform: "linkedin" });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await processPublish({ postId }, helpers);
    const row = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
    expect(row?.status).toBe("failed");
    expect(row?.last_error).toContain("articleUrl");
    expect((await db.query.posts.findFirst({ where: eq(schema.posts.id, editorialId) }))?.status).toBe("failed");
    expect(fetch).not.toHaveBeenCalled();
  });
});


describe("provider HTTP failure outcomes", () => {
  it.each(["permission", "payment"] as const)("%s fails delivery without changing channel auth", async (reason) => {
    const { postId, channelId } = await scenario();
    const provider = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const error = reason === "permission" ? new errs.PermissionError("permission required: video.publish") : new errs.PaymentRequiredError("X payment/credits required");
    const spy = vi.spyOn(provider, "publish").mockRejectedValue(error);
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("failed");
      const channel = await db.query.channels.findFirst({ where: eq(schema.channels.id, channelId) });
      expect(channel!.status).toBe("active");
      const delivery = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) });
      expect(delivery!.last_error).toContain(error.message);
    } finally { spy.mockRestore(); }
  });

  it("a rate-limited final call is reconciled without a second publish", async () => {
    const { postId } = await scenario();
    const provider = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const spy = vi.spyOn(provider, "publish").mockRejectedValue(new errs.RateLimitedError("provider rate limit", 300, "commit_uncertain"));
    try {
      await expect(processPublish({ postId }, helpers)).rejects.toThrow();
      expect(await status(postId)).toBe("sending");
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("unknown");
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });
});

describe("YouTube retry delay", () => {
  it("keeps the saved upload session and provider delay", async () => {
    const { postId, channelId } = await scenario();
    await db.update(schema.channels).set({ platform: "youtube" }).where(eq(schema.channels.id, channelId));
    const provider = (await import("@/lib/providers/youtube")).youtubeProvider;
    const session = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=example";
    const spy = vi.spyOn(provider, "publish").mockImplementationOnce(async ({ saveUploadSession }) => {
      await saveUploadSession!(session);
      throw new errs.RateLimitedError("upstream unavailable", 360, "commit_uncertain");
    });
    try {
      const before = Date.now();
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("processing");
      const job = await publishJobByKey(`publish:${postId}`);
      expect(new Date(job!.run_at).getTime()).toBeGreaterThanOrEqual(before + 360_000);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });
});

describe("provider status retry delay", () => {
  it("honors Retry-After while polling without publishing again", async () => {
    const { postId } = await scenario();
    await db.update(schema.deliveries).set({ status: "processing", provider_handle: "existing-upload" }).where(eq(schema.deliveries.id, postId));
    const provider = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const poll = vi.spyOn(provider, "publishStatus").mockRejectedValue(new errs.RateLimitedError("wait", 300));
    const publish = vi.spyOn(provider, "publish");
    try {
      const before = Date.now();
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("processing");
      const job = await publishJobByKey(`publish:${postId}`);
      expect(new Date(job!.run_at).getTime()).toBeGreaterThanOrEqual(before + 300_000);
      expect(publish).not.toHaveBeenCalled();
    } finally { poll.mockRestore(); publish.mockRestore(); }
  });
});

describe("Telegram publishing", () => {
  async function tgScenario(payload: Record<string, unknown>, mediaKinds: ("image" | "video")[] = []) {
    const [c] = await db.insert(schema.channels).values({
      workspace_id: WS, platform: "telegram", platform_id: "777000111", connection_mode: "manual_token",
      token_encrypted: encryptTokens({ access_token: "123:SECRET" }), webhook_secret: "wh", publish_target: "@acme_news",
    }).returning();
    const media = [];
    for (const kind of mediaKinds) {
      const [m] = await db.insert(schema.media).values({ workspace_id: WS, checksum: `c${Math.random()}`, storage_key: "k", url: `https://cdn.example/${Math.random()}.${kind === "video" ? "mp4" : "jpg"}`, kind }).returning();
      media.push({ mediaId: m!.id });
    }
    const request = { ...payload, media };
    const [p] = await db.insert(schema.deliveries).values({
      workspace_id: WS, channel_id: c!.id, format: String(payload.format), status: "scheduled", payload: request, scheduled_at: sql`now()`, run_at: sql`now()`,
    }).returning();
    return p!.id;
  }
  const row = (id: string) => db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, id) });
  const stubTelegram = (reply: () => Response) => {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ method: String(url).split("/").pop()!, body: JSON.parse(String(init?.body)) });
      return reply();
    }));
    return calls;
  };

  it("an album goes out as one sendMediaGroup and is recorded sent with its message ids and public link", async () => {
    if (!TEST_DB) return;
    const id = await tgScenario({ format: "carousel", caption: "album" }, ["image", "video"]);
    const calls = stubTelegram(() => Response.json({ ok: true, result: [{ message_id: 201 }, { message_id: 202 }] }));
    await processPublish({ postId: id }, helpers);
    expect(calls.map((c) => c.method)).toEqual(["sendMediaGroup"]);
    expect(calls[0]!.body).toMatchObject({ chat_id: "@acme_news", media: [{ type: "photo", caption: "album" }, { type: "video" }] });
    expect(await row(id)).toMatchObject({ status: "sent", provider_handle: "201,202", payload: expect.objectContaining({ _publishedUrl: "https://t.me/acme_news/201" }) });
  });

  it("flood control (429) re-schedules after retry_after and publishes exactly once afterwards", async () => {
    if (!TEST_DB) return;
    const id = await tgScenario({ format: "text", caption: "hello" });
    stubTelegram(() => Response.json({ ok: false, error_code: 429, description: "Too Many Requests: retry after 90", parameters: { retry_after: 90 } }, { status: 429 }));
    const t0 = Date.now();
    await processPublish({ postId: id }, helpers);
    expect((await row(id))?.status).toBe("scheduled");
    expect(new Date((await publishJobByKey(`publish:${id}`))!.run_at).getTime()).toBeGreaterThan(t0 + 80_000);
    const calls = stubTelegram(() => Response.json({ ok: true, result: { message_id: 7 } }));
    await processPublish({ postId: id }, helpers);
    expect(calls).toHaveLength(1);
    expect((await row(id))?.status).toBe("sent");
  });

  it("a bot without rights fails the delivery permanently with the fix hint, without retry", async () => {
    if (!TEST_DB) return;
    const id = await tgScenario({ format: "text", caption: "hello" });
    stubTelegram(() => Response.json({ ok: false, error_code: 403, description: "Forbidden: bot is not a member of the channel chat" }, { status: 403 }));
    await processPublish({ postId: id }, helpers);
    expect(await row(id)).toMatchObject({ status: "failed", last_error: expect.stringContaining("Add the bot as an administrator") });
  });
});

describe("Threads durable publication", () => {
  async function threadsScenario() {
    const ids = await scenario();
    await db.update(schema.channels).set({ platform: "threads" }).where(eq(schema.channels.id, ids.channelId));
    const [editorial] = await db.insert(schema.posts).values({ workspace_id: WS, platform: "threads", delivery_id: ids.postId, status: "planned" }).returning();
    return { ...ids, editorialId: editorial!.id };
  }
  function threadsHttp(status = "FINISHED", timeout = false) {
    let id = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("threads_publish")) {
        if (timeout) throw new Error("publish timeout");
        return Response.json({ id: "threads-published" });
      }
      if (init?.method === "POST") return Response.json({ id: `container-${++id}` });
      return Response.json({ status, ...(status === "ERROR" ? { error_message: "FAILED_DOWNLOADING_VIDEO" } : {}) });
    });
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  }
  it("persists processing, waits, finalizes once and records the public id", async () => {
    const { postId, editorialId } = await threadsScenario();
    let fetcher = threadsHttp("IN_PROGRESS");
    await processPublish({ postId }, helpers);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await status(postId)).toBe("processing");
    await processPublish({ postId }, helpers); // create
    await processPublish({ postId }, helpers); // not ready
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect((await db.query.posts.findFirst({ where: eq(schema.posts.id, editorialId) }))!.status).toBe("publishing");
    expect(await publishJobByKey(`publish:${postId}`)).toBeTruthy();
    fetcher = threadsHttp();
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(await status(postId)).toBe("sent");
    expect(await db.query.posts.findFirst({ where: eq(schema.posts.id, editorialId) })).toMatchObject({ status: "published", platform_post_id: "threads-published" });
  });
  it("checks an uncertain publish without creating or publishing again", async () => {
    const { postId } = await threadsScenario();
    threadsHttp();
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    threadsHttp("FINISHED", true);
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("processing");
    let fetcher = threadsHttp();
    await processPublish({ postId }, helpers);
    expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    fetcher = threadsHttp("PUBLISHED");
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("sent");
    expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    expect((await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }))!.provider_handle).toBe("container-1");
  });
  it("skips the first comment and says why when the post id stays unknown", async () => {
    const { postId } = await threadsScenario();
    await db.update(schema.deliveries).set({ payload: { format: "text", media: [], caption: "hi", firstComment: "Link" } }).where(eq(schema.deliveries.id, postId));
    const enqueue = await spyFirstCommentEnqueue();
    try {
      threadsHttp();
      await processPublish({ postId }, helpers);
      await processPublish({ postId }, helpers);
      threadsHttp("FINISHED", true); // the publish answer is lost
      await processPublish({ postId }, helpers);
      threadsHttp("PUBLISHED");
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("sent");
      expect(firstCommentCall(enqueue as unknown as ReturnType<typeof vi.fn>)).toBeNull();
      const { withPostDeliveries } = await import("@/lib/content/post-delivery");
      const [read] = await withPostDeliveries([{ delivery_id: postId }], WS);
      expect(read!.delivery!.firstComment).toMatchObject({ status: "not_attempted", reason: "post_id_unknown" });
    } finally { enqueue.mockRestore(); }
  });
  it("records the container error on both delivery and editorial post", async () => {
    const { postId, editorialId } = await threadsScenario();
    threadsHttp("ERROR");
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    expect(await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) })).toMatchObject({ status: "failed", last_error: expect.stringContaining("FAILED_DOWNLOADING_VIDEO") });
    expect((await db.query.posts.findFirst({ where: eq(schema.posts.id, editorialId) }))!.status).toBe("failed");
  });
});

describe("problem alert for a failed post", () => {
  beforeEach(() => {
    alertPost.mockClear();
    vi.stubEnv("CHANNEL_ALERT_WEBHOOK_URL", "https://hooks.example.com/alert");
  });

  const alerts = () => alertPost.mock.calls.map(([, init]) => JSON.parse(String(init.body)) as Record<string, unknown>);
  const failedEvents = async () => (await db.query.events.findMany({ where: eq(schema.events.workspace_id, WS) })).filter(e => e.type === "post.failed");
  async function rejectPublish(message: string) {
    const { tiktokProvider } = await import("@/lib/providers/tiktok");
    return vi.spyOn(tiktokProvider, "publish").mockRejectedValue(new errs.PermanentError(message));
  }

  it.each(["held", "failed"])("keeps a cancellation before the %s transition", async target => {
    const { cancelPendingDelivery } = await import("./service");
    const { postId, channelId } = await scenario("disabled");
    if (target === "failed") {
      await db.update(schema.channels).set({ deleted_at: new Date() }).where(eq(schema.channels.id, channelId));
    }
    const original = db.query.channels.findFirst.bind(db.query.channels);
    const lookup = vi.spyOn(db.query.channels, "findFirst").mockImplementationOnce((...args) => {
      const query = original(...args);
      const execute = query.execute.bind(query);
      query.execute = async () => {
        const channel = await execute();
        expect(await db.transaction(tx => cancelPendingDelivery(postId, WS, tx))).toBe(true);
        return channel;
      };
      return query;
    });
    try {
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("canceled");
      expect(alerts()).toEqual([]);
      expect(await db.query.events.findMany({ where: eq(schema.events.workspace_id, WS) })).toEqual([]);
    } finally { lookup.mockRestore(); }
  });

  const HOUR = 60 * 60_000;
  const unreachable = "The platform could not be reached. We will try again automatically.";
  async function failBeforePublication(postId: string, attempts: number, ageMs: number) {
    await db.update(schema.deliveries).set({ status: "scheduled", attempts, scheduled_at: new Date(Date.now() - ageMs) })
      .where(eq(schema.deliveries.id, postId));
    const provider = (await import("@/lib/providers/tiktok")).tiktokProvider;
    const spy = vi.spyOn(provider, "publish").mockRejectedValue(new errs.TransientError(unreachable, "pre_commit"));
    try { await processPublish({ postId }, helpers); } finally { spy.mockRestore(); }
    return (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }))!;
  }

  it.each([["9 attempts over 25 h", 8, 25], ["10 attempts over 23 h", 9, 23]])("keeps retrying before publication after %s", async (_name, before, hours) => {
    const { postId } = await scenario();
    expect(await failBeforePublication(postId, before, hours * HOUR)).toMatchObject({ status: "scheduled", last_error: unreachable });
    expect(alerts()).toEqual([]);
  });

  it("gives up after 10 attempts over 24 h with the last reason and one alert", async () => {
    const { postId } = await scenario();
    const row = await failBeforePublication(postId, 9, 24 * HOUR);
    expect(row).toMatchObject({ status: "failed", attempts: 10, last_error: "The platform could not be reached." });
    await processPublish({ postId }, helpers);
    expect(await failedEvents()).toHaveLength(1);
    expect(alerts()).toEqual([expect.objectContaining({ type: "delivery_failed", detail: "The platform could not be reached." })]);
  });

  it("counts a new series of attempts after Retry", async () => {
    const { retryPost } = await import("./service");
    const { postId } = await scenario();
    await failBeforePublication(postId, 9, 25 * HOUR);
    const retried = await retryPost(postId, WS);
    expect(retried.attempts).toBe(10);
    expect(await failBeforePublication(postId, 10, 25 * HOUR)).toMatchObject({ status: "scheduled", attempts: 11 });
    expect(await failBeforePublication(postId, 19, 25 * HOUR)).toMatchObject({ status: "failed", attempts: 20 });
  });

  it("alerts once when the channel was removed, naming that channel", async () => {
    const { postId, channelId } = await scenario();
    await db.update(schema.channels).set({ deleted_at: new Date(), display_name: "Shop" }).where(eq(schema.channels.id, channelId));
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("failed");
    expect(await failedEvents()).toHaveLength(1);
    expect(alerts()).toEqual([expect.objectContaining({ type: "delivery_failed", workspace_id: WS, channel_id: channelId, platform: "tiktok", display_name: "Shop", detail: "channel or provider unavailable" })]);
  });

  it("alerts once on a platform rejection, with the reason redacted", async () => {
    const { postId } = await scenario();
    const publish = await rejectPublish("rejected access_token=abcdef1234567890SECRET");
    await processPublish({ postId }, helpers);
    publish.mockRestore();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toMatchObject({ type: "delivery_failed" });
    expect(alerts()[0]!.detail).toContain("rejected");
    expect(alerts()[0]!.detail).not.toContain("abcdef1234567890SECRET");
  });

  it("sends one alert for two failed posts on the same channel within the throttle window", async () => {
    const { postId, channelId } = await scenario();
    const first = (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }))!;
    const [second] = await db.insert(schema.deliveries).values({ workspace_id: WS, channel_id: channelId, format: "video", payload: first.payload, scheduled_at: sql`now()` }).returning();
    const publish = await rejectPublish("rejected");
    await processPublish({ postId }, helpers);
    await processPublish({ postId: second!.id }, helpers);
    publish.mockRestore();
    expect(await failedEvents()).toHaveLength(2);
    expect(alerts()).toHaveLength(1);
  });

  it("sends only delivery_held for a held post", async () => {
    const { postId } = await scenario("needs_reauth");
    await processPublish({ postId }, helpers);
    expect(alerts().map(a => a.type)).toEqual(["delivery_held"]);
  });

  it("does not alert before a retry", async () => {
    const { postId } = await scenario();
    const { tiktokProvider } = await import("@/lib/providers/tiktok");
    const publish = vi.spyOn(tiktokProvider, "publish").mockRejectedValue(new errs.TransientError("busy", "pre_commit"));
    await processPublish({ postId }, helpers);
    publish.mockRestore();
    expect(await status(postId)).toBe("scheduled");
    expect(alerts()).toEqual([]);
  });

  it("still fails the post and emits post.failed when the alert receiver is unreachable", async () => {
    const { postId } = await scenario();
    alertPost.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const publish = await rejectPublish("rejected");
    await processPublish({ postId }, helpers);
    publish.mockRestore();
    expect(alertPost).toHaveBeenCalledTimes(1);
    expect(await status(postId)).toBe("failed");
    expect(await failedEvents()).toHaveLength(1);
  });
});

describe("deleting a post stops its delivery", () => {
  const delivery = async (id: string) => (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, id) }))!;
  const setup = async (status: "scheduled" | "held" | "failed" | "unknown" | "sending" | "processing" | "sent" = "scheduled") => {
    const { postId: deliveryId } = await scenario();
    await db.update(schema.deliveries).set({ status }).where(eq(schema.deliveries.id, deliveryId));
    return { deliveryId, postId: await linkEditorial(deliveryId) };
  };
  const remove = async (postId: string, ws = WS) => (await import("@/lib/content/service")).deletePost(postId, ws);
  const spyPublish = async () => vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish").mockResolvedValue({ providerHandle: "h" });
  const postRow = (id: string) => db.query.posts.findFirst({ where: eq(schema.posts.id, id) });

  it("a deleted scheduled post is never sent", async () => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup();
    const publish = await spyPublish();
    expect(await remove(postId)).toBe(true);
    await processPublish({ postId: deliveryId }, helpers);
    expect(publish).not.toHaveBeenCalled();
    expect((await delivery(deliveryId)).status).toBe("canceled");
    publish.mockRestore();
  });

  it.each(["held", "failed", "unknown"] as const)("cancels a %s delivery and frees its file", async (from) => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup(from);
    const mediaId = ((await delivery(deliveryId)).payload as { media: { mediaId: string }[] }).media[0]!.mediaId;
    expect(await remove(postId)).toBe(true);
    expect((await delivery(deliveryId)).status).toBe("canceled");
    const { deleteMedia } = await import("@/lib/media/service");
    await deleteMedia(mediaId, { storage: { delete: async () => {}, publicUrl: (k: string) => k } as never }, WS);
  });

  it.each(["sending", "processing"] as const)("refuses while the delivery is %s and changes nothing", async (from) => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup(from);
    const before = [await postRow(postId), await delivery(deliveryId)];
    await expect(remove(postId)).rejects.toMatchObject({ status: 409, message: "This post is being published. Try again when it finishes." });
    expect([await postRow(postId), await delivery(deliveryId)]).toEqual(before);
  });

  it("leaves a sent delivery as it is", async () => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup("sent");
    const before = await delivery(deliveryId);
    expect(await remove(postId)).toBe(true);
    expect(await delivery(deliveryId)).toEqual(before);
  });

  it("keeps a delivery another post still uses, and cancels it with the last one", async () => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup();
    const other = await linkEditorial(deliveryId);
    expect(await remove(postId)).toBe(true);
    expect((await delivery(deliveryId)).status).toBe("scheduled");
    expect(await remove(other)).toBe(true);
    expect((await delivery(deliveryId)).status).toBe("canceled");
  });

  it("cancels when both posts of a delivery are deleted at once", async () => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup();
    const other = await linkEditorial(deliveryId);
    expect(await Promise.all([remove(postId), remove(other)])).toEqual([true, true]);
    expect((await delivery(deliveryId)).status).toBe("canceled");
  });

  it("another workspace gets nothing and changes nothing", async () => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup();
    const foreign = await seedWorkspace(db, schema, { slug: `pub-foreign-${Date.now()}` });
    expect(await remove(postId, foreign)).toBe(false);
    expect(await postRow(postId)).toBeDefined();
    expect((await delivery(deliveryId)).status).toBe("scheduled");
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, foreign));
  });

  it("a refusal for pending rule approvals also keeps the delivery", async () => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup();
    const [rule] = await db.insert(schema.autoReplyRules).values({
      workspace_id: WS, name: "needs approval", trigger_type: "comment_keyword", is_active: true,
      trigger_config: {}, response_type: "text", response_config: { text: "x" },
    }).returning();
    await db.update(schema.posts).set({ auto_reply: { ruleId: rule!.id, status: "active" } }).where(eq(schema.posts.id, postId));
    const channelId = (await delivery(deliveryId)).channel_id;
    const [contact] = await db.insert(schema.contacts).values({ workspace_id: WS }).returning();
    const [conversation] = await db.insert(schema.conversations).values({ workspace_id: WS, channel_id: channelId, contact_id: contact!.id, platform: "tiktok" }).returning();
    await db.insert(schema.pendingApprovals).values({ workspace_id: WS, rule_id: rule!.id, conversation_id: conversation!.id, contact_id: contact!.id, channel_id: channelId, recipient_platform_id: "r1", proposed_content: "Thanks!" });
    try {
      await expect(remove(postId)).rejects.toMatchObject({ status: 409 });
      expect(await postRow(postId)).toBeDefined();
      expect((await delivery(deliveryId)).status).toBe("scheduled");
    } finally {
      await db.delete(schema.pendingApprovals).where(eq(schema.pendingApprovals.workspace_id, WS));
      await db.delete(schema.conversations).where(eq(schema.conversations.workspace_id, WS));
      await db.delete(schema.contacts).where(eq(schema.contacts.workspace_id, WS));
    }
  });

  it("a delete that holds the delivery while the worker claims it leaves nothing to send", async () => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup();
    const publish = await spyPublish();
    const waiting = async (n: number) => vi.waitFor(async () => {
      const r = await db.execute(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      expect((r.rows[0] as { n: number }).n).toBeGreaterThanOrEqual(n);
    }, { timeout: 3000 });
    let deleting!: Promise<boolean>;
    let sending!: Promise<void>;
    // Hold the delivery row so both queue on it, the delete first.
    await db.transaction(async (tx) => {
      await tx.select().from(schema.deliveries).where(eq(schema.deliveries.id, deliveryId)).for("update");
      deleting = remove(postId);
      await waiting(1).catch(() => {});
      sending = processPublish({ postId: deliveryId }, helpers);
      await waiting(2).catch(() => {});
    });
    expect(await deleting).toBe(true);
    await sending;
    expect(publish).not.toHaveBeenCalled();
    expect((await delivery(deliveryId)).status).toBe("canceled");
    publish.mockRestore();
  });

  it("refuses a delete that arrives after the worker took the delivery", async () => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await setup();
    let taken!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => { taken = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const publish = await spyPublish();
    publish.mockImplementation(async () => { taken(); await gate; return { providerHandle: "h" }; });
    const sending = processPublish({ postId: deliveryId }, helpers);
    try {
      await entered;
      await expect(remove(postId)).rejects.toMatchObject({ status: 409 });
    } finally {
      release();
      await sending;
      publish.mockRestore();
    }
    expect((await delivery(deliveryId)).status).toBe("sent");
  });
});

describe("publish worker and a PDF that was still downloading when scheduled", () => {
  it.each([
    ["linkedin", "image", 'This is a PDF. Set contentType to "document".'],
    ["tiktok", "video", "A PDF works only on LinkedIn."],
  ])("fails on %s without calling the provider", async (platform, format, message) => {
    if (!TEST_DB) return;
    const { postId, channelId } = await scenario();
    const publish = vi.fn();
    await db.update(schema.channels).set({ platform: platform as "linkedin" }).where(eq(schema.channels.id, channelId));
    await db.update(schema.media).set({ kind: "document" }).where(eq(schema.media.workspace_id, WS));
    await db.update(schema.deliveries).set({ format, payload: sql`jsonb_set(payload, '{format}', to_jsonb(${format}::text))` }).where(eq(schema.deliveries.id, postId));
    vi.stubGlobal("fetch", publish);
    await processPublish({ postId }, helpers);
    expect(await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) })).toMatchObject({ status: "failed", last_error: expect.stringContaining(message) });
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("an old job for an unconfirmed publication", () => {
  it("leaves it unconfirmed through a channel pause, resume and drain", async () => {
    if (!TEST_DB) return;
    const publish = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish").mockResolvedValue({ providerHandle: "second" });
    const { channelId, postId } = await scenario("paused");
    await db.update(schema.deliveries).set({ status: "unknown" }).where(eq(schema.deliveries.id, postId));
    await processPublish({ postId }, helpers);
    await db.update(schema.channels).set({ status: "active" }).where(eq(schema.channels.id, channelId));
    await drainChannel(channelId);
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("unknown");
    expect(publish).not.toHaveBeenCalled();
    publish.mockRestore();
  });
});

describe("TikTok through Zernio", () => {
  async function zernioScenario() {
    const ids = await scenario();
    await db.update(schema.channels).set({
      connection_mode: "manual_token", platform_id: zernioDocs.account.id, metadata: { via: "zernio" },
      token_encrypted: encryptTokens({ access_token: "zk_worker_key", zernio_account_id: zernioDocs.account.id }),
    }).where(eq(schema.channels.id, ids.channelId));
    await db.update(schema.deliveries).set({ format: "video", payload: { format: "video", media: [], caption: "One", options: { publishMode: "inbox" } } }).where(eq(schema.deliveries.id, ids.postId));
    return ids;
  }
  /** Lists accepted posts and remembers a key for 24 hours, like Zernio does. */
  function zernio(state: () => unknown = () => zernioDocs.published) {
    const posts: { id: string; externalId: string }[] = [], keys: string[] = [], bodies: string[] = [];
    const known = new Map<string, { id: string; at: number }>();
    const api = { posts, keys, bodies, later: 0,
      /** How the next post request fails: before or after Zernio keeps the post. */
      fail: undefined as "drop" | "5xx" | undefined,
      list: 200,
      /** Accepted posts missing from the list for now, rows listed besides them, and an answer for the account's limits. */
      hidden: false, extra: [] as { id: string; accountId: string }[], limits: undefined as (() => Response) | undefined,
      detail: undefined as object | undefined };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.includes("/publishing-limits")) return api.limits ? api.limits() : Response.json(zernioDocs.limits);
      const query = new URL(url).searchParams.get("externalId");
      if (init.method !== "POST") {
        if (query === null) return Response.json(api.detail ?? state());
        const listed = [...api.extra.map((p) => ({ ...p, externalId: query })), ...(api.hidden ? [] : posts.filter((p) => p.externalId === query).map((p) => ({ ...p, accountId: zernioDocs.account.id })))]
          .map(({ accountId, ...p }) => ({ ...p, platforms: [{ platform: "tiktok", accountId, status: "published" }] }));
        return Response.json({ data: listed, pagination: { nextCursor: null, hasMore: false } }, { status: api.list });
      }
      const key = new Headers(init.headers).get("idempotency-key")!;
      keys.push(key); bodies.push(String(init.body));
      const fail = api.fail;
      api.fail = undefined;
      if (fail === "5xx") return Response.json({}, { status: 503 });
      const now = Date.now() + api.later;
      let hit = known.get(key);
      if (!hit || now - hit.at > 86_400_000) {
        hit = { id: `post-${posts.length + 1}`, at: now };
        known.set(key, hit);
        posts.push({ id: hit.id, externalId: JSON.parse(String(init.body)).externalId });
      }
      if (fail === "drop") throw new Error("socket hang up");
      return Response.json({ ...zernioDocs.created, id: hit.id }, { status: 202 });
    }));
    return api;
  }
  const row = async (id: string) => (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, id) }))!;

  it("binds the post's auto-reply while TikTok is still processing, so early comments reach it", async () => {
    if (!TEST_DB) return;
    const { postId } = await zernioScenario();
    await db.insert(schema.posts).values({ workspace_id: WS, platform: "tiktok", status: "scheduled", delivery_id: postId,
      auto_reply: { keywords: [{ value: "link", matchType: "contains" }], dmText: "Here", commentReplyText: "Here", replyMode: "comment" } });
    zernio(() => zernioDocs.deferred);
    await processPublish({ postId }, helpers);
    const rules = () => db.query.autoReplyRules.findMany({ where: eq(schema.autoReplyRules.workspace_id, WS) });
    expect((await rules()).map((r) => (r.trigger_config as { post_id: string }).post_id)).toEqual(["post-1"]);
    await db.update(schema.autoReplyRules).set({ is_active: false }).where(eq(schema.autoReplyRules.workspace_id, WS));
    zernio(() => zernioDocs.published);
    await processPublish({ postId }, helpers);
    expect((await rules()).map((r) => r.is_active)).toEqual([false]); // switched off meanwhile: stays off
  });

  async function refusesChanges(postId: string) {
    const { cancelDelivery, rescheduleDelivery } = await import("./service");
    const { patchPost } = await import("@/lib/content/service");
    await expect(cancelDelivery(postId, WS)).rejects.toThrow(/not cancelable/);
    await expect(rescheduleDelivery(postId, WS, new Date(Date.now() + 3_600_000).toISOString())).rejects.toThrow(/already publishing/);
    const linked = (await db.query.posts.findFirst({ where: eq(schema.posts.delivery_id, postId) }))!;
    await expect(patchPost(linked.id, WS, { description: "Two" })).rejects.toThrow(/already publishing/);
  }
  const lastAttempt = { ...helpers, job: { attempts: 10, max_attempts: 10 } } as unknown as JobHelpers;

  it("finds the post it already sent after a dropped answer, and refuses changes meanwhile", async () => {
    if (!TEST_DB) return;
    const { postId } = await zernioScenario();
    await db.insert(schema.posts).values({ workspace_id: WS, platform: "tiktok", status: "scheduled", delivery_id: postId });
    const api = zernio();
    api.fail = "drop";
    await expect(processPublish({ postId }, helpers)).rejects.toThrow(/did not confirm/);
    expect((await row(postId)).status).toBe("sending");
    await refusesChanges(postId);
    await processPublish({ postId }, helpers);
    expect((await row(postId))).toMatchObject({ status: "processing", provider_handle: "post-1" });
    await processPublish({ postId }, helpers);
    expect((await row(postId))).toMatchObject({ status: "sent", payload: expect.objectContaining({ _publishedUrl: zernioDocs.published.platforms[0]!.platformPostUrl }) });
    expect(api.keys).toHaveLength(1);
  });
  it("sends again with the same key and body when a 5xx left nothing behind", async () => {
    if (!TEST_DB) return;
    const { postId } = await zernioScenario();
    const api = zernio();
    api.fail = "5xx";
    await expect(processPublish({ postId }, helpers)).rejects.toThrow(/did not confirm/);
    expect((await row(postId)).status).toBe("sending");
    await processPublish({ postId }, helpers);
    expect((await row(postId))).toMatchObject({ status: "processing", provider_handle: "post-1" });
    expect(api.posts).toHaveLength(1);
    expect(api.keys).toEqual([postId, postId]);
    expect(api.bodies[0]).toBe(api.bodies[1]);
  });
  it("sends a refused post edited after Retry as a new one", async () => {
    if (!TEST_DB) return;
    const { postId } = await zernioScenario();
    const [linked] = await db.insert(schema.posts).values({ workspace_id: WS, platform: "tiktok", status: "failed", delivery_id: postId, description: "One",
      video_url: "https://cdn.example.com/v.mp4", tiktok_publish_mode: "inbox" }).returning();
    const api = zernio();
    const [video] = await db.insert(schema.media).values({ workspace_id: WS, url: "https://cdn.example.com/v.mp4", kind: "video", mime: "video/mp4", status: "ready", checksum: "y".repeat(64), size: 1, storage_key: "y" }).returning();
    await db.update(schema.deliveries).set({ status: "failed", attempts: 1, payload: { format: "video", media: [{ mediaId: video!.id }], caption: "One", options: { publishMode: "inbox" } } }).where(eq(schema.deliveries.id, postId));
    const { retryPost, rescheduleDelivery } = await import("./service");
    const { patchPost } = await import("@/lib/content/service");
    await retryPost(postId, WS);
    await rescheduleDelivery(postId, WS, new Date(Date.now() + 3_600_000).toISOString());
    await patchPost(linked!.id, WS, { description: "Two" });
    await db.update(schema.deliveries).set({ scheduled_at: new Date(Date.now() - 1000) }).where(eq(schema.deliveries.id, postId));
    await processPublish({ postId }, helpers);
    expect(api.keys).toEqual([`${postId}:1`]);
    expect(api.bodies[0]).toContain("Two");
  });
  it("sends nothing while the post list does not answer, and ends unconfirmed", async () => {
    if (!TEST_DB) return;
    const { postId } = await zernioScenario();
    await db.insert(schema.posts).values({ workspace_id: WS, platform: "tiktok", status: "scheduled", delivery_id: postId });
    const api = zernio();
    api.fail = "drop";
    await expect(processPublish({ postId }, helpers)).rejects.toThrow();
    api.list = 503;
    await expect(processPublish({ postId }, helpers)).rejects.toThrow(/unavailable/);
    expect((await row(postId)).status).toBe("sending");
    await refusesChanges(postId);
    await processPublish({ postId }, lastAttempt);
    expect((await row(postId)).status).toBe("unknown");
    expect(api.keys).toHaveLength(1);
  });
  it("Retry of an unconfirmed post a day later finds it instead of posting again", async () => {
    if (!TEST_DB) return;
    const { postId } = await zernioScenario();
    await db.insert(schema.posts).values({ workspace_id: WS, platform: "tiktok", status: "scheduled", delivery_id: postId });
    const api = zernio();
    api.fail = "drop";
    await expect(processPublish({ postId }, helpers)).rejects.toThrow();
    api.list = 503;
    await processPublish({ postId }, lastAttempt);
    api.later = 25 * 3_600_000;
    const { retryPost } = await import("./service");
    await retryPost(postId, WS, { status: "unknown", attempts: (await row(postId)).attempts });
    await expect(processPublish({ postId }, helpers)).rejects.toThrow(/unavailable/);
    expect((await row(postId)).status).toBe("sending");
    await refusesChanges(postId);
    api.list = 200;
    await processPublish({ postId }, helpers);
    expect((await row(postId))).toMatchObject({ status: "processing", provider_handle: "post-1" });
    expect(api.posts).toHaveLength(1);
    expect(api.keys).toHaveLength(1);
  });
  it("flags the channel when the key is rejected while looking for the post", async () => {
    if (!TEST_DB) return;
    const { postId, channelId } = await zernioScenario();
    const api = zernio();
    api.fail = "drop";
    await expect(processPublish({ postId }, helpers)).rejects.toThrow();
    api.list = 401;
    await expect(processPublish({ postId }, helpers)).rejects.toThrow(/API key/);
    expect((await db.query.channels.findFirst({ where: eq(schema.channels.id, channelId) }))!.status).toBe("needs_reauth");
    await processPublish({ postId }, helpers);
    expect((await row(postId)).status).toBe("unknown");
    expect(api.keys).toHaveLength(1);
  });
  it("keeps a post held back by the daily cap in progress, then records its link", async () => {
    if (!TEST_DB) return;
    const { postId } = await zernioScenario();
    let state: unknown = zernioDocs.deferred;
    zernio(() => state);
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    expect((await row(postId)).status).toBe("processing");
    state = zernioDocs.published;
    await processPublish({ postId }, helpers);
    expect((await row(postId))).toMatchObject({ status: "sent", payload: expect.objectContaining({ _publishedUrl: zernioDocs.published.platforms[0]!.platformPostUrl }) });
  });
  it("Retry after a confirmed failure uses a new key", async () => {
    if (!TEST_DB) return;
    const { postId } = await zernioScenario();
    const state: unknown = zernioDocs.failed;
    const api = zernio(() => state);
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    expect((await row(postId))).toMatchObject({ status: "failed", last_error: "TikTok: Video is too short" });
    const { retryPost } = await import("./service");
    await retryPost(postId, WS);
    await processPublish({ postId }, helpers);
    expect(api.keys).toHaveLength(2);
    expect(new Set(api.keys).size).toBe(2);
    expect(api.posts).toHaveLength(2);
  });
  it("Retry of an unconfirmed post keeps the key", async () => {
    if (!TEST_DB) return;
    const { postId } = await zernioScenario();
    const api = zernio();
    await processPublish({ postId }, helpers);
    await db.update(schema.deliveries).set({ status: "unknown" }).where(eq(schema.deliveries.id, postId));
    const { retryPost } = await import("./service");
    await retryPost(postId, WS, { status: "unknown", attempts: (await row(postId)).attempts });
    await processPublish({ postId }, helpers);
    expect(new Set(api.keys).size).toBe(1);
    expect(api.posts).toHaveLength(1);
  });
  /** A direct video whose first request Zernio accepted, but whose answer was lost. */
  async function directVideo() {
    const ids = await zernioScenario();
    const [video] = await db.insert(schema.media).values({ workspace_id: WS, url: "https://elsewhere.example/a.mp4", kind: "video", mime: "video/mp4", status: "ready", checksum: "v".repeat(64), size: 1, duration_sec: 10, storage_key: "v" }).returning();
    await db.update(schema.deliveries).set({ payload: { format: "video", media: [{ mediaId: video!.id }], caption: "One", options: {
      publishMode: "direct", privacyLevel: "PUBLIC_TO_EVERYONE", disableComment: false, disableDuet: true, disableStitch: true, brandContentToggle: false, brandOrganicToggle: false, consent: true } } }).where(eq(schema.deliveries.id, ids.postId));
    await db.insert(schema.posts).values({ workspace_id: WS, platform: "tiktok", status: "scheduled", delivery_id: ids.postId });
    return { ...ids, api: zernio() };
  }
  async function lostAnswer() {
    const { api, ...ids } = await directVideo();
    api.fail = "drop";
    await expect(processPublish({ postId: ids.postId }, helpers)).rejects.toThrow(/did not confirm/);
    expect(api.posts).toHaveLength(1);
    api.hidden = true;
    return { ...ids, api };
  }
  it("Retry a day later does not post again while the list misses the post", async () => {
    if (!TEST_DB) return;
    const { postId, api } = await lostAnswer();
    api.later = 25 * 3_600_000;
    await db.update(schema.deliveries).set({ status: "unknown", payload: sql`payload || ${JSON.stringify({ _firstSentAt: new Date(Date.now() - api.later).toISOString() })}::jsonb` }).where(eq(schema.deliveries.id, postId));
    const { retryPost } = await import("./service");
    const retry = async () => { await retryPost(postId, WS, { status: "unknown", attempts: (await row(postId)).attempts }); await refusesChanges(postId); };
    await retry();
    await processPublish({ postId }, helpers);
    expect(api.posts).toHaveLength(1);
    expect(await row(postId)).toMatchObject({ status: "unknown", last_error: expect.stringContaining("Check TikTok") });
    api.hidden = false;
    await retry();
    await processPublish({ postId }, helpers);
    expect(await row(postId)).toMatchObject({ status: "processing", provider_handle: "post-1" });
  });
  it.each([
    ["503", () => Response.json({}, { status: 503 }), "sending"],
    ["429", () => Response.json({ error: { code: "rate_limited", message: "Slow down" } }, { status: 429 }), "unknown"],
    ["401", () => Response.json({ error: { code: "invalid_credentials", message: "Bad key" } }, { status: 401 }), "sending"],
  ])("a %s before sending again does not free a post that may be out", async (_code, limits, expected) => {
    if (!TEST_DB) return;
    const { postId, api } = await lostAnswer();
    api.limits = limits;
    await processPublish({ postId }, helpers).catch(() => {});
    expect((await row(postId)).status).toBe(expected);
    const { cancelDelivery } = await import("./service");
    await expect(cancelDelivery(postId, WS)).rejects.toMatchObject({ status: 409 });
    if (expected === "sending") await processPublish({ postId }, lastAttempt);
    expect((await row(postId)).status).toBe("unknown");
    expect(api.keys).toHaveLength(1);
  });
  it("skips a listed post of another account and does not choose between two of its own", async () => {
    if (!TEST_DB) return;
    const { postId, api } = await lostAnswer();
    api.hidden = false;
    api.extra = [{ id: "draft-copy", accountId: zernioDocs.account.id }];
    await processPublish({ postId }, helpers);
    expect(await row(postId)).toMatchObject({ status: "unknown", provider_handle: null });
    api.extra = [{ id: "other-account", accountId: "someone-else" }];
    const { retryPost } = await import("./service");
    await retryPost(postId, WS, { status: "unknown", attempts: (await row(postId)).attempts });
    await processPublish({ postId }, helpers);
    expect(await row(postId)).toMatchObject({ status: "processing", provider_handle: "post-1" });
    expect(api.keys).toHaveLength(1);
  });
  it("sends under the key stored on the delivery when a Retry happened after this run read it", async () => {
    if (!TEST_DB) return;
    const { postId, api } = await directVideo();
    const { retryPost } = await import("./service");
    const find = db.query.deliveries.findFirst.bind(db.query.deliveries);
    const gate = held<void>();
    const spy = vi.spyOn(db.query.deliveries, "findFirst").mockImplementationOnce((...args) => {
      const query = find(...args);
      const execute = query.execute.bind(query);
      query.execute = async () => { const read = await execute(); await gate.call(); return read; };
      return query;
    });
    const slow = processPublish({ postId }, helpers);
    await gate.entered;
    spy.mockRestore();
    api.limits = () => Response.json(zernioDocs.restricted, { status: 422 });
    await processPublish({ postId }, helpers);
    const retried = await retryPost(postId, WS);
    api.limits = undefined;
    api.fail = "drop";
    gate.answer();
    await expect(slow).rejects.toThrow(/did not confirm/);
    expect(api.keys).toEqual([`${postId}:${(retried.payload as { _publishRetry: number })._publishRetry}`]);
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    expect(api.posts).toHaveLength(1);
    expect((await row(postId)).status).toBe("sent");
  });
  it("ignores a late answer of the search that a Retry replaced", async () => {
    if (!TEST_DB) return;
    const { postId, api } = await lostAnswer();
    api.hidden = false;
    const { retryPost } = await import("./service");
    const original = globalThis.fetch;
    const stale = held<Response>(), fresh = held<Response>();
    const listed = await original(`https://api.zernio.com/v2/posts?externalId=${postId}`);
    vi.stubGlobal("fetch", vi.fn(original).mockImplementationOnce(stale.call).mockImplementationOnce(fresh.call));
    await db.update(schema.deliveries).set({ attempt_started_at: new Date(Date.now() - 16 * 60_000) }).where(eq(schema.deliveries.id, postId));
    const old = processPublish({ postId }, lastAttempt);
    await stale.entered;
    const seen = (await row(postId)).attempts;
    await stuckSendingSweep();
    const retried = await retryPost(postId, WS, { status: "unknown", attempts: seen });
    const current = processPublish({ postId }, helpers);
    await fresh.entered;
    stale.answer(Response.json({}, { status: 503 }));
    await old;
    expect((await row(postId)).status).toBe("sending");
    fresh.answer(listed);
    await current;
    expect(await row(postId)).toMatchObject({ status: "processing", provider_handle: "post-1" });
    expect(api.keys).toHaveLength(1);
    // The new series of attempts starts from the number the Retry button is now drawn with.
    expect(retried).toMatchObject({ attempts: seen + 1, payload: { _retriedAtAttempt: seen + 1, _firstSentAt: expect.any(String) } });
  });
  it("does not send again when the key expires while the send is being prepared", async () => {
    if (!TEST_DB) return;
    const { postId, api } = await lostAnswer();
    const sentAt = Date.parse(((await row(postId)).payload as { _firstSentAt: string })._firstSentAt);
    const now = vi.spyOn(Date, "now").mockReturnValue(sentAt + 23 * 3_600_000 - 1);
    api.limits = () => { now.mockReturnValue(sentAt + 25 * 3_600_000); return Response.json(zernioDocs.limits); };
    api.later = 25 * 3_600_000;
    await processPublish({ postId }, helpers);
    now.mockRestore();
    expect(api.keys).toHaveLength(1);
    expect(await row(postId)).toMatchObject({ status: "unknown", last_error: expect.stringContaining("Check TikTok") });
  });
  it("offers Retry, with a reason, once Zernio no longer has an accepted post", async () => {
    if (!TEST_DB) return;
    const { postId, api } = await directVideo();
    await processPublish({ postId }, helpers);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "post_not_found", message: "Post not found" } }, { status: 404 })));
    await processPublish({ postId }, helpers);
    expect((await row(postId)).status).toBe("processing");
    await db.update(schema.deliveries).set({ attempt_started_at: new Date(Date.now() - 11 * 60_000) }).where(eq(schema.deliveries.id, postId));
    await processPublish({ postId }, helpers);
    expect(await row(postId)).toMatchObject({ status: "unknown", last_error: expect.stringContaining("check TikTok") });
    expect(api.posts).toHaveLength(1);
  });
  it("a first send held up until its key expired does not post again after a Retry did", async () => {
    if (!TEST_DB) return;
    const { postId, api } = await directVideo();
    const { retryPost } = await import("./service");
    const limits = held<Response>();
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(answer).mockImplementationOnce(limits.call));
    const slow = processPublish({ postId }, helpers);
    await limits.entered;
    await db.update(schema.deliveries).set({ attempt_started_at: new Date(Date.now() - 16 * 60_000) }).where(eq(schema.deliveries.id, postId));
    await stuckSendingSweep();
    await retryPost(postId, WS, { status: "unknown", attempts: 1 });
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    expect(await row(postId)).toMatchObject({ status: "sent", provider_handle: "post-1" });
    api.later = 25 * 3_600_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + api.later);
    limits.answer(Response.json(zernioDocs.limits));
    await slow.finally(() => now.mockRestore());
    expect(api.posts).toHaveLength(1);
    expect(await row(postId)).toMatchObject({ status: "sent", provider_handle: "post-1", last_error: null });
  });
  it.each([["this send", true], ["an earlier, failed send", false]])("Retry a day later checks the saved post id: it belongs to %s", async (_, own) => {
    if (!TEST_DB) return;
    const { postId, api } = await directVideo();
    await processPublish({ postId }, helpers);
    api.hidden = true;
    api.detail = { ...zernioDocs.published, id: "post-1", externalId: own ? postId : `${postId}:0` };
    await db.update(schema.deliveries).set({ status: "unknown", payload: sql`payload || ${JSON.stringify({ _firstSentAt: new Date(Date.now() - 25 * 3_600_000).toISOString() })}::jsonb` }).where(eq(schema.deliveries.id, postId));
    const { retryPost } = await import("./service");
    await retryPost(postId, WS, { status: "unknown", attempts: 1 });
    await processPublish({ postId }, helpers);
    await processPublish({ postId }, helpers);
    expect(await row(postId)).toMatchObject({ status: own ? "sent" : "unknown" });
    expect(api.posts).toHaveLength(1);
  });
  it("accepts photos outside the verified URL prefix only for a Zernio channel", async () => {
    if (!TEST_DB) return;
    vi.stubEnv("TIKTOK_PULL_URL_PREFIX", "https://verified.example/");
    const { validateDeliveryRequest } = await import("./service");
    const [m] = await db.insert(schema.media).values({ workspace_id: WS, url: "https://elsewhere.example/a.jpg", kind: "image", mime: "image/jpeg", status: "ready", checksum: "z".repeat(64), size: 1, storage_key: "z" }).returning();
    const request = { format: "image", media: [{ mediaId: m!.id }] };
    await expect(validateDeliveryRequest(request, WS, "tiktok", false, { metadata: {} })).rejects.toThrow(/TIKTOK_PULL_URL_PREFIX/);
    await expect(validateDeliveryRequest(request, WS, "tiktok", false, { metadata: { via: "zernio" } })).resolves.toHaveLength(1);
  });
});

/** A platform call that waits until the test answers it. */
function held<T>() {
  let enter!: () => void, answer!: (value: T) => void, fail!: (error: unknown) => void;
  const entered = new Promise<void>(r => { enter = r; });
  const result = new Promise<T>((resolve, reject) => { answer = resolve; fail = reject; });
  return { entered, answer, fail, call: () => { enter(); return result; } };
}

describe("a run that no longer owns the delivery", () => {
  it.each(["success", "a permanent error", "a transient error"] as const)("leaves the newer run's delivery and post alone after %s", async (outcome) => {
    const { postId } = await scenario();
    await linkEditorial(postId);
    const old = held<{ providerHandle: string }>(), current = held<{ providerHandle: string }>();
    const publish = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish")
      .mockImplementationOnce(old.call).mockImplementationOnce(current.call);
    const alert = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert").mockResolvedValue();
    const state = async () => ({
      delivery: await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) }),
      post: await db.query.posts.findFirst({ where: eq(schema.posts.delivery_id, postId) }),
      events: (await db.query.events.findMany({ where: eq(schema.events.workspace_id, WS) })).map(e => e.type),
    });
    try {
      const first = processPublish({ postId }, helpers);
      await old.entered;
      await db.update(schema.deliveries).set({ attempt_started_at: new Date(Date.now() - 20 * 60_000) }).where(eq(schema.deliveries.id, postId));
      await stuckSendingSweep();
      await (await import("./service")).retryPost(postId, WS, { status: "unknown", attempts: 1 });
      const next = processPublish({ postId }, helpers);
      await current.entered;
      const before = await state();
      expect(before.delivery).toMatchObject({ status: "sending", attempts: 2 });
      alert.mockClear();
      if (outcome === "success") old.answer({ providerHandle: "old" });
      else old.fail(outcome === "a permanent error" ? new errs.PermanentError("old refusal") : new errs.TransientError("old outage", "pre_commit"));
      await first;
      expect(await state()).toEqual(before);
      expect(alert).not.toHaveBeenCalled();
      current.answer({ providerHandle: "current" });
      await next;
      expect((await state()).delivery).toMatchObject({ status: "sent", provider_handle: "current" });
    } finally { publish.mockRestore(); alert.mockRestore(); }
  });

  it("continues the YouTube upload another run started after this one read the delivery", async () => {
    const { postId, channelId } = await scenario();
    await db.update(schema.channels).set({ platform: "youtube" }).where(eq(schema.channels.id, channelId));
    const url = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=example";
    let used: string | undefined;
    const publish = vi.spyOn((await import("@/lib/providers/youtube")).youtubeProvider, "publish")
      .mockImplementationOnce(async ({ saveUploadSession }) => {
        await saveUploadSession!(url);
        throw new errs.TransientError("try later", "pre_commit");
      }).mockImplementationOnce(async ({ uploadSession }) => { used = uploadSession; return { providerHandle: "one-video" }; });
    const original = db.query.channels.findFirst.bind(db.query.channels);
    const read = held<void>();
    let resume!: () => void;
    const gate = new Promise<void>(r => { resume = r; });
    const lookup = vi.spyOn(db.query.channels, "findFirst").mockImplementationOnce((...args) => {
      const query = original(...args);
      const execute = query.execute.bind(query);
      query.execute = async () => { const row = await execute(); void read.call(); await gate; return row; };
      return query;
    });
    try {
      const late = processPublish({ postId }, helpers);
      await read.entered;
      await processPublish({ postId }, helpers);
      expect(await status(postId)).toBe("scheduled");
      resume();
      await late;
      expect(used).toBe(url);
      expect(await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) })).toMatchObject({ status: "sent", attempts: 2 });
    } finally { resume(); lookup.mockRestore(); publish.mockRestore(); }
  });

  it("the recovery sweep leaves a delivery that made progress after the sweep read it", async () => {
    const { postId } = await scenario();
    await db.update(schema.deliveries).set({ status: "sending", attempts: 1, attempt_started_at: new Date(Date.now() - 20 * 60_000) }).where(eq(schema.deliveries.id, postId));
    const original = db.query.deliveries.findMany.bind(db.query.deliveries);
    const read = vi.spyOn(db.query.deliveries, "findMany").mockImplementationOnce(((...args: Parameters<typeof original>) => (async () => {
      const rows = await original(...args);
      await db.update(schema.deliveries).set({ attempt_started_at: new Date() }).where(eq(schema.deliveries.id, postId));
      return rows;
    })()) as unknown as typeof original);
    try {
      await stuckSendingSweep();
      expect(await status(postId)).toBe("sending");
    } finally { read.mockRestore(); }
  });

  it("a late refusal does not mark a post published by a newer run as failed", async () => {
    const { postId } = await scenario();
    await linkEditorial(postId);
    const old = held<{ providerHandle: string }>();
    const publish = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish").mockImplementationOnce(old.call);
    let first!: Promise<void>;
    try {
      first = processPublish({ postId }, helpers);
      await old.entered;
      await db.transaction(async (tx) => {
        await tx.select().from(schema.posts).where(eq(schema.posts.delivery_id, postId)).for("update");
        old.fail(new errs.PermanentError("old refusal"));
        await expect.poll(async () => Number((await db.execute(sql`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]!.n)).toBe(1);
        await tx.update(schema.deliveries).set({ status: "sent", attempts: 2 }).where(eq(schema.deliveries.id, postId));
        await tx.update(schema.posts).set({ status: "published" }).where(eq(schema.posts.delivery_id, postId));
      });
      await first;
      expect(await status(postId)).toBe("sent");
      expect((await db.query.posts.findFirst({ where: eq(schema.posts.delivery_id, postId) }))?.status).toBe("published");
    } finally { publish.mockRestore(); }
  });

  it.each([
    ["ready", "publishing"], // the other run has sent the post and lost the answer
    ["publishing", "ready"], // the other run was told to wait, so nothing was sent
  ])("a refused Threads check read at %s decides nothing once another run moved it to %s", async (before, after) => {
    const { postId, channelId } = await scenario();
    await linkEditorial(postId);
    await db.update(schema.channels).set({ platform: "threads" }).where(eq(schema.channels.id, channelId));
    const at = (stage: string) => JSON.stringify({ accountId: "1", format: "text", urls: [], kinds: [], children: [], container: "9", stage });
    await db.update(schema.deliveries).set({ status: "processing", attempts: 1, provider_handle: at(before) }).where(eq(schema.deliveries.id, postId));
    vi.stubGlobal("fetch", vi.fn(async () => {
      await db.update(schema.deliveries).set({ provider_handle: at(after) }).where(eq(schema.deliveries.id, postId));
      return Response.json({ error: { message: "no access" } }, { status: 403 });
    }));
    await processPublish({ postId }, helpers);
    expect(await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, postId) })).toMatchObject({ status: "processing", provider_handle: at(after) });
    expect(await publishJobByKey(`publish:${postId}`)).toBeTruthy();
  });

  it("claims a delivery only after locking its posts in the shared order", async () => {
    const { postId } = await scenario();
    await linkEditorial(postId);
    const publish = vi.spyOn((await import("@/lib/providers/tiktok")).tiktokProvider, "publish").mockResolvedValue({ providerHandle: "v1" });
    try {
      let run!: Promise<void>;
      await db.transaction(async (tx) => {
        await tx.select().from(schema.posts).where(eq(schema.posts.delivery_id, postId)).for("update");
        run = processPublish({ postId }, helpers);
        await expect.poll(async () => Number((await db.execute(sql`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]!.n)).toBe(1);
        expect(await status(postId)).toBe("scheduled");
      });
      await run;
      expect(await status(postId)).toBe("sent");
    } finally { publish.mockRestore(); }
  });

  it("a Threads post whose publication cannot be checked ends as unconfirmed", async () => {
    const { postId, channelId } = await scenario();
    await linkEditorial(postId);
    await db.update(schema.channels).set({ platform: "threads" }).where(eq(schema.channels.id, channelId));
    const state = { accountId: "1", format: "text", urls: [], kinds: [], children: [], container: "9", stage: "publishing" };
    await db.update(schema.deliveries).set({ status: "processing", attempts: 1, provider_handle: JSON.stringify(state) }).where(eq(schema.deliveries.id, postId));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "no access" } }, { status: 403 })));
    await processPublish({ postId }, helpers);
    expect(await status(postId)).toBe("unknown");
    expect((await db.query.posts.findFirst({ where: eq(schema.posts.delivery_id, postId) }))?.status).toBe("needs_attention");
  });
});
