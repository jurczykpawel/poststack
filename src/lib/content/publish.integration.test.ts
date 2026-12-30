import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { randomUUID } from "crypto";
import { eq, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let editDeliveryText: typeof import("./service").editDeliveryText;
let createPost: typeof import("./service").createPost;
let postCreate: typeof import("./schemas").postCreate;
let publishPost: typeof import("./publish").publishPost;
type PublishPostDeps = import("./publish").PublishPostDeps;
let seedWorkspace: typeof import("../../../tests/helpers/workspace").seedWorkspace;
let WS = "";
let fakeRegister: PublishPostDeps;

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
  ({ publishPost } = await import("./publish"));
  ({ createPost, editDeliveryText } = await import("./service"));
  ({ postCreate } = await import("./schemas"));
  ({ seedWorkspace } = await import("../../../tests/helpers/workspace"));
  WS = await seedWorkspace(db, schema, { slug: `publish-${Date.now()}` });

  // Fake media registration — inserts a media row (workspace-scoped), returns its id (no network/storage).
  fakeRegister = {
    registerMedia: async (url, workspaceId) => {
      const [m] = await db
        .insert(schema.media)
        .values({ workspace_id: workspaceId, checksum: `c${Math.random()}`, storage_key: "k", url, kind: "video" })
        .returning();
      return { id: m!.id };
    },
  };
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.posts).where(eq(schema.posts.workspace_id, WS));
  await db.delete(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS));
  await db.delete(schema.media).where(eq(schema.media.workspace_id, WS));
  await db.delete(schema.content).where(eq(schema.content.workspace_id, WS));
  await db.delete(schema.channels).where(eq(schema.channels.workspace_id, WS));
  await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS));
  await db.$client.end();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.posts).where(eq(schema.posts.workspace_id, WS));
  await db.delete(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS));
  await db.delete(schema.media).where(eq(schema.media.workspace_id, WS));
  await db.delete(schema.content).where(eq(schema.content.workspace_id, WS));
  await db.delete(schema.channels).where(eq(schema.channels.workspace_id, WS));
  await db.delete(schema.brands).where(eq(schema.brands.workspace_id, WS));
});

// Seed an instagram channel + an instagram editorial post. The trunk stores instagram as a distinct
// platform (no meta+subKind), so a matching publish target is an `instagram` channel.
async function fixtures(overrides: Partial<typeof schema.posts.$inferInsert> = {}) {
  const [ch] = await db
    .insert(schema.channels)
    .values({
      workspace_id: WS,
      platform: "instagram",
      platform_id: `acct-${Math.random()}`,
      connection_mode: "manual_token",
      token_encrypted: encryptTokens({ access_token: "t" }),
      webhook_secret: "wh",
    })
    .returning();
  const [c] = await db
    .insert(schema.content)
    .values({ workspace_id: WS, title: "Reel", content_type: "reel" })
    .returning();
  const [p] = await db
    .insert(schema.posts)
    .values({
      workspace_id: WS,
      content_id: c!.id,
      platform: "instagram",
      description: "caption here",
      hashtags: "#a #b",
      video_url: "https://cdn/x.mp4",
      cover_url: "https://cdn/cover.png",
      status: "planned",
      ...overrides,
    })
    .returning();
  return { channelId: ch!.id, postId: p!.id };
}

describe("publishPost", () => {
  it("captures saved TikTok choices in a scheduled delivery", async () => {
    const { channelId, postId } = await fixtures({ platform: "tiktok", tiktok_publish_mode: "direct", tiktok_privacy_level: "PUBLIC_TO_EVERYONE", tiktok_disable_comment: false, tiktok_disable_duet: true, tiktok_disable_stitch: false, tiktok_brand_content_toggle: true, tiktok_brand_organic_toggle: false, tiktok_cover_timestamp_ms: 1234 });
    await db.update(schema.channels).set({ platform: "tiktok" }).where(eq(schema.channels.id, channelId));
    const { delivery } = await publishPost({ postId, channelId, when: "2030-01-01T08:00:00Z" }, WS, fakeRegister);
    expect(delivery.payload).toMatchObject({ options: { publishMode: "direct", privacyLevel: "PUBLIC_TO_EVERYONE", disableComment: false, disableDuet: true, disableStitch: false, brandContentToggle: true, brandOrganicToggle: false, coverTimestampMs: 1234 } });
  });

  it("when=now creates a scheduled delivery, links it, flips status", async () => {
    if (!TEST_DB) return;
    const originalDate = new Date("2030-01-01T08:00:00.000Z");
    const { channelId, postId } = await fixtures({ scheduled_date: originalDate });
    const { delivery, post } = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    expect(delivery.status).toBe("scheduled");
    expect(delivery.format).toBe("reel"); // instagram + video → reel
    expect(delivery.channel_id).toBe(channelId);
    expect((delivery.payload as { caption?: string }).caption).toBe("caption here\n\n#a #b");
    expect((delivery.payload as { options?: { coverUrl?: string } }).options?.coverUrl).toBe("https://cdn/cover.png");
    expect(post.delivery_id).toBe(delivery.id);
    expect(post.status).toBe("scheduled");
    expect(post.scheduled_date).toEqual(originalDate);
    // scheduled ~ now
    expect(Math.abs(delivery.scheduled_at.getTime() - Date.now())).toBeLessThan(10_000);
  });

  it("when=<future ISO> schedules the delivery at that time", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await fixtures();
    const when = new Date(Date.now() + 3_600_000).toISOString();
    const { delivery, post } = await publishPost({ postId, channelId, when }, WS, fakeRegister);
    expect(delivery.scheduled_at.toISOString()).toBe(when);
    expect(post.scheduled_date?.toISOString()).toBe(when);
  });

  it("when=<past ISO> is rejected (422), nothing enqueued [PSA47]", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await fixtures();
    const when = new Date(Date.now() - 3_600_000).toISOString();
    await expect(publishPost({ postId, channelId, when }, WS, fakeRegister)).rejects.toMatchObject({ status: 422 });
    expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
  });

  it("double-publish -> 409, and exactly one delivery exists", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await fixtures();
    await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    await expect(publishPost({ postId, channelId, when: "now" }, WS, fakeRegister)).rejects.toMatchObject({
      status: 409, message: "Post already scheduled",
    });
    const deliveries = await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS));
    expect(deliveries.length).toBe(1);
  });

  it("refuses a post changed while its request was being prepared, and sends the new text next time", async () => {
    const { channelId, postId } = await fixtures();
    const { patchPost } = await import("./service");
    const jobs = async () => (await db.execute(sql`select 1 from graphile_worker.jobs where task_identifier = 'publish'`)).rows.length;
    const before = await jobs();
    const edited: PublishPostDeps = { registerMedia: async (url, ws) => {
      await patchPost(postId, ws, { description: "new text" });
      return fakeRegister.registerMedia(url, ws);
    } };
    await expect(publishPost({ postId, channelId, when: "now" }, WS, edited)).rejects.toMatchObject({
      status: 409, code: "conflict", message: "This post changed while it was being published. Check it and publish it again.",
    });
    expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
    expect(await jobs()).toBe(before);
    expect(await db.query.posts.findFirst({ where: eq(schema.posts.id, postId) })).toMatchObject({ description: "new text", status: "planned", delivery_id: null });
    const { delivery } = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    expect((delivery.payload as { caption: string }).caption).toBe("new text\n\n#a #b");
  });

  it("publishes an untouched post whose time of change was written with microseconds", async () => {
    const { channelId, postId } = await fixtures();
    await db.execute(sql`update posts set updated_at = '2026-01-01 10:00:00.123456' where id = ${postId}`);
    await expect(publishPost({ postId, channelId, when: "now" }, WS, fakeRegister)).resolves.toBeDefined();
  });

  it("404 for an unknown post; 422 when the post has no media", async () => {
    if (!TEST_DB) return;
    const { channelId } = await fixtures();
    await expect(publishPost({ postId: randomUUID(), channelId, when: "now" }, WS, fakeRegister)).rejects.toMatchObject({ status: 404 });
    const { postId } = await fixtures({ video_url: null, media_url: null, media_urls: [] });
    await expect(publishPost({ postId, channelId, when: "now" }, WS, fakeRegister)).rejects.toMatchObject({ status: 422 });
  });

  it("an empty-string video_url does not mask a real media_url [APIFIX3]", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await fixtures({ video_url: "", media_url: "https://cdn/real.mp4", media_urls: [] });
    const { delivery, post } = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    expect(delivery.status).toBe("scheduled");
    expect(post.status).toBe("scheduled");
  });

  it("carries a title into the publish request: content.title by default, post.title wins [APIFIX4]", async () => {
    if (!TEST_DB) return;
    const fromContent = await fixtures(); // content.title = "Reel", post.title null
    const r1 = await publishPost({ postId: fromContent.postId, channelId: fromContent.channelId, when: "now" }, WS, fakeRegister);
    expect((r1.delivery.payload as { title?: string }).title).toBe("Reel");

    const withOwn = await fixtures({ title: "Own Title" });
    const r2 = await publishPost({ postId: withOwn.postId, channelId: withOwn.channelId, when: "now" }, WS, fakeRegister);
    expect((r2.delivery.payload as { title?: string }).title).toBe("Own Title");
  });

  it("respects a format override", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await fixtures();
    const { delivery } = await publishPost({ postId, channelId, when: "now", format: "story" }, WS, fakeRegister);
    expect(delivery.format).toBe("story");
  });

  it("rejects a channel whose platform doesn't match the post (422, nothing enqueued) [PSA44]", async () => {
    if (!TEST_DB) return;
    const [ytCh] = await db
      .insert(schema.channels)
      .values({
        workspace_id: WS,
        platform: "youtube",
        platform_id: `yt-${Math.random()}`,
        connection_mode: "oauth",
        token_encrypted: encryptTokens({ access_token: "t" }),
        webhook_secret: "wh",
      })
      .returning();
    const { postId } = await fixtures({ platform: "instagram" }); // instagram-authored post → YouTube channel
    await expect(publishPost({ postId, channelId: ytCh!.id, when: "now" }, WS, fakeRegister)).rejects.toMatchObject({
      status: 422,
    });
    expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
  });

  it("accepts a matching instagram post → instagram channel [PSA44]", async () => {
    if (!TEST_DB) return;
    // Trunk reconciliation: facebook/instagram are DISTINCT platforms (no meta+subKind). A matching
    // target for an instagram post is an `instagram` channel.
    const [igCh] = await db
      .insert(schema.channels)
      .values({
        workspace_id: WS,
        platform: "instagram",
        platform_id: `ig-${Math.random()}`,
        connection_mode: "manual_token",
        token_encrypted: encryptTokens({ access_token: "t" }),
        webhook_secret: "wh",
      })
      .returning();
    const { postId } = await fixtures({ platform: "instagram" });
    const { delivery } = await publishPost({ postId, channelId: igCh!.id, when: "now" }, WS, fakeRegister);
    expect(delivery.status).toBe("scheduled");
  });

  // COMPOSE1: per-post automation overrides flow into the delivery payload (PublishRequest), so the
  // publish-worker honours them instead of only the channel default.
  it("carries per-post first_comment + auto_story into the publish request", async () => {
    const { channelId, postId } = await fixtures({ first_comment: "First! 👇", auto_story: true, auto_story_mode: "media" });
    const { delivery } = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    const payload = delivery.payload as { firstComment?: string; autoStory?: boolean };
    expect(payload.firstComment).toBe("First! 👇");
    expect(payload.autoStory).toBe(true);
    expect((delivery.payload as { autoStoryMode?: string }).autoStoryMode).toBe("media");
  });

  it("omits the overrides when null so the channel default still applies", async () => {
    const { channelId, postId } = await fixtures(); // first_comment/auto_story null
    const { delivery } = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    const payload = delivery.payload as Record<string, unknown>;
    expect("firstComment" in payload).toBe(false);
    expect("autoStory" in payload).toBe(false);
  });

  it("an explicit auto_story=false override is passed through (turns the channel default OFF for this post)", async () => {
    const { channelId, postId } = await fixtures({ auto_story: false });
    const { delivery } = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    expect((delivery.payload as { autoStory?: boolean }).autoStory).toBe(false);
  });
});

// LIPUB1: text-only publishing. The editorial pipeline used to hard-require media for EVERY post
// (`publishPost` 422'd before it ever looked at the platform), so a LinkedIn/X/Threads text post —
// which the providers fully support (a `text` capability with media.max=0) — could never be published
// through the app. A post with no media is now published as `format:"text"` when the target provider
// advertises a text format; media-only platforms (IG/FB/YouTube/TikTok) still reject a media-less post.
describe("publishPost — text-only, no media [LIPUB1]", () => {
  type PlatformEnum = typeof schema.channels.$inferInsert.platform;
  async function textFixtures(platform: PlatformEnum, postOverrides: Partial<typeof schema.posts.$inferInsert> = {}) {
    const [ch] = await db
      .insert(schema.channels)
      .values({
        workspace_id: WS,
        platform,
        platform_id: `acct-${Math.random()}`,
        connection_mode: "oauth",
        token_encrypted: encryptTokens({ access_token: "t" }),
        webhook_secret: "wh",
      })
      .returning();
    const [p] = await db
      .insert(schema.posts)
      .values({ workspace_id: WS, platform, description: "Hello from PostStack", status: "planned", ...postOverrides })
      .returning();
    return { channelId: ch!.id, postId: p!.id };
  }

  // Note: X's RS platform value is "twitter" (aliased to the "x" publish provider); the enum has no "x".
  it.each(["linkedin", "twitter", "threads"] as const)("publishes a text-only %s post (no media) as format 'text'", async (platform) => {
    if (!TEST_DB) return;
    const { channelId, postId } = await textFixtures(platform);
    const { delivery, post } = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    expect(delivery.status).toBe("scheduled");
    expect(delivery.format).toBe("text");
    expect((delivery.payload as { media?: unknown[] }).media).toEqual([]);
    expect((delivery.payload as { caption?: string }).caption).toBe("Hello from PostStack");
    expect(post.status).toBe("scheduled");
    expect(post.delivery_id).toBe(delivery.id);
  });

  it.each(["x", "twitter"])("publishes a post created for %s with one video as format 'video'", async (platform) => {
    if (!TEST_DB) return;
    const { channelId } = await textFixtures("twitter");
    const post = await createPost(postCreate.parse({ platform, description: "Clip", mediaUrls: ["https://cdn.example/clip.mp4"], contentId: await typed("video") }), WS);
    const { delivery } = await publishPost({ postId: post.id, channelId, when: "now" }, WS, fakeRegister);
    expect(delivery).toMatchObject({ status: "scheduled", format: "video" });
  });

  it("does NOT register media for a text-only post", async () => {
    if (!TEST_DB) return;
    let called = false;
    const spyDeps: PublishPostDeps = {
      registerMedia: async (u, w) => {
        called = true;
        return fakeRegister.registerMedia(u, w);
      },
    };
    const { channelId, postId } = await textFixtures("linkedin");
    await publishPost({ postId, channelId, when: "now" }, WS, spyDeps);
    expect(called).toBe(false);
  });

  async function typed(contentType: string) {
    const [c] = await db.insert(schema.content).values({ workspace_id: WS, title: "T", content_type: contentType }).returning();
    return c!.id;
  }

  it.each([undefined, "text"])("publishes a Facebook post without media as text (content type %s)", async (type) => {
    if (!TEST_DB) return;
    const { channelId, postId } = await textFixtures("facebook", type ? { content_id: await typed(type) } : {});
    const { delivery } = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    expect(delivery.format).toBe("text");
    expect((delivery.payload as { media?: unknown[] }).media).toEqual([]);
  });

  it.each(["image", "photo", "post", "feed_post", "video", "reel", "short", "carousel", "story"])("422s a Facebook %s post without its file and creates no delivery", async (type) => {
    if (!TEST_DB) return;
    const { channelId, postId } = await textFixtures("facebook", { content_id: await typed(type) });
    await expect(publishPost({ postId, channelId, when: "now" }, WS, fakeRegister)).rejects.toMatchObject({ status: 422, message: "Post has no media to publish" });
    expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
  });

  it("accepts a 5000 character caption on a Facebook photo and refuses it on Instagram", async () => {
    if (!TEST_DB) return;
    const long = { description: "a".repeat(5000), media_url: "https://cdn/photo.jpg" };
    const fb = await textFixtures("facebook", long);
    await expect(publishPost({ ...fb, when: "now" }, WS, fakeRegister)).resolves.toMatchObject({ delivery: { format: "feed_post" } });
    const ig = await textFixtures("instagram", long);
    await expect(publishPost({ ...ig, when: "now" }, WS, fakeRegister)).rejects.toMatchObject({ status: 422, message: "caption exceeds 2200 chars" });
  });

  it("lets a scheduled Facebook text post be reworded, past 2200 characters too", async () => {
    if (!TEST_DB) return;
    const linked = await textFixtures("facebook");
    const { delivery } = await publishPost({ ...linked, when: "now" }, WS, fakeRegister);
    await editDeliveryText(delivery.id, WS, "b".repeat(3000));
    await db.update(schema.posts).set({ delivery_id: null }).where(eq(schema.posts.id, linked.postId));
    await editDeliveryText(delivery.id, WS, "c".repeat(3000));
    const row = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, delivery.id) });
    expect((row!.payload as { caption?: string }).caption).toBe("c".repeat(3000));
  });

  it("still 422s a media-only platform (instagram) published without media", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await textFixtures("instagram");
    await expect(publishPost({ postId, channelId, when: "now" }, WS, fakeRegister)).rejects.toThrow(/no media to publish/);
  });

  it("422s a text-only post with no caption (the provider's text format requires one)", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await textFixtures("linkedin", { description: null, hashtags: null });
    await expect(publishPost({ postId, channelId, when: "now" }, WS, fakeRegister)).rejects.toThrow(/caption is required/);
  });
});

// AIDISC2: the declaration cascade end to end. The unit tests in lib/ai-disclosure prove the resolution
// rules; these prove publishPost actually applies them — that a brand-level default reaches both the
// caption the audience reads and the payload the audit trail is later built from.
describe("publishPost — AI-disclosure cascade (post → channel → brand)", () => {
  async function branded(opts: {
    brand?: { level?: string | null; note?: string | null };
    channel?: { level?: string | null; note?: string | null };
    post?: Partial<typeof schema.posts.$inferInsert>;
  }) {
    const key = `brand-${Math.random().toString(36).slice(2)}`;
    if (opts.brand) {
      await db.insert(schema.brands).values({
        workspace_id: WS,
        key,
        name: "B",
        default_ai_disclosure: (opts.brand.level ?? null) as never,
        default_ai_disclosure_note: opts.brand.note ?? null,
      });
    }
    const [ch] = await db
      .insert(schema.channels)
      .values({
        workspace_id: WS,
        platform: "instagram",
        platform_id: `acct-${Math.random()}`,
        connection_mode: "manual_token",
        token_encrypted: encryptTokens({ access_token: "t" }),
        webhook_secret: "wh",
        ...(opts.brand ? { brand_key: key } : {}),
        default_ai_disclosure: (opts.channel?.level ?? null) as never,
        default_ai_disclosure_note: opts.channel?.note ?? null,
      })
      .returning();
    const [p] = await db
      .insert(schema.posts)
      .values({
        workspace_id: WS,
        platform: "instagram",
        description: "caption here",
        hashtags: "#a #b",
        video_url: "https://cdn/x.mp4",
        status: "planned",
        ...opts.post,
      })
      .returning();
    return { channelId: ch!.id, postId: p!.id };
  }

  const publishedPayload = async (channelId: string, postId: string) => {
    const { delivery } = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    return delivery.payload as { caption?: string; options?: Record<string, unknown> };
  };

  it("applies the brand's default to a post that declares nothing", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await branded({ brand: { level: "ai_generated", note: "Brand AI line." } });
    const payload = await publishedPayload(channelId, postId);

    // The line the audience actually sees, ahead of the caption.
    expect(payload.caption).toBe("Brand AI line.\n\ncaption here\n\n#a #b");
    // Instagram has a native field, so the normalized flag rides along too.
    expect(payload.options).toMatchObject({ aiDisclosed: true });
    expect(payload.options?.aiDisclosure).toMatchObject({
      level: "ai_generated",
      levelSource: "brand",
      note: "Brand AI line.",
      noteSource: "brand",
    });
  });

  it("lets the channel override the brand, and the post override both", async () => {
    if (!TEST_DB) return;
    const chanWins = await branded({
      brand: { level: "ai_generated", note: "Brand." },
      channel: { level: "ai_assisted", note: "Channel." },
    });
    expect((await publishedPayload(chanWins.channelId, chanWins.postId)).options?.aiDisclosure).toMatchObject({
      level: "ai_assisted",
      levelSource: "channel",
      note: "Channel.",
      noteSource: "channel",
    });

    const postWins = await branded({
      brand: { level: "ai_generated", note: "Brand." },
      channel: { level: "ai_assisted", note: "Channel." },
      post: { ai_disclosure: "ai_generated", ai_disclosure_note: "Post." },
    });
    expect((await publishedPayload(postWins.channelId, postWins.postId)).options?.aiDisclosure).toMatchObject({
      level: "ai_generated",
      levelSource: "post",
      note: "Post.",
      noteSource: "post",
    });
  });

  it("reuses the brand's wording when the post only escalates the level", async () => {
    if (!TEST_DB) return;
    // The everyday case: one standard line on the brand, individual posts just say "this one is AI".
    const { channelId, postId } = await branded({
      brand: { note: "Brand AI line." },
      post: { ai_disclosure: "ai_generated" },
    });
    const payload = await publishedPayload(channelId, postId);
    expect(payload.caption?.startsWith("Brand AI line.")).toBe(true);
    expect(payload.options?.aiDisclosure).toMatchObject({ levelSource: "post", noteSource: "brand" });
  });

  it("lets an explicit 'none' on the post switch a brand-wide declaration off", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await branded({
      brand: { level: "ai_generated", note: "Brand AI line." },
      post: { ai_disclosure: "none" },
    });
    const payload = await publishedPayload(channelId, postId);
    expect(payload.caption).toBe("caption here\n\n#a #b"); // no line
    expect(payload.options?.aiDisclosed).toBeUndefined();
    expect(payload.options?.aiDisclosure).toBeUndefined();
  });

  it("adds nothing anywhere when neither the post, the channel nor the brand declares anything", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await branded({ brand: {} });
    const payload = await publishedPayload(channelId, postId);
    expect(payload.caption).toBe("caption here\n\n#a #b");
    expect(payload.options?.aiDisclosed).toBeUndefined();
    expect(payload.options?.aiDisclosure).toBeUndefined();
  });

  it("works for a channel with no brand at all", async () => {
    if (!TEST_DB) return;
    const { channelId, postId } = await branded({ post: { ai_disclosure: "ai_assisted" } });
    const payload = await publishedPayload(channelId, postId);
    expect(payload.options?.aiDisclosure).toMatchObject({ level: "ai_assisted", levelSource: "post", noteSource: "default" });
  });
});

// Input shapes from the reported PT18M 16:9 upload and short camera clips.
describe("YouTube film format at delivery and provider boundaries", () => {
  async function film(duration: number | null, width: number | null, height: number | null, ingesting = false, format?: string) {
    const { channelId, postId } = await fixtures({ platform: "youtube", title: "Film" });
    await db.update(schema.channels).set({ platform: "youtube", status: "active" }).where(eq(schema.channels.id, channelId));
    const [asset] = await db.insert(schema.media).values({ workspace_id: WS, checksum: randomUUID(), storage_key: "film", url: "https://cdn.example/film.mp4", kind: "video", status: ingesting ? "ingesting" : "ready", duration_sec: ingesting ? null : duration, width: ingesting ? null : width, height: ingesting ? null : height }).returning();
    const result = await publishPost({ postId, channelId, when: "now", format }, WS, { registerMedia: async () => ({ id: asset!.id }) });
    return { ...result, asset: asset! };
  }

  it.each([
    [1080, 1920, 1080, "video"], // PT18M, landscape
    [45, 1080, 1920, "short"],
    [45, 1920, 1080, "video"],
    [null, 1080, 1920, "video"],
    [45, null, null, "video"],
    [60, 1080, 1920, "short"],
    [61, 1080, 1920, "short"],
    [180, 1080, 1920, "short"],
    [181, 1080, 1920, "video"],
    [180, 1080, 1080, "short"],
    [180, 1080, 1350, "short"],
    [180, 1081, 1080, "video"],
  ])("%s seconds %sx%s produces %s", async (duration, width, height, expected) => {
    const { delivery } = await film(duration, width, height);
    expect(delivery.format).toBe(expected);
    expect(delivery.payload).toMatchObject({ format: expected });
  });

  it("puts saved chapters into the description and the saved film fields into the provider options [YTMETA1]", async () => {
    const { channelId, postId } = await fixtures({
      platform: "youtube", title: "Film", description: "About the film",
      youtube_chapters: [{ start: 0, title: "Intro" }, { start: 75, title: "Main" }, { start: 600, title: "End" }],
      youtube_license: "creativeCommon", youtube_embeddable: false, youtube_notify_subscribers: false,
      youtube_default_language: "pl", youtube_recording_date: new Date("2026-10-01T10:00:00Z"),
      youtube_localizations: { en: { title: "Film EN" } },
    });
    await db.update(schema.channels).set({ platform: "youtube", status: "active" }).where(eq(schema.channels.id, channelId));
    const [asset] = await db.insert(schema.media).values({ workspace_id: WS, checksum: randomUUID(), storage_key: "film", url: "https://cdn.example/film.mp4", kind: "video", status: "ready", duration_sec: 600, width: 1920, height: 1080 }).returning();
    const { delivery } = await publishPost({ postId, channelId, when: "now" }, WS, { registerMedia: async () => ({ id: asset!.id }) });
    const payload = delivery.payload as { caption: string; options: Record<string, unknown> };
    expect(payload.caption).toBe("About the film\n\n#a #b\n\n00:00 Intro\n01:15 Main\n10:00 End");
    expect(payload.options).toMatchObject({
      license: "creativeCommon", embeddable: false, notifySubscribers: false, defaultLanguage: "pl",
      recordingDate: "2026-10-01T10:00:00.000Z", localizations: { en: { title: "Film EN" } },
    });
  });

  it("keeps explicit video for a portrait short clip", async () => {
    expect((await film(45, 1080, 1920, false, "video")).delivery.format).toBe("video");
  });

  it.each([[1080, 1920, 1080], [45, 1920, 1080], [null, 1080, 1920]])("rejects explicit short with incompatible or unknown metadata: %s %sx%s", async (duration, width, height) => {
    await expect(film(duration, width, height, false, "short")).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/YouTube Shorts must be square or vertical and up to 3 minutes/) });
    expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
  });

  it.each([
    [1080, 1920, 1080, undefined, "video"],
    [45, 1080, 1920, undefined, "short"],
    [45, 1920, 1080, undefined, "video"],
    [null, 1080, 1920, undefined, "video"],
    [45, 1080, 1920, "video", "video"],
    [1080, 1920, 1080, "short", "failed"],
  ])("waits for ingest then resolves %s %sx%s override %s to %s before provider send", async (duration, width, height, format, expected) => {
    const { delivery, asset } = await film(duration, width, height, true, format);
    const { youtubeProvider } = await import("@/lib/providers/youtube");
    const { processPublish } = await import("@/lib/deliveries/publish-worker");
    const send = vi.spyOn(youtubeProvider, "publish").mockResolvedValue({ providerHandle: "youtube-film" });
    const helpers = { logger: { info() {}, error() {} } } as unknown as import("graphile-worker").JobHelpers;
    try {
      await processPublish({ postId: delivery.id }, helpers);
      expect(send).not.toHaveBeenCalled();
      expect(await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, delivery.id) })).toMatchObject({ status: "scheduled", attempts: 0 });
      await db.update(schema.media).set({ status: "ready", duration_sec: duration, width, height }).where(eq(schema.media.id, asset.id));
      await processPublish({ postId: delivery.id }, helpers);
      const saved = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, delivery.id) });
      if (expected === "failed") {
        expect(send).not.toHaveBeenCalled();
        expect(saved).toMatchObject({ status: "failed", last_error: expect.stringMatching(/YouTube Shorts must be square or vertical and up to 3 minutes/) });
      } else {
        expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ request: expect.objectContaining({ format: expected }) }));
        expect(saved).toMatchObject({ status: "sent", format: expected, payload: expect.objectContaining({ format: expected }) });
      }
    } finally { send.mockRestore(); }
  });
});

describe.skipIf(!TEST_DB)("article and Story requests", () => {
  it("keeps image stories as images and preserves the Story format", async () => {
    const { channelId, postId } = await fixtures({ video_url: null, media_url: "https://cdn/story.jpg" });
    const [c] = await db.select().from(schema.posts).where(eq(schema.posts.id, postId));
    await db.update(schema.content).set({ content_type: "story" }).where(eq(schema.content.id, c!.content_id!));
    const result = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    expect(result.delivery.format).toBe("story");
    expect((result.delivery.payload as { options: { mediaKind: string } }).options.mediaKind).toBe("image");
  });
  it("publishes a standalone article without media and rejects a missing source before delivery", async () => {
    const { channelId, postId } = await fixtures({ platform: "linkedin", video_url: null, title: "Title" });
    await db.update(schema.channels).set({ platform: "linkedin" }).where(eq(schema.channels.id, channelId));
    await expect(publishPost({ postId, channelId, when: "now", format: "article" }, WS, fakeRegister)).rejects.toThrow("articleUrl");
    expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
    await db.execute((await import("drizzle-orm")).sql`update posts set article_url = 'https://example.com/article' where id = ${postId} and workspace_id = ${WS}`);
    const result = await publishPost({ postId, channelId, when: "now" }, WS, fakeRegister);
    expect(result.delivery.format).toBe("article");
    expect((result.delivery.payload as { options: { articleUrl: string } }).options.articleUrl).toBe("https://example.com/article");
  });
});

it.skipIf(!TEST_DB)("rejects article content without its source and multiple article thumbnails before delivery", async () => {
  const { channelId, postId } = await fixtures({ platform: "linkedin", title: "Title", video_url: null });
  await db.update(schema.channels).set({ platform: "linkedin" }).where(eq(schema.channels.id, channelId));
  const row = (await db.query.posts.findFirst({ where: eq(schema.posts.id, postId) }))!;
  await db.update(schema.content).set({ content_type: "article" }).where(eq(schema.content.id, row.content_id!));
  await expect(publishPost({ postId, channelId, when: "now" }, WS, fakeRegister)).rejects.toThrow("articleUrl");
  await db.update(schema.posts).set({ article_url: "https://example.com/article", media_urls: ["https://example.com/one.png", "https://example.com/two.png"] }).where(eq(schema.posts.id, postId));
  await expect(publishPost({ postId, channelId, when: "now" }, WS, fakeRegister)).rejects.toThrow("one thumbnail");
  expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
});

it.each([2, 20])("publishes all %s Threads carousel media in order", async count => {
  const { channelId, postId } = await fixtures({ platform: "threads", media_urls: Array.from({ length: count }, (_, i) => `https://cdn.example/threads-${i}.mp4`) });
  await db.update(schema.channels).set({ platform: "threads" }).where(eq(schema.channels.id, channelId));
  const result = await publishPost({ postId, channelId, when: "2030-01-01T08:00:00Z" }, WS, fakeRegister);
  expect(result.delivery.format).toBe("carousel");
  const refs = (result.delivery.payload as { media: { mediaId: string }[] }).media;
  expect(refs).toHaveLength(count);
  const rows = await db.query.media.findMany({ where: eq(schema.media.workspace_id, WS) });
  expect(refs.map(ref => rows.find(row => row.id === ref.mediaId)?.url)).toEqual(Array.from({ length: count }, (_, i) => `https://cdn.example/threads-${i}.mp4`));
});
it("rejects more than twenty Threads carousel media before scheduling", async () => {
  const { channelId, postId } = await fixtures({ platform: "threads", media_urls: Array(21).fill("https://cdn.example/slide.png") });
  await db.update(schema.channels).set({ platform: "threads" }).where(eq(schema.channels.id, channelId));
  await expect(publishPost({ postId, channelId, when: "2030-01-01T08:00:00Z" }, WS, fakeRegister)).rejects.toThrow("20");
  expect(await db.query.deliveries.findMany({ where: eq(schema.deliveries.workspace_id, WS) })).toHaveLength(0);
});
it.skipIf(!TEST_DB)("schedules TikTok photo posts only from the verified URL prefix", async () => {
  vi.stubEnv("TIKTOK_PULL_URL_PREFIX", "https://media.example/ok/");
  const registerImage: PublishPostDeps = { registerMedia: async (url, workspaceId) => {
    const [m] = await db.insert(schema.media).values({ workspace_id: workspaceId, checksum: `c${Math.random()}`, storage_key: "k", url, kind: "image" }).returning();
    return { id: m!.id };
  } };
  const { channelId, postId } = await fixtures({ platform: "tiktok", video_url: null, media_urls: ["https://media.example/ok/1.jpg", "https://other.example/2.jpg"] });
  await db.update(schema.channels).set({ platform: "tiktok" }).where(eq(schema.channels.id, channelId));
  const row = (await db.query.posts.findFirst({ where: eq(schema.posts.id, postId) }))!;
  await db.update(schema.content).set({ content_type: "carousel" }).where(eq(schema.content.id, row.content_id!));
  await expect(publishPost({ postId, channelId, when: "2030-01-01T08:00:00Z" }, WS, registerImage)).rejects.toMatchObject({ status: 422, message: expect.stringContaining("TIKTOK_PULL_URL_PREFIX") });
  expect(await db.query.deliveries.findMany({ where: eq(schema.deliveries.workspace_id, WS) })).toHaveLength(0);

  await db.update(schema.posts).set({ media_urls: ["https://media.example/ok/1.jpg", "https://media.example/ok/2.webp"] }).where(eq(schema.posts.id, postId));
  expect((await publishPost({ postId, channelId, when: "2030-01-01T08:00:00Z" }, WS, registerImage)).delivery.format).toBe("carousel");
  await db.delete(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS));
  await db.update(schema.posts).set({ media_urls: ["https://media.example/ok/1.jpg"], delivery_id: null }).where(eq(schema.posts.id, postId));
  await db.update(schema.content).set({ content_type: "image" }).where(eq(schema.content.id, row.content_id!));
  expect((await publishPost({ postId, channelId, when: "2030-01-01T08:00:00Z" }, WS, registerImage)).delivery.format).toBe("image");
  vi.unstubAllEnvs();
});

describe("publishPost: content type against the single file", () => {
  const library = (kind: string, status: "ready" | "ingesting" = "ready", mime: string | null = null): PublishPostDeps => ({
    registerMedia: async (url, workspaceId) => {
      const [m] = await db.insert(schema.media)
        .values({ workspace_id: workspaceId, checksum: `c${Math.random()}`, storage_key: "k", url, kind, status, mime })
        .returning();
      return { id: m!.id };
    },
  });
  async function typed(contentType: string | null, url: string, platform: "instagram" | "facebook" | "youtube" = "instagram") {
    const ids = await fixtures({ platform, video_url: null, media_url: url, cover_url: null, title: "T" });
    await db.update(schema.channels).set({ platform }).where(eq(schema.channels.id, ids.channelId));
    await db.update(schema.content).set({ content_type: contentType }).where(eq(schema.content.workspace_id, WS));
    return ids;
  }
  const refused = async (ids: { postId: string; channelId: string }, deps: PublishPostDeps, message: string, when = "now") => {
    if (!TEST_DB) return;
    const files = () => db.select({ id: schema.media.id }).from(schema.media).where(eq(schema.media.workspace_id, WS));
    const before = await files();
    await expect(publishPost({ ...ids, when }, WS, deps)).rejects.toMatchObject({ status: 422, message });
    expect(await files()).toEqual(before);
    expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
  };
  const VIDEO = 'This is a video. Set contentType to "video" or "reel".';
  const IMAGE = 'This is an image. Set contentType to "image".';

  it.each(["instagram", "facebook"] as const)("%s: a video sent as post is refused", async (platform) => {
    if (!TEST_DB) return;
    await refused(await typed("post", "https://cdn/x.mp4?v=1", platform), library("video"), VIDEO);
  });

  it.each(["image", "photo", "Feed_Post "])("a scheduled video typed %j is refused", async (type) => {
    if (!TEST_DB) return;
    await refused(await typed(type, "https://cdn/x.mp4"), library("video"), VIDEO, "2030-01-01T08:00:00Z");
  });

  it("uses the kind stored in the library when the address has no extension", async () => {
    if (!TEST_DB) return;
    const inLibrary = library("video");
    await inLibrary.registerMedia("https://cdn/asset", WS);
    await refused(await typed("post", "https://cdn/asset"), inLibrary, VIDEO);
  });

  it("uses the extension while the file is not in the library yet", async () => {
    if (!TEST_DB) return;
    await refused(await typed("post", "https://cdn/x.mov"), library("", "ingesting"), VIDEO);
  });

  it.each(["video", "reel", "short"])("an image typed %s is refused", async (type) => {
    if (!TEST_DB) return;
    await refused(await typed(type, "https://cdn/x.jpg"), library("image"), IMAGE);
  });

  it.each([
    ["reel", "https://cdn/x.mp4", "video", "ready"],
    ["post", "https://cdn/x.jpg", "image", "ready"],
    [null, "https://cdn/x.mp4", "video", "ready"],
    [null, "https://cdn/x.jpg", "image", "ready"],
    ["post", "https://cdn/asset", "", "ingesting"],
    ["story", "https://cdn/x.mp4", "video", "ready"],
  ] as const)("accepts type %s with %s as before", async (type, url, kind, status) => {
    if (!TEST_DB) return;
    const { delivery } = await publishPost({ ...(await typed(type, url)), when: "now" }, WS, library(kind, status));
    expect(delivery.status).toBe("scheduled");
  });

  it.each(["image", "photo", "post", "feed_post"])("YouTube still takes a video typed %s", async (type) => {
    if (!TEST_DB) return;
    const { delivery } = await publishPost({ ...(await typed(type, "https://cdn/x.mp4", "youtube")), when: "now" }, WS, library("video"));
    expect(["short", "video"]).toContain(delivery.format);
  });

  it("YouTube refuses an image typed video", async () => {
    if (!TEST_DB) return;
    await refused(await typed("video", "https://cdn/x.jpg", "youtube"), library("image"), IMAGE);
  });

  it.each([
    ["https://cdn/asset", "image", "image/gif", "ready"],
    ["https://cdn/x.gif?v=1", "", null, "ingesting"],
  ] as const)("leaves a GIF (%s) typed video as before", async (url, kind, mime, status) => {
    if (!TEST_DB) return;
    const { delivery } = await publishPost({ ...(await typed("video", url)), when: "now" }, WS, library(kind, status, mime));
    expect(delivery.status).toBe("scheduled");
  });

  it("an explicit format still decides over the content type", async () => {
    if (!TEST_DB) return;
    const { delivery } = await publishPost({ ...(await typed("post", "https://cdn/x.mp4")), when: "now", format: "reel" }, WS, library("video"));
    expect(delivery.format).toBe("reel");
  });
});

describe("publishPost: carousel limit", () => {
  it("says the same sentence as the provider check for 11 media on Instagram", async () => {
    if (!TEST_DB) return;
    const media_urls = Array.from({ length: 11 }, (_, i) => `https://cdn/${i}.jpg`);
    const { channelId, postId } = await fixtures({ video_url: null, media_urls });
    await expect(publishPost({ postId, channelId, when: "now" }, WS, fakeRegister))
      .rejects.toMatchObject({ status: 422, message: "A carousel can have up to 10 photos or videos." });
  });
});

// A platform whose `image` format takes several files (LinkedIn) gets all of them in one post.
describe.skipIf(!TEST_DB)("publishPost: several photos in one post", () => {
  const photos = (count: number) => Array.from({ length: count }, (_, i) => `https://cdn.example/photo-${count - i}.png`);
  const byExtension: PublishPostDeps = { registerMedia: async (url, workspaceId) => {
    const [m] = await db.insert(schema.media).values({ workspace_id: workspaceId, checksum: `c${Math.random()}`, storage_key: "k", url, kind: url.endsWith(".mp4") ? "video" : "image" }).returning();
    return { id: m!.id };
  } };
  async function linkedin(urls: string[], type = "carousel") {
    const ids = await fixtures({ platform: "linkedin", video_url: null, media_urls: urls });
    await db.update(schema.channels).set({ platform: "linkedin" }).where(eq(schema.channels.id, ids.channelId));
    const row = (await db.query.posts.findFirst({ where: eq(schema.posts.id, ids.postId) }))!;
    await db.update(schema.content).set({ content_type: type }).where(eq(schema.content.id, row.content_id!));
    return ids;
  }
  const publish = (ids: { postId: string; channelId: string }) => publishPost({ ...ids, when: "now" }, WS, byExtension);
  const sentUrls = async (deliveryId: string) => {
    const delivery = (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, deliveryId) }))!;
    const rows = await db.query.media.findMany({ where: eq(schema.media.workspace_id, WS) });
    return (delivery.payload as { media: { mediaId: string }[] }).media.map(ref => rows.find(row => row.id === ref.mediaId)?.url);
  };

  it("uploads three photos and posts them as one multiImage in list order", async () => {
    const urls = photos(3);
    const { delivery } = await publish(await linkedin(urls));
    const ssrf = await import("@/lib/media/ssrf");
    const downloaded: string[] = [];
    const download = vi.spyOn(ssrf, "safeFetch").mockImplementation(async url => { downloaded.push(String(url)); return new Response(new Uint8Array([1]), { headers: { "content-length": "1" } }); });
    let uploads = 0;
    let body: { content?: unknown } = {};
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/rest/images?action=initializeUpload")) { uploads++; return Response.json({ value: { image: `urn:li:image:I${uploads}`, uploadUrl: `https://www.linkedin.com/dms-uploads/I${uploads}` } }); }
      if (url.endsWith("/rest/posts")) { body = JSON.parse(String(init?.body)); return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:1" } }); }
      return new Response(null, { status: 201 });
    }));
    try {
      const { processPublish } = await import("@/lib/deliveries/publish-worker");
      await processPublish({ postId: delivery.id }, { logger: console, job: { attempts: 1, max_attempts: 5 } } as never);
    } finally { download.mockRestore(); vi.unstubAllGlobals(); }
    expect(uploads).toBe(3);
    expect(downloaded).toEqual(urls);
    expect(body.content).toEqual({ multiImage: { images: [1, 2, 3].map(i => ({ id: `urn:li:image:I${i}` })) } });
  });

  it.each(["carousel", "image", "video"])("takes nine photos of content typed %s", async type => {
    const urls = photos(9);
    const { delivery } = await publish(await linkedin(urls, type));
    expect(delivery.format).toBe("image");
    expect(await sentUrls(delivery.id)).toEqual(urls);
  });

  it.each([
    ["ten photos", photos(10), "A post can have up to 9 photos."],
    ["a photo with a video", ["https://cdn.example/a.png", "https://cdn.example/b.mp4"], "Several files in one post must all be photos (up to 9)."],
  ])("refuses %s before anything is queued", async (_name, urls, message) => {
    await expect(publish(await linkedin(urls))).rejects.toMatchObject({ status: 422, message });
    expect(await db.query.deliveries.findMany({ where: eq(schema.deliveries.workspace_id, WS) })).toHaveLength(0);
  });

  it("keeps every photo when the media of a scheduled post is edited", async () => {
    const ids = await linkedin(photos(2));
    const { delivery } = await publishPost({ ...ids, when: "2030-01-01T08:00:00Z" }, WS, byExtension);
    const urls = photos(4);
    const { patchPost } = await import("./service");
    vi.stubGlobal("fetch", vi.fn());
    // The edit registers media itself, so the new files are already in the library.
    for (const url of urls) await byExtension.registerMedia(url, WS);
    await patchPost(ids.postId, WS, { mediaUrls: urls });
    vi.unstubAllGlobals();
    expect(await sentUrls(delivery.id)).toEqual(urls);
    await patchPost(ids.postId, WS, { description: "new words" });
    expect(await sentUrls(delivery.id)).toEqual(urls);
  });
});

describe("publishPost with a PDF document", () => {
  async function document({ platform = "linkedin", contentType = "document", kind = "document", url = "https://cdn/guide.pdf", status = "ready" as "ready" | "ingesting" } = {}) {
    const [channel] = await db.insert(schema.channels).values({
      workspace_id: WS, platform: platform as "linkedin", platform_id: `acct-${Math.random()}`, connection_mode: "manual_token",
      token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "wh",
    }).returning();
    if (url) await db.insert(schema.media).values({ workspace_id: WS, checksum: `c${Math.random()}`, storage_key: "k", url, kind, status });
    const [c] = await db.insert(schema.content).values({ workspace_id: WS, title: "Guide", content_type: contentType || null }).returning();
    const [post] = await db.insert(schema.posts).values({ workspace_id: WS, content_id: c!.id, platform, description: "hi", media_url: url || null, status: "planned" }).returning();
    return publishPost({ postId: post!.id, channelId: channel!.id, when: "now" }, WS);
  }

  it.each(["document", ""])("queues a LinkedIn document delivery (content type '%s')", async (contentType) => {
    if (!TEST_DB) return;
    const { delivery } = await document({ contentType });
    expect(delivery.format).toBe("document");
    expect(delivery.payload).toMatchObject({ format: "document", title: "Guide", caption: "hi" });
  });

  it.each([
    ["another platform", { platform: "facebook" }, "A PDF works only on LinkedIn."],
    ["another platform without a set type", { platform: "telegram", contentType: "" }, "A PDF works only on LinkedIn."],
    ["another content type", { contentType: "image" }, 'This is a PDF. Set contentType to "document".'],
    ["an image as a document", { kind: "image", url: "https://cdn/a.png" }, "A document post takes one PDF file."],
    ["a document without a file", { url: "" }, "Post has no media to publish"],
  ])("stops %s", async (_name, options, message) => {
    if (!TEST_DB) return;
    await expect(document(options)).rejects.toMatchObject({ status: 422, message: expect.stringContaining(message) });
    expect(await db.query.deliveries.findMany({ where: eq(schema.deliveries.workspace_id, WS) })).toHaveLength(0);
  });
});

it("two PDFs without a content type are refused for their number", async () => {
  const { documentProblem } = await import("@/lib/media/kinds");
  expect(documentProblem("linkedin", "carousel", ["document", "document"])).toBe("A document post takes exactly one PDF.");
});

describe("publishPost: the cover must be a picture", () => {
  const cover = async (kind: string, url: string) => db.insert(schema.media)
    .values({ workspace_id: WS, checksum: `c${Math.random()}`, storage_key: "k", url, kind });

  it.each(["document", "video"])("refuses a library %s as the cover", async (kind) => {
    if (!TEST_DB) return;
    const ids = await fixtures({ cover_url: "https://cdn/file" });
    await cover(kind, "https://cdn/file");
    await expect(publishPost({ ...ids, when: "now" }, WS, fakeRegister)).rejects.toMatchObject({ status: 422, message: expect.stringContaining("cover must be an image") });
    expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
  });

  it("refuses the address a library PDF was imported from", async () => {
    if (!TEST_DB) return;
    const ids = await fixtures({ cover_url: "https://source/file" });
    const [file] = await db.insert(schema.media).values({ workspace_id: WS, checksum: "imported", storage_key: "k", url: "https://cdn/imported", kind: "document" }).returning();
    await db.insert(schema.media).values({ workspace_id: WS, checksum: "pending:1", storage_key: "", url: "", kind: "", source_url: "https://source/file", canonical_id: file!.id });
    await expect(publishPost({ ...ids, when: "now" }, WS, fakeRegister)).rejects.toMatchObject({ status: 422 });
  });

  it("takes a library picture as the cover", async () => {
    if (!TEST_DB) return;
    const ids = await fixtures({ cover_url: "https://cdn/file" });
    await cover("image", "https://cdn/file");
    expect((await publishPost({ ...ids, when: "now" }, WS, fakeRegister)).delivery.status).toBe("scheduled");
  });
});
