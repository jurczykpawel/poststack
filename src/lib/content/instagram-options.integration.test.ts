import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobHelpers } from "graphile-worker";
import { eq, sql } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");
let service: typeof import("./service");
let publish: typeof import("./publish");
let compose: typeof import("./compose");
let processPublish: typeof import("@/lib/deliveries/publish-worker").processPublish;
let parse: typeof import("./schemas").postCreate;
let gate: typeof import("@/lib/license/gate");
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let WS = "";
const helpers = { logger: { info() {}, error() {} } } as unknown as JobHelpers;

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "test-encryption-key-at-least-32-characters-long";
  process.env.JWT_SECRET ??= "test-secret-at-least-32-characters-long";
  process.env.APP_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  schema = await import("@/db/schema");
  service = await import("./service");
  publish = await import("./publish");
  compose = await import("./compose");
  gate = await import("@/lib/license/gate");
  ({ postCreate: parse } = await import("./schemas"));
  ({ encryptTokens } = await import("@/lib/crypto"));
  ({ processPublish } = await import("@/lib/deliveries/publish-worker"));
  const { seedWorkspace } = await import("../../../tests/helpers/workspace");
  WS = await seedWorkspace(db, schema, { slug: `igopts-${Date.now()}` });
});
beforeEach(async () => { if (TEST_DB) await licenseInstance(); });
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  if (!TEST_DB) return;
  await gate.clearLicense();
  await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
  await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS));
  await db.$client.end();
});

async function channel(platform: "instagram" | "facebook" = "instagram", extra: Partial<typeof schema.channels.$inferInsert> = {}) {
  const [row] = await db.insert(schema.channels).values({
    workspace_id: WS, platform, platform_id: `acct-${Math.random()}`, connection_mode: "manual_token",
    token_encrypted: "x", webhook_secret: "wh", ...extra,
  }).returning();
  return row!;
}

/** Registry rows of the kind the file name says. */
const deps = () => ({ registerMedia: async (url: string, workspaceId: string) => {
  const [m] = await db.insert(schema.media).values({ workspace_id: workspaceId, checksum: `c${Math.random()}`, storage_key: "k", url, kind: url.endsWith(".mp4") ? "video" : "image" }).returning();
  return { id: m!.id };
} });

const video = { videoUrl: "https://cdn/a.mp4" };
const image = { mediaUrl: "https://cdn/a.png" };
const slides = { mediaUrls: ["https://cdn/a.png", "https://cdn/b.mp4", "https://cdn/c.png"] };

async function post(fields: Record<string, unknown>, contentType?: string, platform = "instagram") {
  const content = await service.createContent({ title: "t", ...(contentType ? { contentType } : {}) }, WS);
  return service.createPost(parse.parse({ platform, contentId: content.id, ...fields }), WS);
}

async function prepare(fields: Record<string, unknown>, contentType?: string, platform: "instagram" | "facebook" = "instagram") {
  const row = await post(fields, contentType, platform);
  return publish.preparePublishRequest(row, (await channel(platform)).id, WS, deps());
}

describe.skipIf(!TEST_DB)("Instagram post options", () => {
  it("stores trimmed, lower-case, unique logins and reads all three back; null clears", async () => {
    const row = await post({ ...image, instagramCollaborators: [" @Brand.Two", "brand.two", "brand_three "], instagramAltTexts: ["Bike", null], instagramTrialReel: "performance" });
    expect(await service.getPost(row.id, WS)).toMatchObject({ instagram_collaborators: ["brand.two", "brand_three"], instagram_alt_texts: ["Bike", null], instagram_trial_reel: "performance" });
    const cleared = await service.patchPost(row.id, WS, { instagramCollaborators: null, instagramAltTexts: null, instagramTrialReel: null });
    expect(cleared).toMatchObject({ instagram_collaborators: null, instagram_alt_texts: null, instagram_trial_reel: null });
  });

  it.each([
    { instagramCollaborators: ["a", "b", "c", "d"] },
    { instagramCollaborators: ["no spaces"] },
    { instagramCollaborators: ["@@twice"] },
    { instagramCollaborators: ["x".repeat(31)] },
    { instagramAltTexts: ["x".repeat(1001)] },
    { instagramAltTexts: ["😀".repeat(1001)] },
    { instagramAltTexts: Array(11).fill("a") },
    { instagramTrialReel: "auto" },
  ])("refuses %o", (fields) => {
    expect(parse.safeParse({ platform: "instagram", ...fields }).success).toBe(false);
  });

  it("needs PRO to save collaborators, not the other two", async () => {
    await gate.clearLicense();
    const refused = { instagramCollaborators: ["a"] };
    await expect(post({ ...image, ...refused })).rejects.toBeInstanceOf(gate.ProRequiredError);
    const free = await post({ ...image, instagramCollaborators: [], instagramAltTexts: ["Bike"], instagramTrialReel: "manual" });
    await expect(service.patchPost(free.id, WS, refused)).rejects.toBeInstanceOf(gate.ProRequiredError);
    const before = await db.$count(schema.content);
    await expect(compose.composeContent({ brand: "b", title: "t", mediaUrl: image.mediaUrl, posts: [{ platform: "instagram", ...refused }] }, WS)).rejects.toBeInstanceOf(gate.ProRequiredError);
    expect(await db.$count(schema.content)).toBe(before);
  });

  it("carries compose choices onto the post", async () => {
    const { postIds } = await compose.composeContent({ brand: "b", title: "t", contentType: "image", mediaUrl: image.mediaUrl,
      posts: [{ platform: "instagram", instagramCollaborators: ["@A"], instagramAltTexts: ["Bike"], instagramTrialReel: null }] }, WS);
    expect(await service.getPost(postIds[0]!, WS)).toMatchObject({ instagram_collaborators: ["a"], instagram_alt_texts: ["Bike"] });
  });

  it("puts the choices into the Instagram request", async () => {
    expect((await prepare({ ...slides, instagramCollaborators: ["a"], instagramAltTexts: ["First", null, "Third"] })).options)
      .toMatchObject({ collaborators: ["a"], altTexts: ["First", null, "Third"] });
    expect((await prepare({ ...video, instagramTrialReel: "manual" })).options).toMatchObject({ trialReel: "manual" });
    const plain = await prepare({ ...image, instagramCollaborators: [], instagramAltTexts: [null] });
    expect(Object.keys(plain.options!)).toEqual(["mediaKind"]);
  });

  it("leaves them out on another platform", async () => {
    const request = await prepare({ ...video, instagramCollaborators: ["a"], instagramAltTexts: ["x"], instagramTrialReel: "manual" }, "reel", "facebook");
    expect(Object.keys(request.options!)).toEqual(["mediaKind"]);
  });

  it.each([
    ["collaborators on a Story", { ...image, instagramCollaborators: ["a"] }, "story", "A Story cannot have collaborators."],
    ["a trial reel that is an image", { ...image, instagramTrialReel: "manual" }, "image", "Only a reel can be a trial reel."],
    ["a trial reel with collaborators", { ...video, instagramTrialReel: "manual", instagramCollaborators: ["a"] }, "reel", "A trial reel cannot have collaborators."],
    ["alt text on a video", { ...video, instagramAltTexts: ["x"] }, "reel", "Alt text works only on images: remove it from media 1."],
    ["alt text on a carousel video", { ...slides, instagramAltTexts: [null, "x"] }, "carousel", "Alt text works only on images: remove it from media 2."],
    ["alt text without a file", { ...image, instagramAltTexts: [null, "x"] }, "image", "Alt text works only on images: remove it from media 2."],
  ])("refuses %s", async (_name, fields, contentType, message) => {
    await expect(prepare(fields, contentType)).rejects.toMatchObject({ status: 422, message });
  });

  it("updates a scheduled delivery: kinds follow each slide and clearing removes the option", async () => {
    const row = await post({ ...slides, instagramCollaborators: ["a"], instagramAltTexts: ["First"] });
    const ig = await channel("instagram", { platform: "instagram" });
    const { delivery } = await publish.publishPost({ postId: row.id, channelId: ig.id, when: new Date(Date.now() + 3600_000).toISOString() }, WS, deps());
    await service.patchPost(row.id, WS, { instagramAltTexts: [null, null, "Third"], instagramCollaborators: null });
    const [updated] = await db.select().from(schema.deliveries).where(eq(schema.deliveries.id, delivery.id));
    const payload = updated!.payload as import("@/lib/providers/types").PublishRequest;
    expect(payload.options).toEqual({ mediaKind: "image", altTexts: [null, null, "Third"] });
    expect(payload.media).toEqual((delivery.payload as typeof payload).media);
  });
});

/** An Instagram delivery due now, published by the worker against a stubbed Graph API. */
async function due(options: Record<string, unknown>, extra: { autoStory?: boolean } = {}, answer?: () => Response) {
  const ig = await channel("instagram", { token_encrypted: encryptTokens({ access_token: "T" }), default_auto_story: true, default_auto_story_mode: "media" });
  const media = await deps().registerMedia("https://cdn/a.mp4", WS);
  const [delivery] = await db.insert(schema.deliveries).values({
    workspace_id: WS, channel_id: ig.id, format: "reel", status: "scheduled", scheduled_at: sql`now()`, run_at: sql`now()`,
    payload: { format: "reel", media: [{ mediaId: media.id }], options, ...extra },
  }).returning();
  const bodies: Record<string, string>[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json({ status_code: "FINISHED" });
    bodies.push(Object.fromEntries(init.body as URLSearchParams));
    return answer?.() ?? Response.json({ id: "1" });
  }));
  await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
  await processPublish({ postId: delivery!.id }, helpers);
  const [done] = await db.select().from(schema.deliveries).where(eq(schema.deliveries.id, delivery!.id));
  const stories = await db.execute(sql`select 1 from graphile_worker._private_jobs where key = ${`auto-story:${delivery!.id}`}`);
  const [after] = await db.select().from(schema.channels).where(eq(schema.channels.id, ig.id));
  return { done: done!, bodies, story: stories.rows.length === 1, channel: after! };
}

describe.skipIf(!TEST_DB)("publishing with Instagram options", () => {
  it("drops collaborators once the licence has lapsed and still publishes", async () => {
    expect((await due({ collaborators: ["a"] })).bodies[0]!.collaborators).toBe('["a"]');
    await gate.clearLicense();
    const lapsed = await due({ collaborators: ["a"] });
    expect(lapsed.done.status).toBe("sent");
    expect(lapsed.bodies[0]).not.toHaveProperty("collaborators");
  });

  it("does not let the channel default Story show a trial reel; the post's own choice still does", async () => {
    expect((await due({})).story).toBe(true);
    expect((await due({ trialReel: "manual" })).story).toBe(false);
    expect((await due({ trialReel: "manual" }, { autoStory: true })).story).toBe(true);
  });

  it("fails for good with Meta's sentence and leaves the channel connected", async () => {
    const result = await due({ collaborators: ["abc"] }, {}, () => Response.json({ error: { message: "Invalid parameter", code: 110, error_subcode: 2207018, error_user_msg: "The following user(s) cannot be accessed: abc" } }, { status: 400 }));
    expect(result.done).toMatchObject({ status: "failed", last_error: "Instagram: The following user(s) cannot be accessed: abc", attempts: 1 });
    expect(result.channel.status).toBe("active");
  });
});
