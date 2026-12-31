import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, type Mock } from "vitest";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { users, workspaces, channels, brands, content, posts, deliveries, rateLimitCounters, media } from "@/db/schema";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

// publishPost is covered elsewhere; mock it (no media/storage) but reflect the scheduled state onto
// the post so the swapped panel can be asserted. publishPosts / resolveBrand stay real.
// The real module loads the database client on import.
vi.hoisted(() => { process.env.DATABASE_URL ??= process.env.TEST_DATABASE_URL; });
vi.mock("@/lib/content/publish", async (importOriginal) => ({ ...await importOriginal<object>(), publishPost: vi.fn() }));
import { publishPost } from "@/lib/content/publish";

const TEST_DB = process.env.TEST_DATABASE_URL;
const EMAIL = "content-ui@example.test";
const PASSWORD = "supersecret123";

let db: typeof import("@/lib/db").db;
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let closeQueue: typeof import("@/lib/queue/client").closeQueue;
let app: Hono;
let cookie = "";
let htmx: Record<string, string> = {};
let workspaceId = "";

function cookieFrom(res: Response): string {
  const sc = res.headers.get("set-cookie") ?? "";
  const m = sc.match(/session=[^;]+/);
  return m ? m[0] : "";
}

beforeAll(async () => {
  if (!TEST_DB) return;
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
  await licenseInstance();

  const prior = await db.query.users.findFirst({
    where: eq(users.email, EMAIL),
    columns: {},
    with: { workspaceMembers: { columns: { workspace_id: true } } },
  });
  for (const m of prior?.workspaceMembers ?? []) await db.delete(workspaces).where(eq(workspaces.id, m.workspace_id));
  await db.delete(users).where(eq(users.email, EMAIL));
  await db.delete(rateLimitCounters); // the register rate-limit is DB-backed + shared across files
  await db.delete(workspaces); // single-tenant test — clear leftover workspaces so register isn't multitenant-locked (pro lacks multi_workspace)
  const res = await app.request("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  cookie = cookieFrom(res);
  htmx = { cookie, "HX-Request": "true", "content-type": "application/x-www-form-urlencoded" };
  const user = await db.query.users.findFirst({
    where: eq(users.email, EMAIL),
    columns: {},
    with: { workspaceMembers: { columns: { workspace_id: true }, limit: 1 } },
  });
  workspaceId = user!.workspaceMembers[0].workspace_id;
});

afterAll(async () => {
  if (!TEST_DB) return;
  if (workspaceId) await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.email, EMAIL));
  if (closeQueue) await closeQueue();
  await db.$client.end();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(content).where(eq(content.workspace_id, workspaceId));
  await db.delete(channels).where(eq(channels.workspace_id, workspaceId));
  await db.delete(brands).where(eq(brands.workspace_id, workspaceId));
  (publishPost as Mock).mockReset();
  (publishPost as Mock).mockImplementation(async ({ postId: pid, channelId: cid }: { postId: string; channelId: string }) => {
    const [d] = await db
      .insert(deliveries)
      .values({ workspace_id: workspaceId, channel_id: cid, format: "reel", status: "scheduled", payload: {}, scheduled_at: new Date(), run_at: new Date() })
      .returning();
    await db.update(posts).set({ delivery_id: d!.id, status: "scheduled" }).where(eq(posts.id, pid));
    return { delivery: d, post: {} };
  });
});

/** Brand 'tsa' with a mapped Instagram channel + content(profile=tsa) + one planned IG post. */
async function seedMapped() {
  await db.insert(brands).values({ workspace_id: workspaceId, key: "tsa", name: "Tech Skills Academy" });
  await db.insert(channels).values({ workspace_id: workspaceId, platform: "instagram", platform_id: "ig1", display_name: "@tsa", connection_mode: "manual_token", brand_key: "tsa", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "w" });
  const [c] = await db.insert(content).values({ workspace_id: workspaceId, title: "Reel #8", content_type: "reel", status: "approved", profile: "tsa" }).returning();
  const [p] = await db.insert(posts).values({ workspace_id: workspaceId, content_id: c!.id, platform: "instagram", description: "weak llm caption", hashtags: "#a #b", cover_url: "https://cdn/cover.png", video_url: "https://cdn/x.mp4", status: "planned" }).returning();
  return { contentId: c!.id, postId: p!.id };
}

describe("content cockpit", () => {
  it("keeps a deleted brand visible as the active content filter", async () => {
    const { contentId } = await seedMapped();
    await db.delete(channels).where(eq(channels.workspace_id, workspaceId));
    await db.delete(brands).where(eq(brands.workspace_id, workspaceId));
    await db.update(content).set({ profile: null }).where(eq(content.id, contentId));
    const out = await (await app.request("/content?profile=tsa&q=Reel", { headers: { cookie } })).text();
    expect(out).toContain('<option value="tsa" selected>tsa (deleted)</option>');
    expect(out).toContain("No matches");
    expect(out).toContain('href="/content">Clear');
  });

  it.each([undefined, "session=invalid"])("navigates expired HTMX sessions to login (%s)", async (staleCookie) => {
    const { contentId, postId } = await seedMapped();
    const normal = await app.request("/content", { headers: staleCookie ? { cookie: staleCookie } : {} });
    expect(normal.status).toBe(302);
    expect(normal.headers.get("location")).toBe("/login?next=%2Fcontent");
    const paths = ["/content", `/content/${contentId}/posts/${postId}/edit`, "/channels"];
    for (const path of paths) {
      const res = await app.request(path, { headers: { "HX-Request": "true", ...(staleCookie ? { cookie: staleCookie } : {}) } });
      expect(res.status).toBe(200);
      expect(res.headers.get("HX-Redirect")).toBe("/login");
      expect(await res.text()).toBe("");
    }
    const res = await app.request(`/content/${contentId}/posts/${postId}/description`, {
      method: "POST", headers: { "HX-Request": "true", "content-type": "application/x-www-form-urlencoded", ...(staleCookie ? { cookie: staleCookie } : {}) },
      body: new URLSearchParams({ description: "must not persist" }),
    });
    expect(res.headers.get("HX-Redirect")).toBe("/login");
    expect((await db.query.posts.findFirst({ where: eq(posts.id, postId) }))!.description).toBe("weak llm caption");
  });

  it.each([null, new Date("2025-01-01T12:00:00Z")])("shows messaging expiry independently of access token expiry (%s)", async (accessExpiry) => {
    await seedMapped();
    const messagingExpiry = new Date("2026-12-25T17:46:58.913Z");
    const [channel] = await db.update(channels).set({ token_expires_at: accessExpiry, messaging_token_expires_at: messagingExpiry })
      .where(eq(channels.workspace_id, workspaceId)).returning();
    const out = await (await app.request(`/channels/${channel.id}`, { headers: { cookie } })).text();
    expect(out).toContain("Messaging token expires");
    const { fmtDate } = await import("../components/format");
    expect(out).toContain(fmtDate(messagingExpiry));
    if (accessExpiry) expect(out).toContain(fmtDate(accessExpiry));
  });

  it("rejects descriptions beyond the API limit without saving", async () => {
    const { contentId, postId } = await seedMapped();
    const before = await db.query.posts.findFirst({ where: eq(posts.id, postId) });
    const res = await app.request(`/content/${contentId}/posts/${postId}/description`, {
      method: "POST", headers: htmx, body: new URLSearchParams({ description: "x".repeat(20001) }),
    });
    expect(await res.text()).toContain("20000");
    expect((await db.query.posts.findFirst({ where: eq(posts.id, postId) }))!.description).toBe(before!.description);
  });

  async function seedArticle(ws = workspaceId, articleUrl: string | null = null) {
    await db.insert(brands).values({ workspace_id: ws, key: "tsa", name: "Tech Skills Academy" });
    await db.insert(channels).values({ workspace_id: ws, platform: "linkedin", platform_id: `li-${ws}`, display_name: "Article profile", brand_key: "tsa", token_encrypted: "unused", webhook_secret: "w" });
    const [c] = await db.insert(content).values({ workspace_id: ws, title: "Long read", content_type: "article", status: "draft", profile: "tsa" }).returning();
    const [p] = await db.insert(posts).values({ workspace_id: ws, content_id: c!.id, platform: "linkedin", description: "intro", article_url: articleUrl, status: "planned" }).returning();
    return { contentId: c!.id, postId: p!.id };
  }
  const save = (ids: { contentId: string; postId: string }, fields: Record<string, string>) =>
    app.request(`/content/${ids.contentId}/posts/${ids.postId}/description`, { method: "POST", headers: htmx, body: new URLSearchParams(fields) });
  const stored = async (postId: string) => (await db.query.posts.findFirst({ where: eq(posts.id, postId) }))!;

  it("offers the article URL field only when editing an article post", async () => {
    if (!TEST_DB) return;
    const video = await seedMapped();
    const other = await (await app.request(`/content/${video.contentId}/posts/${video.postId}/edit`, { headers: { cookie } })).text();
    expect(other).not.toContain('name="articleUrl"');
    await db.delete(channels).where(eq(channels.workspace_id, workspaceId));
    await db.delete(brands).where(eq(brands.workspace_id, workspaceId));
    const article = await seedArticle(workspaceId, "https://example.com/old");
    const out = await (await app.request(`/content/${article.contentId}/posts/${article.postId}/edit`, { headers: { cookie } })).text();
    expect(out).toMatch(/name="articleUrl"[^>]*value="https:\/\/example\.com\/old"/);
  });

  it("saves the article URL from the post card and clears it when left empty", async () => {
    if (!TEST_DB) return;
    const ids = await seedArticle();
    expect((await save(ids, { description: "intro", articleUrl: " https://example.com/read " })).status).toBe(200);
    expect((await stored(ids.postId)).article_url).toBe("https://example.com/read");
    await save(ids, { description: "intro", articleUrl: "" });
    expect((await stored(ids.postId)).article_url).toBeNull();
  });

  it.each(["ftp://example.com/read", "https://user:secret@example.com/read", "not a url"])(
    "keeps the card form with a message at the field for the article URL %s", async (articleUrl) => {
      if (!TEST_DB) return;
      const ids = await seedArticle();
      const out = await (await save(ids, { description: "typed caption", articleUrl })).text();
      expect(out).toContain("Article URL must be an http(s) address without a username or password.");
      expect(out).toContain(`value="${articleUrl}"`);
      expect(out).toContain("typed caption</textarea>");
      expect(await stored(ids.postId)).toMatchObject({ article_url: null, description: "intro" });
    });

  it("keeps the URL of a scheduled article when the field is emptied", async () => {
    if (!TEST_DB) return;
    const ids = await seedArticle(workspaceId, "https://example.com/read");
    const channel = (await db.query.channels.findFirst({ where: eq(channels.workspace_id, workspaceId) }))!;
    const [d] = await db.insert(deliveries).values({ workspace_id: workspaceId, channel_id: channel.id, format: "article", status: "scheduled", payload: { format: "article", media: [], title: "Long read", options: { articleUrl: "https://example.com/read" } }, scheduled_at: new Date(Date.now() + 3600_000), run_at: new Date(Date.now() + 3600_000) }).returning();
    await db.update(posts).set({ delivery_id: d!.id, status: "scheduled" }).where(eq(posts.id, ids.postId));
    const res = await save(ids, { description: "intro", articleUrl: "" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Add the article URL before publishing");
    expect((await stored(ids.postId)).article_url).toBe("https://example.com/read");
  });

  it("does not save the article URL of another workspace's post", async () => {
    if (!TEST_DB) return;
    const [foreign] = await db.insert(workspaces).values({ name: "Foreign", slug: `foreign-${Date.now()}` }).returning();
    try {
      const ids = await seedArticle(foreign!.id);
      for (const articleUrl of ["https://example.com/read", "ftp://example.com/read"]) {
        expect((await save(ids, { description: "taken", articleUrl })).status).toBe(404);
      }
      expect(await stored(ids.postId)).toMatchObject({ article_url: null, description: "intro" });
    } finally {
      await db.delete(workspaces).where(eq(workspaces.id, foreign!.id));
    }
  });

  it.each([
    ["publish", "Add the article URL before publishing"],
    ["publish-batch", "Published 0 (1 skipped: Add the article URL before publishing)"],
  ])("says what an article without a URL needs on %s", async (action, message) => {
    if (!TEST_DB) return;
    const ids = await seedArticle();
    const path = action === "publish" ? `/content/${ids.contentId}/posts/${ids.postId}/publish` : `/content/${ids.contentId}/publish-batch`;
    const res = await app.request(path, { method: "POST", headers: htmx, body: new URLSearchParams({ postIds: ids.postId, mode: "now" }) });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.headers.get("HX-Trigger")!)["ps:toast"]).toEqual({ tone: "warn", msg: message });
    expect(publishPost).not.toHaveBeenCalled();
  });

  it.each([
    ["publish", "This post changed while it was being published. Check it and publish it again."],
    ["publish-batch", "Published 0 (1 skipped: This post changed while it was being published. Check it and publish it again.)"],
  ])("says that the post changed during %s", async (action, message) => {
    if (!TEST_DB) return;
    const { contentId, postId } = await seedMapped();
    const { ApiError } = await import("@/lib/api/response");
    (publishPost as Mock).mockRejectedValueOnce(new ApiError("conflict", "This post changed while it was being published. Check it and publish it again.", 409));
    const path = action === "publish" ? `/content/${contentId}/posts/${postId}/publish` : `/content/${contentId}/publish-batch`;
    const res = await app.request(path, { method: "POST", headers: htmx, body: new URLSearchParams({ postIds: postId, mode: "now" }) });
    expect(JSON.parse(res.headers.get("HX-Trigger")!)["ps:toast"]).toEqual({ tone: "warn", msg: message });
  });

  it("says both why an article and why a changed post were skipped", async () => {
    const { contentId, postId: article } = await seedArticle();
    const [changed] = await db.insert(posts).values({ workspace_id: workspaceId, content_id: contentId, platform: "linkedin", description: "intro", article_url: "https://example.com/read", status: "planned" }).returning();
    const { ApiError } = await import("@/lib/api/response");
    (publishPost as Mock).mockRejectedValueOnce(new ApiError("conflict", "This post changed while it was being published. Check it and publish it again.", 409));
    const form = new URLSearchParams([["postIds", article], ["postIds", changed!.id], ["mode", "now"]]);
    const res = await app.request(`/content/${contentId}/publish-batch`, { method: "POST", headers: htmx, body: form });
    expect(JSON.parse(res.headers.get("HX-Trigger")!)["ps:toast"].msg).toBe("Published 0 (2 skipped: Add the article URL before publishing. This post changed while it was being published. Check it and publish it again.)");
  });

  it("redirects to login without a session", async () => {
    if (!TEST_DB) return;
    expect((await app.request("/content")).status).toBe(302);
  });

  it("lists content grouped by brand", async () => {
    if (!TEST_DB) return;
    await seedMapped();
    const out = await (await app.request("/content", { headers: { cookie } })).text();
    expect(out).toContain("Reel #8");
    expect(out).toContain("Tech Skills Academy");
  });

  it("detail renders a post card with copy + edit", async () => {
    if (!TEST_DB) return;
    const { contentId } = await seedMapped();
    const out = await (await app.request(`/content/${contentId}`, { headers: { cookie } })).text();
    expect(out).toContain("weak llm caption");
    expect(out).toContain("Copy caption");
    expect(out).toContain("data-copy=");
    expect(out).toContain("Instagram");
    expect(out).toContain("Edit");
  });

  it("edit fragment returns a textarea; saving patches the description", async () => {
    if (!TEST_DB) return;
    const { contentId, postId } = await seedMapped();
    const edit = await (await app.request(`/content/${contentId}/posts/${postId}/edit`, { headers: { cookie } })).text();
    expect(edit).toContain("<textarea");
    expect(edit).toContain("weak llm caption");
    expect(edit).toContain('name="language"');

    const res = await app.request(`/content/${contentId}/posts/${postId}/description`, {
      method: "POST", headers: htmx, body: new URLSearchParams({ description: "polished caption", language: "pl" }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("polished caption");
    expect((await db.query.posts.findFirst({ where: eq(posts.id, postId) }))!.description).toBe("polished caption");
    expect((await db.query.posts.findFirst({ where: eq(posts.id, postId) }))!.language).toBe("pl");
    const reopened = await (await app.request(`/content/${contentId}/posts/${postId}/edit`, { headers: { cookie } })).text();
    const languageOptions = reopened.match(/<select name="language"[^>]*>([\s\S]*?)<\/select>/)![1]!;
    expect(languageOptions.match(/selected/g)).toHaveLength(1);
    expect(languageOptions).toMatch(/value="pl" selected/);

  });

  async function seedDelivery(status: "scheduled" | "held" | "sending" | "sent" | "failed") {
    const ids = await seedMapped();
    const channel = (await db.query.channels.findFirst({ where: eq(channels.workspace_id, workspaceId) }))!;
    const at = new Date(Date.now() + 3600_000);
    const [d] = await db.insert(deliveries).values({ workspace_id: workspaceId, channel_id: channel.id, format: "reel", status, payload: { format: "reel", media: [{ mediaId: "00000000-0000-4000-8000-000000000001" }], caption: "weak llm caption", options: {} }, scheduled_at: at, run_at: at }).returning();
    await db.update(posts).set({ delivery_id: d!.id, status: "scheduled" }).where(eq(posts.id, ids.postId));
    return { ...ids, deliveryId: d!.id };
  }
  const toast = (res: Response) => JSON.parse(res.headers.get("HX-Trigger") ?? "null")?.["ps:toast"];
  const typedHtml = 'new <b>caption</b> "quoted"';
  const escapedHtml = "new &lt;b&gt;caption&lt;/b&gt; &quot;quoted&quot;";
  const notChanged = "Publishing has already started for this post, so the description was not changed.";

  async function editablePost() {
    const ids = await seedDelivery("scheduled");
    const [file] = await db.insert(media).values({ workspace_id: workspaceId, checksum: `f${Math.random()}`, storage_key: "f", url: "https://cdn/x.mp4", kind: "video" }).returning();
    await db.update(deliveries).set({ payload: { format: "reel", media: [{ mediaId: file!.id }], caption: "weak llm caption", options: {} } }).where(eq(deliveries.id, ids.deliveryId));
    return ids;
  }
  const marker = async (res: Response) => (await res.text()).match(/name="seenText" value="([^"]+)"/)?.[1] ?? "";
  const queueUrl = (id: string) => `/queue?open=${id}`;
  const queueSave = (id: string, text: string, seenText: string) => app.request(`/queue/${id}/text`, {
    method: "POST", headers: { ...htmx, "HX-Current-URL": "http://localhost" + queueUrl(id) }, body: new URLSearchParams({ text, seenText }),
  });

  it.each(["Queue", "Content"])("keeps the newer caption when a stale %s form saves", async (tab) => {
    if (!TEST_DB) return;
    const ids = await editablePost();
    const queue = await marker(await app.request(queueUrl(ids.deliveryId), { headers: { cookie } }));
    const card = await marker(await app.request(`/content/${ids.contentId}/posts/${ids.postId}/edit`, { headers: htmx }));
    const submit = (where: string, text: string) => where === "Queue"
      ? queueSave(ids.deliveryId, text, queue) : save(ids, { description: text, seenText: card });
    expect((await submit(tab === "Queue" ? "Content" : "Queue", "newer")).status).toBe(200);
    const stale = await submit(tab, "my draft");
    expect(stale.status).toBe(409);
    expect(queue && card).toBeTruthy();
    const out = await stale.text();
    expect(out).toContain("This post changed in the meantime");
    expect(out).toContain("my draft");
    expect(out).toMatch(/<textarea[^>]*>newer<\/textarea>/);
    expect((await stored(ids.postId)).description).toBe("newer");
  });

  it("protects the article URL even when the description is unchanged", async () => {
    if (!TEST_DB) return;
    const ids = await seedArticle();
    const seenText = await marker(await app.request(`/content/${ids.contentId}/posts/${ids.postId}/edit`, { headers: htmx }));
    expect((await save(ids, { description: "intro", articleUrl: "https://example.com/new" })).status).toBe(200);
    expect((await save(ids, { description: "draft", articleUrl: "", seenText })).status).toBe(409);
    expect((await stored(ids.postId)).article_url).toBe("https://example.com/new");
  });

  it("refreshes the Queue marker after each save and ignores schedule changes", async () => {
    if (!TEST_DB) return;
    const { deliveryId, postId } = await editablePost();
    const seen = await marker(await app.request(queueUrl(deliveryId), { headers: { cookie } }));
    const patch = (body: object) => app.request(`/api/v1/posts/${postId}`, {
      method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await patch({ scheduledDate: new Date(Date.now() + 7200000).toISOString() })).status).toBe(200);
    const first = await queueSave(deliveryId, "first", seen);
    expect(first.status).toBe(200);
    const next = await marker(first);
    expect(next).not.toBe(seen);
    expect((await queueSave(deliveryId, "second", next)).status).toBe(200);
    expect((await patch({ description: "api" })).status).toBe(200);
    expect((await stored(postId)).description).toBe("api");
  });

  it.each(["sending", "sent"] as const)("explains why a description is not saved once the delivery is %s and keeps the typed text", async (status) => {
    if (!TEST_DB) return;
    const ids = await seedDelivery(status);
    const res = await save(ids, { description: typedHtml });
    expect(res.status).toBe(200);
    expect(toast(res)).toEqual({ tone: "warn", msg: notChanged });
    const out = await res.text();
    expect(out).toContain(`id="post-card-${ids.postId}"`);
    expect(out).toContain('role="alert"');
    expect(out).toContain(`${notChanged} Your text is below in case you want to copy it.`);
    expect(out).toContain(escapedHtml);
    expect(out).not.toContain("<b>caption</b>");
    expect(out).toContain(`href="/queue/${ids.deliveryId}"`);
    expect(out).not.toContain("<textarea");
    expect((await stored(ids.postId)).description).toBe("weak llm caption");
  });

  it("saves a failed post and says that Retry sends it", async () => {
    if (!TEST_DB) return;
    const ids = await seedDelivery("failed");
    const [file] = await db.insert(media).values({ workspace_id: workspaceId, checksum: `f${Math.random()}`, storage_key: "f", url: "https://cdn/x.mp4", kind: "video" }).returning();
    await db.update(deliveries).set({ payload: { format: "reel", media: [{ mediaId: file!.id }], caption: "weak llm caption", options: {} } }).where(eq(deliveries.id, ids.deliveryId));
    const res = await save(ids, { description: "corrected" });
    const out = await res.text();
    expect(out).toContain("Saved, not sent yet. Use Retry in Queue to send it.");
    expect(res.headers.get("HX-Trigger")).toBeNull(); // on a phone a toast would cover this message
    expect(out).toContain(`href="/queue/${ids.deliveryId}"`);
    expect((await stored(ids.postId)).description).toBe("corrected");
  });

  it("says why a post with a started YouTube upload is not changed", async () => {
    if (!TEST_DB) return;
    const ids = await seedDelivery("failed");
    await db.update(deliveries).set({ payload: { format: "reel", media: [], _youtubeUploadSession: "stored" } }).where(eq(deliveries.id, ids.deliveryId));
    const out = await (await save(ids, { description: "corrected" })).text();
    expect(out).toContain("The upload to YouTube has already started");
    expect(out).toContain("corrected");
    expect(out).not.toContain(notChanged);
  });

  it("says that the channel was removed, not that publishing has started", async () => {
    if (!TEST_DB) return;
    const ids = await seedDelivery("failed");
    await db.update(channels).set({ deleted_at: new Date() }).where(eq(channels.workspace_id, workspaceId));
    const out = await (await save(ids, { description: "corrected" })).text();
    await db.update(channels).set({ deleted_at: null }).where(eq(channels.workspace_id, workspaceId));
    expect(out).toContain("The channel for this post was removed");
    expect(out).toContain("corrected");
    expect(out).not.toContain(notChanged);
  });

  it("the card of an unconfirmed post says to check the platform first", async () => {
    if (!TEST_DB) return;
    const ids = await seedDelivery("sent");
    await db.update(deliveries).set({ status: "unknown" }).where(eq(deliveries.id, ids.deliveryId));
    const out = await (await app.request(`/content/${ids.contentId}`, { headers: { cookie } })).text();
    expect(out).toContain("did not confirm this post, so it may already be published. Check there before you retry.");
  });

  it("answers a plain form submit with 409, the explanation and the typed text", async () => {
    if (!TEST_DB) return;
    const ids = await seedDelivery("sent");
    const res = await app.request(`/content/${ids.contentId}/posts/${ids.postId}/description`, {
      method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ description: typedHtml }),
    });
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe(`${notChanged} Your text is below in case you want to copy it.\n\n${typedHtml}`);
  });

  it("keeps the edit form with the platform message when the text is not accepted", async () => {
    if (!TEST_DB) return;
    const ids = await seedDelivery("scheduled");
    const long = `<i>${"x".repeat(2300)}`;
    const res = await save(ids, { description: long, language: "pl" });
    expect(res.status).toBe(200);
    const trigger = toast(res);
    expect(trigger.tone).toBe("warn");
    expect(trigger.msg).toContain("caption exceeds");
    const out = await res.text();
    expect(out).toMatch(/role="alert">[^<]*caption exceeds/);
    expect(out).toContain(`&lt;i&gt;${"x".repeat(2300)}</textarea>`);
    expect((await stored(ids.postId)).description).toBe("weak llm caption");
  });

  it("saves the description of a scheduled post", async () => {
    if (!TEST_DB) return;
    const ids = await seedDelivery("scheduled");
    await db.insert(media).values({ id: "00000000-0000-4000-8000-000000000001", workspace_id: workspaceId, checksum: ids.postId, storage_key: `k-${ids.postId}`, url: "https://cdn/x.mp4", kind: "video", mime: "video/mp4" });
    const res = await save(ids, { description: "still in time" });
    expect(toast(res)).toEqual({ tone: "ok", msg: "Description saved" });
    expect((await stored(ids.postId)).description).toBe("still in time");
  });

  it("says why a post is held next to its status", async () => {
    if (!TEST_DB) return;
    const reason = "The channel is paused. Resume it to publish this post.";
    const ids = await seedDelivery("held");
    const page = async () => (await app.request(`/content/${ids.contentId}`, { headers: { cookie } })).text();
    await db.update(deliveries).set({ last_error: reason }).where(eq(deliveries.id, ids.deliveryId));
    expect(await page()).toContain(reason);
    // A waiting post that is no longer held does not repeat an old reason.
    await db.update(deliveries).set({ status: "scheduled" }).where(eq(deliveries.id, ids.deliveryId));
    expect(await page()).not.toContain(reason);
  });

  it("shows the brand-resolved publish control (checkbox + target), not a channel picker", async () => {
    if (!TEST_DB) return;
    const { contentId } = await seedMapped();
    const out = await (await app.request(`/content/${contentId}`, { headers: { cookie } })).text();
    expect(out).toContain('name="postIds"');
    expect(out).toContain("@tsa");
    expect(out).toContain("Publish now");
    expect(out).toContain("psPublish(");
    expect(out).not.toContain('name="channelId"');
  });

  it("warns when the content has no brand (planned but unmapped)", async () => {
    if (!TEST_DB) return;
    const [c] = await db.insert(content).values({ workspace_id: workspaceId, title: "Orphan", status: "approved" }).returning();
    await db.insert(posts).values({ workspace_id: workspaceId, content_id: c!.id, platform: "instagram", status: "planned", video_url: "https://cdn/x.mp4" });
    const out = await (await app.request(`/content/${c!.id}`, { headers: { cookie } })).text();
    expect(out).toContain("Set in Brands");
    expect(out).not.toContain('name="postIds"');
  });

  it("per-row publish resolves the brand channel and shows the delivery link", async () => {
    if (!TEST_DB) return;
    const { contentId, postId } = await seedMapped();
    const res = await app.request(`/content/${contentId}/posts/${postId}/publish`, {
      method: "POST", headers: htmx, body: new URLSearchParams({ mode: "now" }),
    });
    expect(res.status).toBe(200);
    expect(publishPost).toHaveBeenCalledWith(expect.objectContaining({ postId, when: "now" }), workspaceId);
    expect(await res.text()).toContain("view delivery");
  });

  it("restores planned status across content views and card edits after cancellation", async () => {
    if (!TEST_DB) return;
    const { contentId, postId } = await seedMapped();
    await app.request(`/content/${contentId}/posts/${postId}/publish`, {
      method: "POST", headers: htmx, body: new URLSearchParams({ mode: "now" }),
    });
    const post = await db.query.posts.findFirst({ where: eq(posts.id, postId) });
    const canceled = await app.request(`/queue/${post!.delivery_id}/cancel`, {
      method: "POST", headers: { cookie },
    });
    expect(canceled.status).toBe(303);
    expect(await db.query.posts.findFirst({ where: eq(posts.id, postId) })).toMatchObject({ status: "planned", delivery_id: null });
    for (const path of ["/content", `/content/${contentId}`,
      `/content/${contentId}/posts/${postId}/card`, `/content/${contentId}/posts/${postId}/edit`]) {
      const res = await app.request(path, { headers: { cookie } });
      expect(res.status).toBe(200);
      const out = await res.text();
      expect(out).toMatch(/planned/i);
      expect(out).not.toMatch(/>scheduled<|instagram: scheduled|>canceled</);
    }
  });

  it("batch publish schedules all selected posts at a future time", async () => {
    if (!TEST_DB) return;
    const { contentId, postId } = await seedMapped();
    const when = new Date(Date.now() + 3_600_000).toISOString();
    const res = await app.request(`/content/${contentId}/publish-batch`, {
      method: "POST", headers: htmx, body: new URLSearchParams({ postIds: postId, mode: "schedule", at: when }),
    });
    expect(res.status).toBe(200);
    expect(publishPost).toHaveBeenCalledWith(expect.objectContaining({ postId, when }), workspaceId);
    expect(await res.text()).toContain("view delivery");
  });

  it("says every platform is already scheduled when nothing is left to publish", async () => {
    if (!TEST_DB) return;
    const { contentId, postId } = await seedMapped();
    await app.request(`/content/${contentId}/posts/${postId}/publish`, { method: "POST", headers: htmx });
    const out = await (await app.request(`/content/${contentId}`, { headers: { cookie } })).text();
    expect(out).toContain("Nothing to publish — every platform is already scheduled, sent or unmapped.");
  });

  it.each(["scheduled", "held"] as const)("offers no new time for a %s post of a removed channel, alone or with the others", async (status) => {
    if (!TEST_DB) return;
    const { contentId, postId } = await seedMapped();
    await app.request(`/content/${contentId}/posts/${postId}/publish`, { method: "POST", headers: htmx });
    await db.update(deliveries).set({ status }).where(eq(deliveries.workspace_id, workspaceId));
    const [live] = await db.insert(channels).values({ workspace_id: workspaceId, platform: "facebook", platform_id: "fb1", connection_mode: "manual_token", token_encrypted: "", webhook_secret: "w" }).returning();
    const [d] = await db.insert(deliveries).values({ workspace_id: workspaceId, channel_id: live!.id, format: "reel", status: "scheduled", payload: {}, scheduled_at: new Date(), run_at: new Date() }).returning();
    const [other] = await db.insert(posts).values({ workspace_id: workspaceId, content_id: contentId, platform: "facebook", status: "scheduled", delivery_id: d!.id }).returning();
    await db.update(channels).set({ deleted_at: new Date() }).where(eq(channels.platform_id, "ig1"));
    const out = await (await app.request(`/content/${contentId}`, { headers: { cookie } })).text();
    expect(out).toContain("The channel for this post was removed, so it cannot be published.");
    expect(out).not.toContain(`/content/${contentId}/posts/${postId}/reschedule`);
    expect(out).toContain(`/content/${contentId}/posts/${other!.id}/reschedule`);
    expect(out).not.toContain(`action="/content/${contentId}/reschedule"`);
    expect(out).toContain("The channel for one of these posts was removed, so they cannot all be rescheduled together.");
  });

  it("an already-published post shows the link, not a publish control", async () => {
    if (!TEST_DB) return;
    await db.insert(brands).values({ workspace_id: workspaceId, key: "tsa", name: "TSA" });
    const [c] = await db.insert(content).values({ workspace_id: workspaceId, title: "live", profile: "tsa" }).returning();
    await db.insert(posts).values({ workspace_id: workspaceId, content_id: c!.id, platform: "instagram", status: "published", published_url: "https://www.instagram.com/reel/ABC/" });
    const out = await (await app.request(`/content/${c!.id}`, { headers: { cookie } })).text();
    expect(out).toContain("open ↗");
    expect(out).not.toContain('name="postIds"');
  });

  it("a non-http published_url (javascript:) renders as inert text, never an href", async () => {
    if (!TEST_DB) return;
    const [c] = await db.insert(content).values({ workspace_id: workspaceId, title: "xss" }).returning();
    await db.insert(posts).values({ workspace_id: workspaceId, content_id: c!.id, platform: "instagram", status: "published", published_url: "javascript:fetch('/api-keys')" });
    const out = await (await app.request(`/content/${c!.id}`, { headers: { cookie } })).text();
    expect(out).not.toContain('href="javascript:');
    expect(out).toContain("<code");
  });
});

it("reschedule forms return 404 for invalid resource identifiers", async () => {
  if (!TEST_DB) return;
  for (const path of ["/content/bad/reschedule", "/content/00000000-0000-4000-8000-000000000000/posts/bad/reschedule"]) {
    const res = await app.request(path, { method: "POST", headers: htmx, body: new URLSearchParams({ scheduledAt: new Date(Date.now() + 3600_000).toISOString() }).toString() });
    expect(res.status).toBe(404);
  }
});

describe("content badge follows its posts", () => {
  type Sent = (typeof deliveries.$inferInsert)["status"];
  // A plain string is a post without a delivery; "d:x" is a post whose delivery is in state x.
  async function seed(states: string[], status = "draft", title = "Badge", ws = workspaceId) {
    const [c] = await db.insert(content).values({ workspace_id: ws, title, status }).returning();
    for (const state of states) await addPost(c!.id, state, ws);
    return c!.id;
  }
  async function addPost(contentId: string, state: string, ws = workspaceId) {
    let delivery_id: string | null = null;
    if (state.startsWith("d:")) {
      const [ch] = await db.insert(channels).values({ workspace_id: ws, platform: "instagram", platform_id: crypto.randomUUID(), connection_mode: "manual_token", token_encrypted: "", webhook_secret: "w" }).returning();
      const [d] = await db.insert(deliveries).values({ workspace_id: ws, channel_id: ch!.id, format: "reel", status: state.slice(2) as Sent, payload: {}, scheduled_at: new Date(), run_at: new Date() }).returning();
      delivery_id = d!.id;
    }
    // The delivery state wins over the post's own, so the latter is left stale here.
    await db.insert(posts).values({ workspace_id: ws, content_id: contentId, platform: "instagram", status: delivery_id ? "planned" : state, delivery_id });
  }
  const page = async (path: string) => (await app.request(path, { headers: { cookie } })).text();
  const badgeIn = (chunk: string) => chunk.match(/<span class="badge tone-(\w+)">([^<]*)</)?.slice(1).join(":");
  const listBadge = (out: string, id: string) => badgeIn(out.split(`href="/content/${id}"`)[1]?.split("</a>")[0] ?? "");
  const detailBadge = async (id: string) => badgeIn((await page(`/content/${id}`)).split("<h3>Content</h3>")[1]!);
  const listed = (out: string) => [...out.matchAll(/class="lib-card" href="\/content\/([^"]+)"/g)].map((m) => m[1]!).sort();

  const ATTENTION = "warn:Needs attention";
  const SCHEDULED = "info:scheduled";
  const PUBLISHED = "ok:Published";
  const DRAFT = "neutral:draft";

  it.each([
    [["d:failed"], ATTENTION], [["d:held"], ATTENTION], [["d:unknown"], ATTENTION], [["needs_attention"], ATTENTION],
    [["d:scheduled"], SCHEDULED], [["d:sending"], SCHEDULED], [["d:processing"], SCHEDULED], [["publishing"], SCHEDULED],
    [["d:sent"], PUBLISHED], [["published"], PUBLISHED], [["published_external"], PUBLISHED],
    [[], DRAFT], [["planned"], DRAFT], [["d:canceled"], DRAFT], [["planned", "canceled"], DRAFT],
    [["d:sent", "d:failed"], ATTENTION], [["d:scheduled", "d:held"], ATTENTION],
    [["d:sent", "d:scheduled"], SCHEDULED], [["d:sent", "planned", "d:canceled"], PUBLISHED],
  ])("posts %j read %s on the list and the content page", async (states, badge) => {
    if (!TEST_DB) return;
    const id = await seed(states);
    expect(listBadge(await page("/content"), id)).toBe(badge);
    expect(await detailBadge(id)).toBe(badge);
  });

  it("shows any other stored status as it is", async () => {
    if (!TEST_DB) return;
    const id = await seed(["d:failed"], "in review");
    expect(listBadge(await page("/content"), id)).toBe("neutral:in review");
    expect(await detailBadge(id)).toBe("neutral:in review");
  });

  it("filters and offers statuses by what the badges say", async () => {
    if (!TEST_DB) return;
    const draft = await seed([]);
    const scheduled = await seed(["d:scheduled"]);
    const imported = await seed([], "scheduled");
    const failed = await seed(["d:failed"]);
    expect(listed(await page("/content?status=draft"))).toEqual([draft]);
    expect(listed(await page("/content?status=scheduled"))).toEqual([scheduled, imported].sort());
    expect(listed(await page("/content?status=needs_attention"))).toEqual([failed]);
    expect((await page("/content")).match(/Open to fix/g)).toHaveLength(1);
    const options = (await page("/content")).split('name="status"')[1]!.split("</select>")[0]!;
    expect([...options.matchAll(/value="([^"]*)"/g)].map((m) => m[1])).toEqual(["", "draft", "needs_attention", "scheduled"]);
    expect(options).toContain(">Needs attention</option>");
  });

  it("finds a match older than the newest 200 contents", async () => {
    if (!TEST_DB) return;
    const id = await seed(["d:scheduled"]);
    await db.update(content).set({ created_at: new Date("2020-01-01T00:00:00Z") }).where(eq(content.id, id));
    await db.insert(content).values(Array.from({ length: 205 }, (_, i) => ({ workspace_id: workspaceId, title: `filler ${i}`, status: "draft" })));
    expect(listed(await page("/content?status=scheduled"))).toEqual([id]);
    expect(listed(await page("/content?status=draft"))).toHaveLength(200);
  });

  it("ignores content, posts and statuses of another workspace", async () => {
    if (!TEST_DB) return;
    const [other] = await db.insert(workspaces).values({ name: "other", slug: `other-${crypto.randomUUID()}` }).returning();
    try {
      const theirs = await seed(["d:failed"], "draft", "Theirs", other!.id);
      const mine = await seed([]);
      await addPost(mine, "d:scheduled", other!.id);
      const out = await page("/content");
      expect(listed(out)).toEqual([mine]);
      expect(listBadge(out, mine)).toBe(DRAFT);
      expect(out).not.toContain('value="needs_attention"');
      expect(listed(await page("/content?status=needs_attention"))).toEqual([]);
      expect((await app.request(`/content/${theirs}`, { headers: { cookie } })).status).toBe(404);
    } finally {
      await db.delete(workspaces).where(eq(workspaces.id, other!.id));
    }
  });

  it("updates the content page badge together with the publish panel", async () => {
    if (!TEST_DB) return;
    const { contentId, postId } = await seedMapped();
    await db.update(content).set({ status: "draft" }).where(eq(content.id, contentId));
    const out = await (await app.request(`/content/${contentId}/posts/${postId}/publish`, { method: "POST", headers: htmx })).text();
    expect(badgeIn(out.split('id="content-status" hx-swap-oob="true">')[1] ?? "")).toBe(SCHEDULED);
  });

  it("leaves the status of the content API as stored", async () => {
    if (!TEST_DB) return;
    const id = await seed(["d:scheduled"]);
    const api = async (path: string) => (await (await app.request(path, { headers: { cookie } })).json()) as { data: unknown };
    expect((await api(`/api/v1/content/${id}`)).data).toMatchObject({ status: "draft" });
    expect((await api("/api/v1/content?status=draft")).data).toMatchObject({ items: [{ id, status: "draft" }] });
    expect((await api("/api/v1/content?status=scheduled")).data).toMatchObject({ items: [] });
  });
});
