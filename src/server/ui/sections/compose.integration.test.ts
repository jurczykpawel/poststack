import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { users, workspaces, channels, brands, content, posts, rateLimitCounters, sequences, auditLogs, media, deliveries } from "@/db/schema";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const creatorInfo = {
  creator_nickname: "Creator TT3", creator_avatar_url: "", privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"],
  comment_disabled: true, duet_disabled: false, stitch_disabled: true, max_video_post_duration_sec: 60,
};
const mediaBytes = "tt3-video-fixture";
vi.mock("@/lib/media/ssrf", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/media/ssrf")>(),
  safeFetch: vi.fn(async () => new Response("tt3-video-fixture", { headers: { "content-type": "video/mp4" } })),
}));

const TEST_DB = process.env.TEST_DATABASE_URL;
const EMAIL = "compose-ui@example.test";
const PASSWORD = "supersecret123";

let db: typeof import("@/lib/db").db;
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let closeQueue: typeof import("@/lib/queue/client").closeQueue;
let app: Hono;
let cookie = "";
let workspaceId = "";

function cookieFrom(res: Response): string {
  const sc = res.headers.get("set-cookie") ?? "";
  const m = sc.match(/session=[^;]+/);
  return m ? m[0] : "";
}

beforeAll(async () => {
  if (!TEST_DB) return;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === "https://open.tiktokapis.com/v2/post/publish/creator_info/query/") {
      const token = new Headers(init?.headers).get("Authorization");
      return Response.json(token?.includes("cannot-post")
        ? { error: { code: "spam_risk_too_many_posts" } }
        : { data: creatorInfo, error: { code: "ok" } });
    }
    throw new Error("HTTP unavailable in this test");
  }));
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.REGISTRATION_ENABLED = "true";
  delete process.env.ALTCHA_HMAC_KEY;
  ({ db } = await import("@/lib/db"));
  ({ encryptTokens } = await import("@/lib/crypto"));
  ({ closeQueue } = await import("@/lib/queue/client"));
  const { buildApp } = await import("../../app");
  app = buildApp();
  await licenseInstance(); // all-access (publishing entitled)

  const prior = await db.query.users.findFirst({
    where: eq(users.email, EMAIL),
    columns: {},
    with: { workspaceMembers: { columns: { workspace_id: true } } },
  });
  for (const m of prior?.workspaceMembers ?? []) {
    await db.delete(workspaces).where(eq(workspaces.id, m.workspace_id));
  }
  await db.delete(users).where(eq(users.email, EMAIL));
  await db.delete(rateLimitCounters); // the register rate-limit is DB-backed + shared across files
  await db.delete(workspaces); // single-tenant test — clear leftover workspaces so register isn't multitenant-locked (pro lacks multi_workspace)
  const res = await app.request("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  cookie = cookieFrom(res);
  const user = await db.query.users.findFirst({
    where: eq(users.email, EMAIL),
    columns: {},
    with: { workspaceMembers: { columns: { workspace_id: true }, limit: 1 } },
  });
  workspaceId = user!.workspaceMembers[0].workspace_id;

  // A brand with an Instagram + YouTube channel so the compose page lists those platforms.
  await db.insert(brands).values({ workspace_id: workspaceId, key: "techskills.academy", name: "Tech Skills Academy" });
  await db.insert(channels).values([
    { workspace_id: workspaceId, platform: "instagram", platform_id: "ig1", display_name: "@tsa", brand_key: "techskills.academy", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "w1", status: "active" },
    { workspace_id: workspaceId, platform: "youtube", platform_id: "UC1", display_name: "TSA YT", brand_key: "techskills.academy", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "w2", status: "active" },
    { workspace_id: workspaceId, platform: "tiktok", platform_id: "tt3", display_name: "TT3", brand_key: "techskills.academy", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "w3", status: "active" },
  ]);
  await db.insert(media).values({ workspace_id: workspaceId, checksum: createHash("sha256").update(mediaBytes).digest("hex"), storage_key: "tt3.mp4", url: "https://cdn.example.test/tt3.mp4", kind: "video", mime: "video/mp4", size: mediaBytes.length, duration_sec: 30, width: 1080, height: 1920, status: "ready" });
});

afterAll(async () => {
  if (!TEST_DB) return;
  if (workspaceId) await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.email, EMAIL));
  if (closeQueue) await closeQueue();
  await db.$client.end();
  vi.unstubAllGlobals();
});

describe("unified Compose section", () => {
  it("suggests only the connected Instagram accounts as collaborators", async () => {
    if (!TEST_DB) return;
    const other = (name: string, deleted_at: Date | null) => ({ workspace_id: workspaceId, platform: "instagram" as const, platform_id: `ig-${name}`, username: name,
      display_name: name, token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: `w-${name}`, status: "active" as const, deleted_at });
    const added = await db.insert(channels).values([other("still.here", null), other("removed.one", new Date())]).returning({ id: channels.id });
    try {
      const out = await (await app.request("/compose", { headers: { cookie } })).text();
      const data = JSON.parse(/id="ps-compose-data"[^>]*>([\s\S]*?)<\/script>/.exec(out)![1]!);
      const instagram = data["techskills.academy"].platforms.find((p: { platform: string }) => p.platform === "instagram");
      expect(instagram.collaboratorIdeas).toEqual(["still.here"]);
    } finally {
      for (const { id } of added) await db.delete(channels).where(eq(channels.id, id));
    }
  });

  it("keeps the schedule warning with the sticky publish controls", async () => {
    if (!TEST_DB) return;
    const out = await (await app.request("/compose", { headers: { cookie } })).text();
    const controls = out.slice(out.indexOf('<div class="compose-pubbar"'), out.indexOf('</form>', out.indexOf('<div class="compose-pubbar"')));
    expect(controls).toContain('x-text="scheduleNotice"');
  });

  it("explains how to assign channels for an empty brand", async () => {
    if (!TEST_DB) return;
    await db.insert(brands).values({ workspace_id: workspaceId, key: "empty", name: "Empty brand" });
    const out = await (await app.request("/compose", { headers: { cookie } })).text();
    expect(out).toContain('x-show="brand &amp;&amp; availPlatforms.length === 0"');
    expect(out).toContain('This brand has no channels');
    expect(out).toContain('href="/brands"');
  });

  it("renders a labeled media URL and stacks media fields on narrow screens", async () => {
    if (!TEST_DB) return;
    const out = await (await app.request("/compose", { headers: { cookie } })).text();
    expect(out).toMatch(/<label x-show="type !== 'text'" class="fld grow"><span>Media URL<\/span><input type="url"/);
    const css = readFileSync("src/server/ui/static/admin.css", "utf8");
    expect(css).toMatch(/@media \(max-width: 600px\)\s*\{\s*\.media-row, \.media-fields \.fld-row\s*\{[^}]*flex-direction: column/);
    expect(css).toMatch(/\.media-fields \.fld-row \.fld\s*\{[^}]*flex: 1 1 auto/);
  });

  it("redirects to login without a session", async () => {
    if (!TEST_DB) return;
    expect((await app.request("/compose")).status).toBe(302);
  });

  it("renders the authoring page with the Alpine component + embedded brand data", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/compose", { headers: { cookie } });
    expect(res.status).toBe(200);
    const out = await res.text();
    expect(out).toContain("psCompose(");
    expect(out).toContain("ps-compose-data");
    expect(out).toContain("Create &"); // primary action
    expect(out).toContain("Tech Skills Academy"); // brand embedded
    expect(out).toContain('<option value="techskills.academy">Tech Skills Academy</option>');
    expect(out).toContain("instagram"); // available platform embedded
  });

  it("POST creates a draft content + planned posts and redirects to the cockpit", async () => {
    if (!TEST_DB) return;
    const payload = {
      brand: "techskills.academy",
      title: "AI w terminalu",
      contentType: "reel",
      mediaUrl: "https://cdn/reel.mp4",
      coverUrl: "https://cdn/cover.png",
      baseDescription: "Base caption",
      baseHashtags: "#ai",
      language: "pl",
      posts: [{ platform: "instagram" }, { platform: "youtube", description: "YT caption" }],
    };
    const res = await app.request("/compose", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ payload: JSON.stringify(payload) }),
    });
    expect(res.status).toBe(303);
    const loc = res.headers.get("location")!;
    expect(loc).toMatch(/^\/content\/[0-9a-f-]+$/);

    const id = loc.split("/").pop()!;
    const row = await db.query.content.findFirst({ where: eq(content.id, id) });
    expect(row!.status).toBe("draft");
    expect(row!.profile).toBe("techskills.academy");
    const ps = await db.query.posts.findMany({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id)) });
    expect(ps).toHaveLength(2);
    expect(ps.every(p => p.language === "pl")).toBe(true);
    expect(ps.every((p) => p.status === "planned")).toBe(true);
    expect(ps.find((p) => p.platform === "youtube")!.description).toBe("YT caption");
    expect(ps.find((p) => p.platform === "instagram")!.description).toBe("Base caption");
    expect(ps.every((p) => p.video_url === "https://cdn/reel.mp4")).toBe(true);
  });

  it("POST with a library video as the cover shows the reason and saves nothing", async () => {
    if (!TEST_DB) return;
    const { media } = await import("@/db/schema");
    const url = "https://cdn.example.test/not-a-picture";
    await db.insert(media).values({ workspace_id: workspaceId, checksum: `cv${Math.random()}`, storage_key: "k", url, kind: "video" });
    const res = await app.request("/compose", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ payload: JSON.stringify({ brand: "techskills.academy", title: "Bad cover", contentType: "reel", mediaUrl: "https://cdn/reel.mp4", coverUrl: url, posts: [{ platform: "instagram" }] }) }),
    });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("cover must be an image");
    expect(await db.query.content.findFirst({ where: and(eq(content.workspace_id, workspaceId), eq(content.title, "Bad cover")) })).toBeUndefined();
  });

  it("renders the per-platform Automation section (first comment, auto-story, auto-reply)", async () => {
    if (!TEST_DB) return;
    const out = await (await app.request("/compose", { headers: { cookie } })).text();
    expect(out).toContain("Automation");
    expect(out).toContain("First comment");
    expect(out).toContain("Auto-Story");
    expect(out).toContain("Comment → DM");
    expect(out).toContain("Public reply under the comment");
    expect(out).toContain("Public reply text");
  });

  it("offers a first comment where the platform can take one, with the X limit and cost note", async () => {
    if (!TEST_DB) return;
    await db.insert(brands).values({ workspace_id: workspaceId, key: "fcx", name: "FCX" });
    await db.insert(channels).values([
      { workspace_id: workspaceId, platform: "twitter", platform_id: "x1", display_name: "X1", brand_key: "fcx", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "x1", status: "active" },
      { workspace_id: workspaceId, platform: "threads", platform_id: "th1", display_name: "TH1", brand_key: "fcx", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "th1", status: "active" },
      { workspace_id: workspaceId, platform: "linkedin", platform_id: "li1", display_name: "LI1", brand_key: "fcx", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "li1", status: "active" },
    ]);
    const out = await (await app.request("/compose", { headers: { cookie } })).text();
    const data = JSON.parse(out.match(/<script id="ps-compose-data" type="application\/json">([\s\S]*?)<\/script>/)![1]);
    const comment = Object.fromEntries(data.fcx.platforms.map((p: { platform: string; comment: unknown }) => [p.platform, p.comment]));
    expect(comment.x).toEqual({ max: 280, note: "X charges the app owner for every comment, and more when it contains a link." });
    expect(comment.threads).toMatchObject({ max: 500 });
    expect(comment.linkedin).toBeNull();
  });

  it("POST persists per-post automation (first_comment, auto_story, auto_reply) onto the posts", async () => {
    if (!TEST_DB) return;
    const payload = {
      brand: "techskills.academy",
      title: "Automation post",
      contentType: "reel",
      mediaUrl: "https://cdn/reel.mp4",
      baseDescription: "Base",
      posts: [
        {
          platform: "instagram",
          firstComment: "👇 Comment LINK",
          autoStory: true,
          autoStoryMode: "media",
          autoReply: { keywords: [{ value: "LINK", matchType: "contains" }], dmText: "Here you go!", replyMode: "dm" },
        },
      ],
    };
    const res = await app.request("/compose", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ payload: JSON.stringify(payload) }),
    });
    expect(res.status).toBe(303);
    const id = res.headers.get("location")!.split("/").pop()!;
    const p = (await db.query.posts.findMany({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id)) }))[0];
    expect(p.first_comment).toBe("👇 Comment LINK");
    expect(p.auto_story).toBe(true);
    expect(p.auto_story_mode).toBe("media");
    expect((p.auto_reply as { dmText?: string } | null)?.dmText).toBe("Here you go!");
  });

  // SEQTRIGGER1: an auto-reply can enroll the commenter into a drip sequence.
  it("offers the sequence enroll option and persists a sequence auto_reply", async () => {
    if (!TEST_DB) return;
    const [seq] = await db.insert(sequences)
      .values({ workspace_id: workspaceId, name: "Welcome drip", status: "active", steps: [{ type: "message", content: "hi" }] })
      .returning({ id: sequences.id });

    // The compose page advertises the enroll option + the active sequence in its embedded JSON.
    const out = await (await app.request("/compose", { headers: { cookie } })).text();
    expect(out).toContain("Enroll in a sequence");
    expect(out).toContain("Welcome drip");

    const payload = {
      brand: "techskills.academy",
      title: "Sequence enroll post",
      contentType: "reel",
      mediaUrl: "https://cdn/reel.mp4",
      posts: [
        { platform: "instagram", autoReply: { keywords: [{ value: "KURS", matchType: "contains" }], responseType: "sequence", sequenceId: seq!.id } },
      ],
    };
    const res = await app.request("/compose", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ payload: JSON.stringify(payload) }),
    });
    expect(res.status).toBe(303);
    const id = res.headers.get("location")!.split("/").pop()!;
    const p = (await db.query.posts.findMany({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id)) }))[0];
    const ar = p.auto_reply as { responseType?: string; sequenceId?: string } | null;
    expect(ar?.responseType).toBe("sequence");
    expect(ar?.sequenceId).toBe(seq!.id);
  });

  it("renders the Publish section (draft / now / schedule)", async () => {
    if (!TEST_DB) return;
    const out = await (await app.request("/compose", { headers: { cookie } })).text();
    expect(out).toContain(">Draft<");
    expect(out).toContain("Publish now");
    expect(out).toContain("Schedule");
  });

  it("POST with publish.mode=now still creates the draft + redirects (publish attempted best-effort)", async () => {
    if (!TEST_DB) return;
    const payload = {
      brand: "techskills.academy",
      title: "Publish-from-compose",
      contentType: "reel",
      mediaUrl: "https://cdn/reel.mp4",
      baseDescription: "Base",
      posts: [{ platform: "instagram" }],
      publish: { mode: "now" },
    };
    const res = await app.request("/compose", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ payload: JSON.stringify(payload) }),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/^\/content\/[0-9a-f-]+$/);
    const id = res.headers.get("location")!.split("/").pop()!;
    expect((await db.query.posts.findMany({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id)) }))).toHaveLength(1);
  });

  it("rejects a malformed payload with 400", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/compose", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ payload: JSON.stringify({ title: "x" }) }),
    });
    expect(res.status).toBe(400);
  });
});

const pageHtml = async () => (await app.request("/compose", { headers: { cookie } })).text();
describe("TikTok Compose controls", () => {
  it.each([
    ["creator nickname at render", "Creator TT3"],
    ["privacy from creator info", 'x-for="opt in tt.privacyOptionsView"'],
    ["privacy placeholder", "Select who can view"],
    ["comment control", 'x-model="tt.allowComment"'],
    ["duet control", 'x-model="tt.allowDuet"'],
    ["stitch control", 'x-model="tt.allowStitch"'],
    ["interaction explanation", "TikTok account settings"],
    ["commercial disclosure", 'x-model="tt.disclosure"'],
    ["your brand", "Your brand"],
    ["branded content", "Branded content"],
    ["private visibility explanation", "Branded content visibility cannot be set to private"],
    ["music consent", "Music Usage Confirmation"],
    ["branded policy", "Branded Content Policy"],
    ["explicit consent", "I confirm this TikTok submission"],
    ["processing notice", "Processing may take a few minutes"],
    ["playable preview", 'aria-label="TikTok video preview"'],
    ["editable caption", 'aria-label="TikTok caption"'],
    ["automatic schedule disclosure", "Publishes automatically on"],
  ])("renders %s", async (_rule, expected) => {
    expect(await pageHtml()).toContain(expected);
  });

  it.each([
    ["visibility", 'aria-label="YouTube visibility"'],
    ["category", 'aria-label="YouTube category"'],
    ["made for kids without a default", '<option value="">Select…</option><option value="no">'],
    ["license", 'aria-label="YouTube license"'],
    ["chapters editor", "yt.addChapter()"],
    ["translations editor", "yt.addLocalization()"],
    ["age restriction pointer to Studio", "Age restriction, playlists and subtitles"],
  ])("renders the YouTube %s control", async (_rule, expected) => {
    expect(await pageHtml()).toContain(expected);
  });

  it("persists YouTube chapters and film fields from the composer", async () => {
    const payload = { brand: "techskills.academy", title: "Film", contentType: "video", mediaUrl: "https://cdn/film.mp4",
      posts: [{ platform: "youtube", youtubePrivacy: "unlisted", youtubeMadeForKids: false, youtubeLicense: "creativeCommon",
        youtubeEmbeddable: false, youtubeNotifySubscribers: false, youtubeDefaultLanguage: "pl", youtubeRecordingDate: "2026-10-01T00:00:00.000Z",
        youtubeChapters: [{ start: "00:00", title: "A" }, { start: "00:30", title: "B" }, { start: "1:30", title: "C" }],
        youtubeLocalizations: { en: { title: "Film EN" } } }] };
    const res = await app.request("/compose", { method: "POST", headers: { cookie }, body: new URLSearchParams({ payload: JSON.stringify(payload) }) });
    expect(res.status).toBe(303);
    const id = res.headers.get("location")!.split("/").pop()!;
    const [post] = await db.query.posts.findMany({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id)) });
    expect(post).toMatchObject({ youtube_privacy: "unlisted", youtube_made_for_kids: false, youtube_license: "creativeCommon",
      youtube_embeddable: false, youtube_notify_subscribers: false, youtube_default_language: "pl",
      youtube_chapters: [{ start: 0, title: "A" }, { start: 30, title: "B" }, { start: 90, title: "C" }],
      youtube_localizations: { en: { title: "Film EN" } } });
    expect(post!.youtube_recording_date?.toISOString()).toBe("2026-10-01T00:00:00.000Z");
  });

  it("rejects chapters YouTube would ignore", async () => {
    const payload = { brand: "techskills.academy", title: "Film", contentType: "video", mediaUrl: "https://cdn/film.mp4",
      posts: [{ platform: "youtube", youtubeChapters: [{ start: "00:00", title: "A" }, { start: "00:30", title: "B" }] }] };
    const res = await app.request("/compose", { method: "POST", headers: { cookie }, body: new URLSearchParams({ payload: JSON.stringify(payload) }) });
    expect(res.status).toBe(400);
  });

  it("persists TikTok choices from the composer", async () => {
    const payload = { brand: "techskills.academy", title: "TikTok choices", contentType: "video", mediaUrl: "https://cdn/reel.mp4",
      posts: [{ platform: "tiktok", tiktokPublishMode: "direct", tiktokPrivacyLevel: "PUBLIC_TO_EVERYONE",
        tiktokDisableComment: true, tiktokDisableDuet: false, tiktokDisableStitch: true,
        tiktokBrandContentToggle: true, tiktokBrandOrganicToggle: false }] };
    const res = await app.request("/compose", { method: "POST", headers: { cookie }, body: new URLSearchParams({ payload: JSON.stringify(payload) }) });
    expect(res.status).toBe(303);
    const id = res.headers.get("location")!.split("/").pop()!;
    const [post] = await db.query.posts.findMany({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id)) });
    expect(post).toMatchObject({ tiktok_publish_mode: "direct", tiktok_privacy_level: "PUBLIC_TO_EVERYONE",
      tiktok_disable_comment: true, tiktok_disable_duet: false, tiktok_disable_stitch: true,
      tiktok_brand_content_toggle: true, tiktok_brand_organic_toggle: false });
  });

  it.each(["now", "schedule"])("requires explicit consent for %s", async (mode) => {
    const payload = { brand: "techskills.academy", title: "No consent", mediaUrl: "https://cdn/reel.mp4",
      posts: [{ platform: "tiktok", tiktokPublishMode: "direct", tiktokPrivacyLevel: "PUBLIC_TO_EVERYONE" }],
      publish: { mode, at: new Date(Date.now() + 3600000).toISOString() } };
    const res = await app.request("/compose", { method: "POST", headers: { cookie }, body: new URLSearchParams({ payload: JSON.stringify(payload) }) });
    expect(res.status).toBe(400);
  });
});

describe("TikTok Compose submission", () => {
  async function payload() {
    const channel = await db.query.channels.findFirst({ where: eq(channels.platform_id, "tt3") });
    return { brand: "techskills.academy", title: "Confirmed TikTok", contentType: "video", mediaUrl: "https://cdn.example.test/tt3.mp4",
      baseDescription: "Caption", posts: [{ platform: "tiktok", tiktokPublishMode: "direct", tiktokPrivacyLevel: "PUBLIC_TO_EVERYONE",
        tiktokDisableComment: true, tiktokDisableDuet: false, tiktokDisableStitch: true, tiktokBrandContentToggle: false,
        tiktokBrandOrganicToggle: true, tiktokConsent: true, tiktokChannelId: channel!.id, tiktokDisclosure: true }],
      publish: { mode: "schedule", at: new Date(Date.now() + 86400000).toISOString() } };
  }
  async function submit(p: unknown) {
    return app.request("/compose", { method: "POST", headers: { cookie }, body: new URLSearchParams({ payload: JSON.stringify(p) }) });
  }
  it.each(["now", "schedule"])("captures settings and explicit consent for %s", async (mode) => {
    const p = await payload(); p.publish.mode = mode;
    const res = await submit(p); expect(res.status).toBe(303);
    const id = res.headers.get("location")!.split("/").pop()!;
    const [post] = await db.query.posts.findMany({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id)) });
    expect(post.tiktok_brand_organic_toggle).toBe(true);
    expect(post.status).toBe("scheduled");
    if (mode === "schedule") expect(post.scheduled_date!.toISOString()).toBe(p.publish.at);
    const delivery = await db.query.deliveries.findFirst({ where: eq(deliveries.id, post.delivery_id!) });
    expect(delivery!.payload).toMatchObject({ caption: "Caption", options: { publishMode: "direct", privacyLevel: "PUBLIC_TO_EVERYONE", disableComment: true, disableDuet: false, disableStitch: true, brandOrganicToggle: true } });
    const audit = await db.query.auditLogs.findFirst({ where: eq(auditLogs.target_id, id) });
    expect(audit).toMatchObject({ action: "tiktok.submission_confirmed", actor_id: expect.any(String), metadata: { mode, channelId: p.posts[0].tiktokChannelId } });
  });
  it.each(["privacy", "branded-private", "interactions", "disclosure", "channel", "past"])("rejects invalid %s before creating content", async (rule) => {
    const p = await payload();
    if (rule === "privacy") p.posts[0].tiktokPrivacyLevel = "FOLLOWER_OF_CREATOR";
    if (rule === "branded-private") { p.posts[0].tiktokPrivacyLevel = "SELF_ONLY"; p.posts[0].tiktokBrandContentToggle = true; }
    if (rule === "interactions") p.posts[0].tiktokDisableComment = false;
    if (rule === "disclosure") p.posts[0].tiktokBrandOrganicToggle = false;
    if (rule === "channel") p.posts[0].tiktokChannelId = "00000000-0000-4000-8000-000000000000";
    if (rule === "past") p.publish.at = "2000-01-01T00:00:00Z";
    expect((await submit(p)).status).toBe(rule === "past" ? 422 : 400);
  });
  it.each(["direct", "inbox"])("shows cannot-post guidance and rejects %s when the creator cannot post", async (mode) => {
    const p = await payload();
    p.posts[0].tiktokPublishMode = mode;
    await db.update(channels).set({ token_encrypted: encryptTokens({ access_token: "cannot-post" }) }).where(eq(channels.id, p.posts[0].tiktokChannelId));
    try {
      expect(await pageHtml()).toContain('"status":"cannot_post_now"');
      const res = await submit(p); expect(res.status).toBe(400); expect(await res.text()).toContain("Try again later");
    } finally {
      await db.update(channels).set({ token_encrypted: encryptTokens({ access_token: "available-again" }) }).where(eq(channels.id, p.posts[0].tiktokChannelId));
    }
  });
});

it("visually distinguishes unavailable TikTok interactions", () => {
  const css = readFileSync("src/server/ui/static/admin.css", "utf8");
  expect(css).toContain(".tiktok-panel .compose-toggle:has(input:disabled)");
});

interface ComposeState { addMedia(url: string, kind?: string, name?: string): void; docName(url: string): string; previewImg(): string;
  extraMedia: string[]; mediaKinds: Record<string, string>;
  allMedia(): string[]; moveMedia(index: number, step: number): void;
  mediaImage(url: string): boolean; mediaVideo(url: string): boolean;
  tiktokScheduleText(): string; storySplitNotice(): string; videoSec: number; licAutoStory: boolean;
  availPlatforms: Array<{ platform: string; autoStory?: boolean; autoStoryMode?: string }>;
  brand: string; title: string; type: string; mediaUrl: string; coverUrl: string; baseDescription: string; baseHashtags: string;
  publishMode: string; scheduleAt: string; language: string;
  sel: Record<string, { on: boolean; override: string; firstComment?: string; autoStory?: boolean; autoStoryMode?: string }>;
  tt: { mode: string; privacy: string; disclosure: boolean; brandYourBrand: boolean; brandedContent: boolean;
    consent: boolean; consentKey: string; allowDuet: boolean; videoDurationSec: number };
  onBrandChange(): void; tiktokConsentKey(): string; canSubmit(): boolean; blockers(): string[];
  capCount(): { n: number; lim: number; over: boolean }; over(platform: string): boolean; commentOver(platform: string): number; limit(platform: string): number;
  captionFor(platform: string): string; buildPayload(): { articleUrl?: string; coverUrl?: string; language?: string; posts: Array<Record<string, unknown>>; publish: { at?: string } };
}
async function composeState(): Promise<ComposeState> {
  const out = await pageHtml();
  const inline = out.match(/<script>\s*function psCompose\(\)[\s\S]*?<\/script>/)![0].replace(/^<script>|<\/script>$/g, "");
  const embedded = (id: string) => ({ textContent: out.match(new RegExp(`<script id="${id}"[^>]*>([\\s\\S]*?)</script>`))![1] });
  return runInNewContext(readFileSync("src/server/ui/static/tiktok-panel.js", "utf8") + readFileSync("src/server/ui/static/youtube-panel.js", "utf8") +
    readFileSync("src/server/ui/static/schedule-time.js", "utf8") + inline + "; psCompose()", {
      window: {}, document: { getElementById: embedded, querySelectorAll: () => [], addEventListener: () => {} },
    }) as ComposeState;
}

it("builds the confirmed TikTok payload and requires confirmation again after a change", async () => {
  const c = await composeState();
  c.brand = "techskills.academy"; c.onBrandChange();
  c.sel.instagram.on = c.sel.youtube.on = false;
  c.title = "Reviewed"; c.mediaUrl = "https://cdn.example.test/tt3.mp4";
  c.baseDescription = "Base caption"; c.baseHashtags = " #video "; c.sel.tiktok.override = " Final caption ";
  c.tt.mode = "direct"; c.publishMode = "schedule"; c.scheduleAt = "2030-01-15T14:30";
  expect(c.canSubmit()).toBe(false);
  c.tt.privacy = "PUBLIC_TO_EVERYONE";
  c.tt.disclosure = c.tt.brandYourBrand = c.tt.allowDuet = true;
  expect(c.canSubmit()).toBe(false);
  c.tt.consent = true; c.tt.consentKey = c.tiktokConsentKey();
  expect(c.canSubmit()).toBe(true);
  expect(c.captionFor("tiktok")).toBe("Final caption\n\n#video");
  const body = c.buildPayload();
  expect(body.posts).toHaveLength(1);
  expect(body.posts[0]).toMatchObject({ platform: "tiktok", description: "Final caption", tiktokPublishMode: "direct", tiktokPrivacyLevel: "PUBLIC_TO_EVERYONE", tiktokDisableComment: true, tiktokDisableDuet: false, tiktokDisableStitch: true, tiktokBrandOrganicToggle: true, tiktokBrandContentToggle: false, tiktokConsent: true, tiktokChannelId: expect.any(String) });
  expect(body.publish.at).toBe(new Date(c.scheduleAt).toISOString());
  c.scheduleAt = "2030-01-15T15:30"; expect(c.canSubmit()).toBe(false);
  c.tt.consentKey = c.tiktokConsentKey(); expect(c.canSubmit()).toBe(true);
  c.sel.tiktok.override = "Changed caption"; expect(c.canSubmit()).toBe(false);
  c.tt.consentKey = c.tiktokConsentKey(); expect(c.canSubmit()).toBe(true);
  c.tt.videoDurationSec = 61; expect(c.canSubmit()).toBe(false);
});

it("tells the author before publishing that a long Instagram Story video becomes several Stories", async () => {
  const c = await composeState();
  c.brand = "techskills.academy"; c.onBrandChange();
  c.mediaUrl = "https://cdn.example.test/long.mp4"; c.type = "story"; c.videoSec = 125.4;
  expect(c.storySplitNotice()).toBe("Video is 125 s \u2014 on Instagram it will be published as 3 Stories of up to 60 s, one after another.");
  c.videoSec = 61; expect(c.storySplitNotice()).toBe("");
  c.videoSec = 180; c.sel.instagram.on = false; expect(c.storySplitNotice()).toBe("");
  c.sel.instagram.on = true; c.type = "video"; expect(c.storySplitNotice()).toBe("");
  c.licAutoStory = true; c.sel.instagram.autoStory = true; c.sel.instagram.autoStoryMode = "media";
  expect(c.storySplitNotice()).toContain("3 Stories");
  c.sel.instagram.autoStoryMode = ""; c.availPlatforms.find(p => p.platform === "instagram")!.autoStoryMode = "card";
  expect(c.storySplitNotice()).toBe("");
});

it("shows that scheduled TikTok will require send-time confirmation when enabled", async () => {
  const { setConfig, clearConfig } = await import("@/lib/settings/config");
  await setConfig("TIKTOK_CONFIRM_AT_SEND", "true");
  try {
    const c = await composeState();
    c.scheduleAt = "2030-01-15T14:30";
    expect(c.tiktokScheduleText()).toContain("needs your confirmation in Queue");
    expect(c.tiktokScheduleText()).not.toContain("Publishes automatically");
  } finally { await clearConfig("TIKTOK_CONFIRM_AT_SEND"); }
});

it.each([1, 11])("rejects a Compose carousel with %s slides before authoring", async count => {
  const response = await app.request("/compose", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ payload: JSON.stringify({ brand: "techskills.academy", title: "Invalid carousel", contentType: "carousel", mediaUrl: "https://cdn.example.test/tt3.mp4", mediaUrls: Array(count).fill("https://cdn.example.test/tt3.mp4"), posts: [{ platform: "instagram" }] }) }) });
  expect(response.status).toBe(422);
  expect(await response.text()).toContain(count === 1 ? "Add at least 2 photos or videos for a carousel." : "A carousel can have up to 10 photos or videos.");
});

it("rejects unsupported Compose carousel destinations without creating content", async () => {
  const before = await db.select().from(content).where(eq(content.workspace_id, workspaceId));
  const response = await app.request("/compose", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ payload: JSON.stringify({ brand: "techskills.academy", title: "Unsupported carousel", mediaUrl: "https://cdn.example.test/tt3.mp4", mediaUrls: Array(2).fill("https://cdn.example.test/tt3.mp4"), posts: [{ platform: "tiktok" }] }) }) });
  expect(response.status).toBe(422);
  expect(await response.text()).toContain("unsupported format");
  expect(await db.select().from(content).where(eq(content.workspace_id, workspaceId))).toHaveLength(before.length);
});

it("lists only ready workspace media for the Compose library", async () => {
  const [other] = await db.insert(workspaces).values({ name: "Other library", slug: "other-compose-library" }).returning();
  const [pending] = await db.insert(media).values({ workspace_id: workspaceId, checksum: "compose-library-pending", storage_key: "", url: "", kind: "", status: "ingesting" }).returning();
  try {
    await db.insert(media).values({ workspace_id: other.id, checksum: "compose-library-other", storage_key: "other.png", url: "https://cdn.example.test/other.png", kind: "image" });
    const ready = await db.query.media.findFirst({ where: and(eq(media.workspace_id, workspaceId), eq(media.url, "https://cdn.example.test/tt3.mp4")) });
    await db.update(media).set({ status: "ready", canonical_id: ready!.id }).where(and(eq(media.workspace_id, workspaceId), eq(media.id, pending.id)));
    const response = await app.request("/api/v1/media", { headers: { cookie } });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.some((m: { url: string }) => m.url === "https://cdn.example.test/tt3.mp4")).toBe(true);
    expect(body.data.some((m: { url: string }) => m.url === "https://cdn.example.test/other.png")).toBe(false);
    expect(body.data.every((m: { kind: string }) => ["image", "video"].includes(m.kind))).toBe(true);
  } finally {
    await db.delete(media).where(and(eq(media.workspace_id, workspaceId), eq(media.id, pending.id)));
    await db.delete(workspaces).where(eq(workspaces.id, other.id));
  }
});

it("checks the Facebook channel permission before authoring a mixed carousel", async () => {
  await db.insert(channels).values({ workspace_id: workspaceId, platform: "facebook", platform_id: "compose-fb", brand_key: "techskills.academy", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "w" });
  const response = await app.request("/compose", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ payload: JSON.stringify({ brand: "techskills.academy", title: "Mixed carousel", mediaUrl: "https://cdn.example.test/tt3.mp4", mediaUrls: Array(2).fill("https://cdn.example.test/tt3.mp4"), posts: [{ platform: "facebook" }] }) }) });
  expect(response.status).toBe(422);
  expect(await response.text()).toContain("Video in Facebook carousels requires a verified Meta app with ads permission (pages_manage_ads) for this Page.");
});

it("keeps the complete ordered draft when a carousel URL is invalid", async () => {
  const mediaUrls = ["https://cdn.example.test/a.png", "file:///slide.png", "https://cdn.example.test/c.png"];
  const response = await app.request("/compose", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ payload: JSON.stringify({ brand: "techskills.academy", title: "Retained carousel", mediaUrl: mediaUrls[0], mediaUrls, posts: [{ platform: "instagram" }] }) }) });
  expect(response.status).toBe(422);
  const out = await response.text();
  const draft = JSON.parse(out.match(/<script id="ps-compose-draft"[^>]*>([\s\S]*?)<\/script>/)![1]);
  expect(draft.mediaUrls).toEqual(mediaUrls);
});

it("authors a video carousel for an eligible Facebook channel with ordered mediaUrls", async () => {
  await db.update(channels).set({ video_carousel: "available" }).where(and(eq(channels.workspace_id, workspaceId), eq(channels.platform_id, "compose-fb")));
  const urls = ["https://cdn.example.test/tt3.mp4", "https://cdn.example.test/tt3.mp4"];
  try {
    const response = await app.request("/compose", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ payload: JSON.stringify({ brand: "techskills.academy", title: "Eligible carousel", mediaUrl: urls[0], mediaUrls: urls, posts: [{ platform: "facebook" }] }) }) });
    expect(response.status).toBe(303);
    const id = response.headers.get("location")!.split("/").pop()!;
    const saved = await db.query.posts.findFirst({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id)) });
    expect(saved?.media_urls).toEqual(urls);
  } finally {
    await db.update(channels).set({ video_carousel: "unknown" }).where(and(eq(channels.workspace_id, workspaceId), eq(channels.platform_id, "compose-fb")));
  }
});

it("uploads a probed image into the Compose library and reuses its stored reference", async () => {
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const upload = () => app.request("/api/v1/media", { method: "POST", headers: { cookie, "content-type": "image/png" }, body: bytes });
  const first = await upload();
  expect(first.status).toBe(201);
  const stored = (await first.json()).data;
  expect(stored).toMatchObject({ kind: "image", status: "ready", workspaceId });
  expect(stored.url).toMatch(/^https?:\/\//);
  const second = await upload();
  expect(second.status).toBe(201);
  expect((await second.json()).data.id).toBe(stored.id);
});

it("rejects unrecognized Compose uploads without adding library entries", async () => {
  const before = await db.select().from(media).where(eq(media.workspace_id, workspaceId));
  const response = await app.request("/api/v1/media", { method: "POST", headers: { cookie, "content-type": "image/png" }, body: "not an image" });
  expect(response.status).toBe(400);
  expect(await db.select().from(media).where(eq(media.workspace_id, workspaceId))).toHaveLength(before.length);
});

it("previews registered media by kind and keeps the moved slide order", async () => {
  const c = await composeState();
  const video = "https://cdn.example.test/video.png", image = "https://cdn.example.test/image.mp4";
  c.mediaKinds[video] = "video"; c.mediaKinds[image] = "image";
  expect(c.mediaImage(video)).toBe(false); expect(c.mediaVideo(video)).toBe(true);
  expect(c.mediaImage(image)).toBe(true); expect(c.mediaVideo(image)).toBe(false);
  c.mediaUrl = image; c.extraMedia = [video, "https://cdn.example.test/third.png"];
  c.moveMedia(2, -1);
  expect(Array.from(c.allMedia())).toEqual([image, "https://cdn.example.test/third.png", video]);
});

it("offers Story and article formats with an article URL field", async () => {
  const out = await (await app.request("/compose", { headers: { cookie } })).text();
  expect(out).toContain('<option value="story">');
  expect(out).toContain('<option value="article">');
  expect(out).toContain('x-model="articleUrl"');
});

it("saves an article draft without its URL and asks for it only when publishing", async () => {
  const c = await composeState();
  c.brand = "techskills.academy"; c.onBrandChange();
  for (const key of Object.keys(c.sel)) c.sel[key].on = false;
  c.title = "Article idea"; c.type = "article"; c.publishMode = "draft";
  expect(c.blockers()).toEqual([]);
  expect(c.buildPayload().articleUrl).toBeUndefined();
  c.publishMode = "now";
  expect(c.blockers()).toContain("Add the article URL");
});

it("blocks publishing text that is too long for a selected channel, and names the channel", async () => {
  const [discord] = await db.insert(channels).values({ workspace_id: workspaceId, brand_key: "techskills.academy", platform: "discord", platform_id: "d-limit", display_name: "Discord", status: "active", webhook_secret: "w4", token_encrypted: encryptTokens({ access_token: "t" }) }).returning();
  try {
    const c = await composeState();
    c.brand = "techskills.academy"; c.onBrandChange();
    for (const key of Object.keys(c.sel)) c.sel[key].on = key === "discord" || key === "instagram";
    c.title = "Long"; c.type = "image"; c.mediaUrl = "https://cdn.example.test/a.png"; c.publishMode = "now";
    c.baseDescription = "x".repeat(2001);
    expect(c.capCount()).toEqual({ n: 2001, lim: 2000, over: true });
    expect(c.blockers()).toEqual(["Shorten the text for Discord to 2000 characters"]);
    c.publishMode = "draft";
    expect(c.blockers()).toEqual([]);
    c.publishMode = "now"; c.baseDescription = "x".repeat(1999) + "🎉"; // Discord counts an emoji once
    expect(c.capCount()).toEqual({ n: 2000, lim: 2000, over: false });
    expect(c.blockers()).toEqual([]);
    c.baseDescription = "x".repeat(2000) + "🎉";
    expect(c.blockers()).toEqual(["Shorten the text for Discord to 2000 characters"]);
    c.sel.discord.override = "short";
    expect(c.blockers()).toEqual([]);
    c.sel.discord.on = false; c.baseDescription = "x".repeat(2201);
    expect(c.blockers()).toEqual(["Shorten the text for Instagram to 2200 characters"]);
  } finally { await db.delete(channels).where(eq(channels.id, discord.id)); }
});

it("counts a long link on X as 23 characters, in the post and in the first comment", async () => {
  const [x] = await db.insert(channels).values({ workspace_id: workspaceId, brand_key: "techskills.academy", platform: "twitter", platform_id: "x-limit", display_name: "X", status: "active", webhook_secret: "w5", token_encrypted: encryptTokens({ access_token: "t" }) }).returning();
  try {
    const c = await composeState();
    c.brand = "techskills.academy"; c.onBrandChange();
    for (const key of Object.keys(c.sel)) c.sel[key].on = key === "x";
    c.title = "Link"; c.type = "text"; c.publishMode = "now";
    const text = (n: number) => `${"a".repeat(n)} https://example.com/${"b".repeat(300)}`;
    c.baseDescription = text(256); c.sel.x.firstComment = text(256);
    expect(c.capCount()).toEqual({ n: 280, lim: 280, over: false });
    expect(c.commentOver("x")).toBe(0);
    expect(c.blockers()).toEqual([]);
    c.baseDescription = text(257); c.sel.x.firstComment = text(257);
    expect(c.over("x")).toBe(true);
    expect(c.commentOver("x")).toBe(1);
    for (const type of ["video", "reel", "short"]) {
      c.type = type;
      expect(c.capCount(), type).toEqual({ n: 281, lim: 280, over: true });
    }
  } finally { await db.delete(channels).where(eq(channels.id, x.id)); }
});

it("says on the content page when a post could not be published from Compose", async () => {
  const payload = { brand: "techskills.academy", title: "Too long for Instagram", contentType: "image", mediaUrl: "https://cdn.example.test/a.png",
    baseDescription: "x".repeat(2201), posts: [{ platform: "instagram" }], publish: { mode: "now" } };
  const res = await app.request("/compose", { method: "POST", headers: { cookie }, body: new URLSearchParams({ payload: JSON.stringify(payload) }) });
  expect(res.status).toBe(303);
  const location = res.headers.get("location")!;
  expect(await (await app.request(location, { headers: { cookie } })).text()).toContain("1 post was not published or scheduled");
  expect(await (await app.request(location.split("?")[0]!, { headers: { cookie } })).text()).not.toContain("was not published or scheduled");
});

it("leaves a cover typed before switching to Text out of the payload", async () => {
  const c = await composeState();
  c.brand = "techskills.academy"; c.onBrandChange();
  c.title = "Text"; c.type = "video"; c.coverUrl = "https://cdn.example.test/cover.png";
  expect(c.buildPayload().coverUrl).toBe("https://cdn.example.test/cover.png");
  c.type = "text"; c.coverUrl = "abc";
  expect(c.buildPayload().coverUrl).toBeUndefined();
});

it("includes the selected language in the browser payload", async () => {
  const c = await composeState();
  expect(c.language).toBe("");
  c.language = "pl";
  expect(c.buildPayload().language).toBe("pl");
  c.language = "";
  expect(c.buildPayload().language).toBeUndefined();
});

it.each([
  ["missing schedule date", { publish: { mode: "schedule" } }, "date"],
  ["invalid schedule date", { publish: { mode: "schedule", at: "tomorrow" } }, "date"],
  ["past schedule date", { publish: { mode: "schedule", at: "2020-01-01T12:00:00Z" } }, "future"],
  ["blank title", { title: "   " }, "title"],
  ["unknown brand", { brand: "unknown-brand" }, "brand"],
  ["unknown platform", { posts: [{ platform: "bogus" }] }, "platform"],
  ["unknown content type", { contentType: "bogus" }, "content type"],
  ["invalid media URL", { mediaUrls: ["https://"] }, "media"],
] as const)("rejects Compose with %s before writing", async (_, override, field) => {
  const payload = {
    brand: "techskills.academy", title: "Input test", contentType: "video",
    mediaUrl: "https://cdn.example.test/tt3.mp4", posts: [{ platform: "instagram" }], ...override,
  };
  const count = async () => Promise.all([content, posts, deliveries].map(async (table) =>
    (await db.select({ id: table.id }).from(table).where(eq(table.workspace_id, workspaceId))).length));
  const before = await count();
  const res = await app.request("/compose", {
    method: "POST", headers: { cookie }, body: new URLSearchParams({ payload: JSON.stringify(payload) }),
  });
  expect(res.status).toBe(422);
  expect((await res.text()).toLowerCase()).toContain(field);
  expect(await count()).toEqual(before);
});

it("saves a draft with only a brand and a title, and names what publishing still needs", async () => {
  const c = await composeState();
  c.brand = "techskills.academy"; c.onBrandChange();
  for (const key of Object.keys(c.sel)) c.sel[key].on = false;
  c.title = "Idea for next week"; c.publishMode = "draft";
  expect(c.blockers()).toEqual([]);
  expect(c.canSubmit()).toBe(true);
  expect(c.buildPayload().posts).toEqual([]);
  c.publishMode = "now";
  expect(c.canSubmit()).toBe(false);
  expect(c.blockers()).toEqual(expect.arrayContaining(["Add media", "Choose at least one channel"]));
  c.publishMode = "schedule";
  expect(c.blockers()).toEqual(expect.arrayContaining(["Add media", "Choose at least one channel", "Pick a date and time"]));
});

describe("Compose drafts without channels or media", () => {
  const send = (payload: unknown) => app.request("/compose", {
    method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ payload: JSON.stringify(payload) }),
  });

  it("stores a draft with no channel and no media and opens it", async () => {
    if (!TEST_DB) return;
    const res = await send({ brand: "techskills.academy", title: "Rough idea", mediaUrl: "", posts: [], publish: { mode: "draft" } });
    expect(res.status).toBe(303);
    const id = res.headers.get("location")!.split("/").pop()!;
    const row = await db.query.content.findFirst({ where: eq(content.id, id) });
    expect(row).toMatchObject({ status: "draft", title: "Rough idea" });
    expect(await db.query.posts.findMany({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id)) })).toEqual([]);
    expect((await app.request(`/content/${id}`, { headers: { cookie } })).status).toBe(200);
  });

  it("stores an article draft without its URL", async () => {
    if (!TEST_DB) return;
    const res = await send({ brand: "techskills.academy", title: "Article without a link", contentType: "article", mediaUrl: "", posts: [], publish: { mode: "draft" } });
    expect(res.status).toBe(303);
    const id = res.headers.get("location")!.split("/").pop()!;
    expect(await db.query.content.findFirst({ where: eq(content.id, id) })).toMatchObject({ status: "draft", content_type: "article" });
  });

  it.each(["ftp://example.com/article", "https://user:secret@example.com/article"])("rejects an article draft with the URL %s", async (articleUrl) => {
    if (!TEST_DB) return;
    const res = await send({ brand: "techskills.academy", title: "Article with a bad link", contentType: "article", articleUrl, mediaUrl: "", posts: [], publish: { mode: "draft" } });
    expect(res.status).toBe(400);
    expect(await db.query.content.findFirst({ where: eq(content.title, "Article with a bad link") })).toBeUndefined();
  });

  it("requires the article URL when publishing", async () => {
    if (!TEST_DB) return;
    const res = await send({ brand: "techskills.academy", title: "Article too early", contentType: "article", mediaUrl: "", posts: [], publish: { mode: "now" } });
    expect(res.status).toBe(422);
    expect(await res.text()).toContain("Article URL is required");
    expect(await db.query.content.findFirst({ where: eq(content.title, "Article too early") })).toBeUndefined();
  });

  it("explains what is missing when publishing without a channel or media", async () => {
    if (!TEST_DB) return;
    const res = await send({ brand: "techskills.academy", title: "Too early", mediaUrl: "", posts: [], publish: { mode: "now" } });
    expect(res.status).toBe(422);
    const page = await res.text();
    expect(page).toContain("Choose at least one channel");
    expect(page).toContain("Add media");
  });
});


describe("continuing a saved draft in Compose", () => {
  const send = (payload: unknown, draft?: string) => app.request("/compose", {
    method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ payload: JSON.stringify(payload), ...(draft === undefined ? {} : { draft }) }),
  });
  const get = (path: string) => app.request(path, { headers: { cookie } });
  const base = { brand: "techskills.academy", title: "Continue me", contentType: "video", mediaUrl: "https://cdn.example.test/tt3.mp4", coverUrl: "https://cdn.example.test/cover.png", baseDescription: "Line one\n<b>two</b>", baseHashtags: "#a", posts: [] as { platform: string }[] };
  const createDraft = async (title: string) => {
    const res = await send({ ...base, title });
    expect(res.status).toBe(303);
    return res.headers.get("location")!.split("/").pop()!;
  };
  const rows = (title: string) => db.select().from(content).where(and(eq(content.workspace_id, workspaceId), eq(content.title, title)));
  const postsOf = (id: string) => db.select().from(posts).where(eq(posts.content_id, id));
  const refill = (page: string) => JSON.parse(page.match(/id="ps-compose-draft" type="application\/json">([^\n]*?)<\/script>/)![1]!);

  it("shows the saved caption escaped, with its line breaks, and offers to continue", async () => {
    if (!TEST_DB) return;
    const id = await createDraft("Shown caption");
    const page = await (await get(`/content/${id}`)).text();
    expect(page).toContain("Line one\n&lt;b&gt;two&lt;/b&gt;");
    expect(page).toContain("white-space:pre-wrap");
    expect(page).toContain(`href="/compose?draft=${id}"`);
    expect(page).toContain("Continue in Compose");
    const form = await (await get(`/compose?draft=${id}`)).text();
    expect(form).toContain(`name="draft" value="${id}"`);
    expect(refill(form)).toMatchObject({ draftId: id, brand: base.brand, title: "Shown caption", contentType: "video", mediaUrl: base.mediaUrl, coverUrl: base.coverUrl, baseDescription: base.baseDescription, baseHashtags: "#a" });
  });

  it("puts a video draft's lone cover back into the cover field, not the media field", async () => {
    if (!TEST_DB) return;
    const id = (await send({ ...base, title: "Cover only", mediaUrl: "" })).headers.get("location")!.split("/").pop()!;
    const filled = refill(await (await get(`/compose?draft=${id}`)).text());
    expect(filled).toMatchObject({ coverUrl: base.coverUrl });
    expect(filled.mediaUrl ?? "").toBe("");
  });

  it("updates the same row and creates its posts once", async () => {
    if (!TEST_DB) return;
    const id = await createDraft("Finish once");
    const payload = { ...base, title: "Finish once", baseDescription: "Edited", posts: [{ platform: "instagram" }] };
    const first = await send(payload, id);
    expect(first.status).toBe(303);
    expect(first.headers.get("location")).toBe(`/content/${id}`);
    expect((await rows("Finish once")).map(r => [r.id, r.base_description, r.media_urls])).toEqual([[id, "Edited", [base.mediaUrl, base.coverUrl]]]);
    expect((await postsOf(id)).map(p => p.platform)).toEqual(["instagram"]);
    const second = await send(payload, id);
    expect(second.status).toBe(409);
    expect(await second.text()).toContain("already finished");
    expect(await rows("Finish once")).toHaveLength(1);
    expect(await postsOf(id)).toHaveLength(1);
    expect((await get(`/compose?draft=${id}`)).headers.get("location")).toBe(`/content/${id}`);
  });

  it("creates posts for only one of two submits sent at the same time", async () => {
    if (!TEST_DB) return;
    const id = await createDraft("Race");
    const payload = { ...base, title: "Race", posts: [{ platform: "instagram" }] };
    const statuses = (await Promise.all([send(payload, id), send(payload, id)])).map(r => r.status).sort();
    expect(statuses).toEqual([303, 409]);
    expect(await postsOf(id)).toHaveLength(1);
  });

  it("keeps the draft id and the typed text through a validation error", async () => {
    if (!TEST_DB) return;
    const id = await createDraft("Error keeps id");
    const res = await send({ ...base, title: "Error keeps id", mediaUrl: "", publish: { mode: "now" }, posts: [{ platform: "instagram" }] }, id);
    expect(res.status).toBe(422);
    const page = await res.text();
    expect(page).toContain(`name="draft" value="${id}"`);
    expect(refill(page)).toMatchObject({ draftId: id, baseDescription: base.baseDescription });
    const unreadable = await (await send({ nonsense: true }, id)).text();
    expect(refill(unreadable)).toMatchObject({ draftId: id, mediaUrl: base.mediaUrl });
  });

  it("treats another workspace's, an unknown and a malformed id as not found", async () => {
    if (!TEST_DB) return;
    const [other] = await db.insert(workspaces).values({ name: "Other drafts", slug: "other-drafts" }).returning();
    try {
      const [foreign] = await db.insert(content).values({ workspace_id: other!.id, title: "Foreign draft", base_description: "secret" }).returning();
      for (const id of [foreign!.id, "00000000-0000-4000-8000-000000000000", "nope", ""]) {
        expect((await get(`/compose?draft=${id}`)).status).toBe(404);
        const res = await send({ ...base, title: "Stolen", posts: [{ platform: "instagram" }] }, id);
        expect(res.status).toBe(404);
      }
      expect(await rows("Stolen")).toEqual([]);
      expect(await db.query.content.findFirst({ where: eq(content.id, foreign!.id) })).toMatchObject({ title: "Foreign draft", base_description: "secret" });
    } finally {
      await db.delete(workspaces).where(eq(workspaces.id, other!.id));
    }
  });
});

it.skipIf(!TEST_DB)("sends LinkedIn and Instagram the whole photo list and keeps the video out of LinkedIn", async () => {
  await db.insert(channels).values({ workspace_id: workspaceId, platform: "linkedin", platform_id: "li-compose", display_name: "TSA LI", brand_key: "techskills.academy", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "w-li", status: "active" });
  const urls = [3, 1, 2].map(i => `https://cdn.example.test/li-${i}.jpg`);
  await db.insert(media).values(urls.map((url, i) => ({ workspace_id: workspaceId, checksum: `li-photo-${i}`, storage_key: `li-${i}.jpg`, url, kind: "image" as const, status: "ready" as const })));
  const submit = (mediaUrls: string[], title: string) => app.request("/compose", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ payload: JSON.stringify({ brand: "techskills.academy", title, contentType: "carousel", mediaUrl: mediaUrls[0], mediaUrls, posts: [{ platform: "linkedin" }, { platform: "instagram" }], publish: { mode: "schedule", at: "2030-01-01T08:00:00Z" } }) }) });

  const response = await submit(urls, "Photos for both");
  expect(response.status).toBe(303);
  const item = (await db.query.content.findFirst({ where: and(eq(content.workspace_id, workspaceId), eq(content.title, "Photos for both")) }))!;
  const rows = await db.query.posts.findMany({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, item.id)) });
  const library = await db.query.media.findMany({ where: eq(media.workspace_id, workspaceId) });
  const sent = await Promise.all(rows.map(async row => {
    const delivery = (await db.query.deliveries.findFirst({ where: and(eq(deliveries.workspace_id, workspaceId), eq(deliveries.id, row.delivery_id!)) }))!;
    return [row.platform, delivery.format, (delivery.payload as { media: { mediaId: string }[] }).media.map(m => library.find(a => a.id === m.mediaId)?.url)];
  }));
  expect(sent.sort()).toEqual([["instagram", "carousel", urls], ["linkedin", "image", urls]]);

  for (const [mediaUrls, message] of [
    [[urls[0]!, "https://cdn.example.test/tt3.mp4"], "Several files in one post must all be photos (up to 9)."],
    [Array(10).fill(urls[0]), "A post can have up to 9 photos."],
  ] as const) {
    const refused = await submit([...mediaUrls], "Refused photos");
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain(message);
  }
  expect(await db.query.content.findFirst({ where: and(eq(content.workspace_id, workspaceId), eq(content.title, "Refused photos")) })).toBeUndefined();
});

describe("Compose with a PDF document", () => {
  const url = "https://cdn.example.test/0f3a.pdf";
  const channelId = { id: "" };
  beforeAll(async () => {
    if (!TEST_DB) return;
    const [li] = await db.insert(channels).values({ workspace_id: workspaceId, brand_key: "techskills.academy", platform: "linkedin", platform_id: "li-doc", display_name: "Me", status: "active", webhook_secret: "w5", token_encrypted: encryptTokens({ access_token: "t" }) }).returning();
    channelId.id = li!.id;
    await db.insert(media).values({ workspace_id: workspaceId, checksum: "pdf-doc", storage_key: "k.pdf", url, kind: "document", mime: "application/pdf", file_name: 'Plan <2027>.pdf', status: "ready" });
  });
  afterAll(async () => { if (channelId.id) await db.delete(channels).where(eq(channels.id, channelId.id)); });

  const submit = (fields: object) => app.request("/compose", { method: "POST", headers: { cookie }, body: new URLSearchParams({ payload: JSON.stringify({ brand: "techskills.academy", title: "PDF guide", mediaUrl: url, posts: [{ platform: "linkedin" }], ...fields }) }) });

  it.each([
    [{ contentType: "image" }, "This is a PDF. Set contentType to &quot;document&quot;."],
    [{ contentType: "video", posts: [{ platform: "instagram" }] }, "A PDF works only on LinkedIn."],
  ])("stops %o before anything is created", async (fields, message) => {
    if (!TEST_DB) return;
    const before = (await db.query.content.findMany({ where: eq(content.workspace_id, workspaceId) })).length;
    const res = await submit(fields);
    expect(res.status).toBe(422);
    expect(await res.text()).toContain(message);
    expect(await db.query.content.findMany({ where: eq(content.workspace_id, workspaceId) })).toHaveLength(before);
  });

  it("saves a document and shows its name, escaped, on the content card", async () => {
    if (!TEST_DB) return;
    const res = await submit({ contentType: "document" });
    expect(res.status).toBe(303);
    const out = await (await app.request(res.headers.get("location")!, { headers: { cookie } })).text();
    expect(out).toContain("data-document");
    expect(out).toContain("Plan &lt;2027&gt;.pdf");
  });

  it("chooses the document type, suggests the title and blocks other platforms", async () => {
    if (!TEST_DB) return;
    const c = await composeState();
    c.brand = "techskills.academy"; c.onBrandChange();
    for (const key of Object.keys(c.sel)) c.sel[key].on = key === "linkedin";
    c.addMedia(url, "document", "Quarterly plan.pdf");
    expect([c.type, c.title, c.docName(url), c.previewImg()]).toEqual(["document", "Quarterly plan", "Quarterly plan.pdf", ""]);
    expect(c.blockers()).toEqual([]);
    expect(c.buildPayload()).toMatchObject({ contentType: "document", mediaUrl: url, coverUrl: undefined });
    c.sel.instagram.on = true;
    expect(c.blockers()).toContain("A PDF works only on LinkedIn. Turn off Instagram");
    c.sel.instagram.on = false; c.type = "image";
    expect(c.blockers()).toEqual(["Set the content type to Document (PDF)"]);
    c.type = "document"; c.mediaUrl = "https://cdn.example.test/a.png";
    expect(c.blockers()).toEqual(["A document post takes one PDF file"]);
    c.mediaUrl = url; c.extraMedia = ["https://cdn.example.test/b.pdf"];
    expect(c.blockers()).toContain("A document post takes exactly one PDF");
    expect(c.docName("https://cdn.example.test/b.pdf")).toBe("PDF document");
  });

  it("keeps a typed title", async () => {
    if (!TEST_DB) return;
    const c = await composeState();
    c.title = "Mine"; c.addMedia(url, "document", "Other.pdf");
    expect(c.title).toBe("Mine");
  });
});
