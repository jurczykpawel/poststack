import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { users, workspaces, channels, deliveries, outboundDeliveries, rateLimitCounters } from "@/db/schema";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
const EMAIL = "queue-ui@example.test";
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
    where: eq(users.email, EMAIL), columns: {},
    with: { workspaceMembers: { columns: { workspace_id: true } } },
  });
  for (const m of prior?.workspaceMembers ?? []) await db.delete(workspaces).where(eq(workspaces.id, m.workspace_id));
  await db.delete(users).where(eq(users.email, EMAIL));
  await db.delete(rateLimitCounters); // the register rate-limit is DB-backed + shared across files
  await db.delete(workspaces); // single-tenant test — clear leftover workspaces so register isn't multitenant-locked (pro lacks multi_workspace)
  const res = await app.request("/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  cookie = cookieFrom(res);
  const user = await db.query.users.findFirst({
    where: eq(users.email, EMAIL), columns: {},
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
  await db.delete(deliveries).where(eq(deliveries.workspace_id, workspaceId));
  await db.delete(channels).where(eq(channels.workspace_id, workspaceId));
});

async function seedDelivery(status: (typeof deliveries.$inferInsert)["status"], lastError?: string): Promise<{ chId: string; id: string }> {
  const [ch] = await db.insert(channels).values({
    workspace_id: workspaceId, platform: "instagram", platform_id: `acct-${Math.random()}`, display_name: "Queue Chan",
    token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "w", status: "active",
  }).returning({ id: channels.id });
  const [d] = await db.insert(deliveries).values({
    workspace_id: workspaceId, channel_id: ch!.id, format: "reel", status,
    payload: { format: "reel", media: [] }, scheduled_at: new Date(), run_at: new Date(), last_error: lastError ?? null,
  }).returning({ id: deliveries.id });
  return { chId: ch!.id, id: d!.id };
}

const htmx = () => ({ cookie, "HX-Request": "true", "content-type": "application/x-www-form-urlencoded" });

describe("queue section", () => {
  it("redirects to login without a session", async () => {
    if (!TEST_DB) return;
    expect((await app.request("/queue")).status).toBe(302);
  });

  it("lists problem posts with their channel, format and reason", async () => {
    if (!TEST_DB) return;
    await seedDelivery("failed", "rate limited");
    const out = await (await app.request("/queue?status=attention", { headers: { cookie } })).text();
    expect(out).toContain("Queue Chan");
    expect(out).toContain("reel");
    expect(out).toContain("rate limited");
  });

  it("detail renders the payload + last-error panel", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("failed", "boom");
    const out = await (await app.request(`/queue/${id}`, { headers: { cookie } })).text();
    expect(out).toContain("Payload");
    expect(out).toContain("Last error");
    expect(out).toContain("boom");
  });

  it("detail shows a split Story and the readable auto-Story card-fallback reason", async () => {
    if (!TEST_DB) return;
    const { chId, id } = await seedDelivery("sent");
    await db.update(deliveries).set({ payload: { format: "story", media: [], _storyClipHandles: ["S1", "S2", "S3"] } }).where(eq(deliveries.id, id));
    await db.insert(outboundDeliveries).values({ workspace_id: workspaceId, channel_id: chId, delivery_key: `auto-story:${id}`, task_name: "publish-story", status: "sent", payload: { storyFallbackReason: "video_duration" } });
    const out = await (await app.request(`/queue/${id}`, { headers: { cookie } })).text();
    expect(out).toContain("Published as 3 consecutive Instagram Stories");
    expect(out).toContain("Story sent as a card: the video is shorter than 3 s or longer than Facebook&#39;s 120 s.");
  });

  it("retry re-queues a failed delivery (status flips off failed)", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("failed");
    const res = await app.request(`/queue/${id}/retry`, { method: "POST", headers: htmx() });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="data-list"');
    const row = await db.query.deliveries.findFirst({ where: eq(deliveries.id, id) });
    expect(row!.status).not.toBe("failed");
  });

  it("cancel cancels a scheduled delivery", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("scheduled");
    const { posts, content } = await import("@/db/schema");
    const [parent] = await db.insert(content).values({ workspace_id: workspaceId, title: "Cancel reproduction" }).returning();
    const [post] = await db.insert(posts).values({ workspace_id: workspaceId, content_id: parent!.id, platform: "facebook", status: "scheduled", delivery_id: id }).returning();
    const get = async (path: string) => (await (await app.request(`/api/v1${path}`, { headers: { cookie } })).json()).data;
    expect((await get(`/posts/${post!.id}`)).delivery).toMatchObject({ id, status: "scheduled" });
    const beforeContent = await get(`/content/${parent!.id}`);
    const res = await app.request(`/queue/${id}/cancel`, { method: "POST", headers: htmx() });
    expect(res.status).toBe(200);
    const row = await db.query.deliveries.findFirst({ where: eq(deliveries.id, id) });
    expect(row!.status).toBe("canceled");
    const afterPost = await get(`/posts/${post!.id}`);
    const afterContent = await get(`/content/${parent!.id}`);
    expect({ post: afterPost, contentPost: afterContent.posts[0] }).toMatchObject({
      post: { status: "planned", deliveryId: null, delivery: null },
      contentPost: { status: "planned", deliveryId: null, delivery: null },
    });
    expect(beforeContent.posts[0].delivery).toMatchObject({ id, status: "scheduled" });
    await db.delete(posts).where(eq(posts.id, post!.id));
    await db.delete(content).where(eq(content.id, parent!.id));
  });

  it("MQA13-B09: failed and held deliveries cancel via API and panel and leave attention", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("failed", "boom");
    expect(await (await app.request(`/queue/${id}`, { headers: { cookie } })).text()).toContain(`action="/queue/${id}/cancel"`);
    expect(await (await app.request("/queue?status=attention", { headers: { cookie } })).text()).toContain(`/queue/${id}/cancel`);
    expect((await app.request(`/api/v1/deliveries/${id}/cancel`, { method: "POST", headers: { cookie } })).status).toBe(204);
    expect((await db.query.deliveries.findFirst({ where: eq(deliveries.id, id) }))!.status).toBe("canceled");
    expect(await (await app.request("/queue?status=attention", { headers: { cookie } })).text()).not.toContain(`/queue/${id}/cancel`);
    const { id: held } = await seedDelivery("held");
    expect((await app.request(`/queue/${held}/cancel`, { method: "POST", headers: htmx() })).status).toBe(200);
    const { id: sent } = await seedDelivery("sent");
    expect((await app.request(`/queue/${sent}/cancel`, { method: "POST", headers: htmx() })).status).toBe(409);
  });

  const statusOf = async (id: string) => (await db.query.deliveries.findFirst({ where: eq(deliveries.id, id) }))!.status;
  const views = async (id: string) => Promise.all([`/queue/${id}`, "/queue?status=attention", `/queue?open=${id}`]
    .map(async (path) => (await app.request(path, { headers: { cookie } })).text()));
  async function seedPosts(deliveryId: string, n: number) {
    const { posts } = await import("@/db/schema");
    return db.insert(posts).values(Array.from({ length: n }, () => ({ workspace_id: workspaceId, platform: "instagram", status: "needs_attention", delivery_id: deliveryId }))).returning({ id: posts.id });
  }
  const postsLeft = async (ids: { id: string }[]) => {
    const { posts } = await import("@/db/schema");
    return (await db.select({ id: posts.id, delivery: posts.delivery_id }).from(posts).where(inArray(posts.id, ids.map((p) => p.id))));
  };

  it("an unconfirmed publication cannot be canceled: it offers Retry and Delete post", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("unknown", "boom");
    const [post] = await seedPosts(id, 1);
    const api = await app.request(`/api/v1/deliveries/${id}/cancel`, { method: "POST", headers: { cookie } });
    expect(api.status).toBe(409);
    expect((await api.json()).error.message).toMatch(/check the platform/i);
    expect((await app.request(`/queue/${id}/cancel`, { method: "POST", headers: htmx() })).status).toBe(409);
    expect(await statusOf(id)).toBe("unknown");
    expect(await postsLeft([post!])).toEqual([{ id: post!.id, delivery: id }]);
    for (const out of await views(id)) {
      expect(out).not.toContain(`/queue/${id}/cancel`);
      expect(out).toMatch(new RegExp(`<form[^>]*action="/queue/${id}/retry"[^>]*hx-confirm="This post may already be published[^"]*second time`));
      expect(out).toMatch(new RegExp(`<form[^>]*action="/queue/${id}/delete"[^>]*hx-confirm="Delete this post from PostStack\\? It may still be published`));
    }
  });

  it("an unconfirmed publication says everywhere to check the platform first", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("unknown");
    for (const out of [...await views(id), await (await app.request("/overview", { headers: { cookie } })).text()]) {
      expect(out).toContain("did not confirm this post, so it may already be published. Check there before you retry.");
    }
  });

  it("canceling a Story with a published part warns that publishing it again repeats that part", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("failed", "boom");
    for (const out of await views(id)) expect(out).not.toContain("Part of this Story");
    await db.update(deliveries).set({ format: "story", payload: { format: "story", media: [], _storyClipHandles: ["1"] } }).where(eq(deliveries.id, id));
    for (const out of await views(id)) {
      const forms = out.match(new RegExp(`<form[^>]*action="/queue/${id}/cancel"[^>]*>`, "g"))!;
      for (const form of forms) expect(form).toContain("Part of this Story is already published");
    }
  });

  it("a refused text leaves the list, the panel and the typed text on screen", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("failed", "boom");
    await db.update(deliveries).set({ format: "text", payload: { format: "text", media: [], caption: "old" } }).where(eq(deliveries.id, id));
    await db.update(channels).set({ platform: "facebook" }).where(eq(channels.workspace_id, workspaceId));
    const res = await app.request(`/queue/${id}/text`, { method: "POST", headers: htmx(), body: "text=" });
    expect(res.status).toBe(422);
    expect(res.headers.get("HX-Reswap")).toBe("none");
    expect(JSON.parse(res.headers.get("HX-Trigger")!)["ps:toast"].tone).toBe("warn");
  });

  it("Retry re-queues an unconfirmed publication", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("unknown", "boom");
    expect((await retry(id, "unknown", 0)).status).toBe(200);
    expect(await statusOf(id)).toBe("scheduled");
  });

  it("a failed post has a text form but no new time, and saving points to Retry", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("failed", "boom");
    await db.update(deliveries).set({ format: "text", payload: { format: "text", media: [], caption: "old" } }).where(eq(deliveries.id, id));
    await db.update(channels).set({ platform: "facebook" }).where(eq(channels.workspace_id, workspaceId));
    const panel = await (await app.request(`/queue?open=${id}`, { headers: { cookie } })).text();
    expect(panel).toContain(`action="/queue/${id}/text"`);
    expect(panel).not.toContain(`/queue/${id}/reschedule`);
    expect(panel).not.toContain(`/queue/${id}/publish-now`);
    const res = await app.request(`/queue/${id}/text`, { method: "POST", headers: htmx(), body: "text=corrected" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.headers.get("HX-Trigger")!)["ps:toast"]).toEqual({ tone: "ok", msg: "Text saved. Use Retry to send it." });
    expect(await statusOf(id)).toBe("failed");
  });

  it("accepts only one concurrent edit of a standalone delivery", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("scheduled");
    await db.update(deliveries).set({ format: "text", payload: { format: "text", media: [], caption: "old" } }).where(eq(deliveries.id, id));
    await db.update(channels).set({ platform: "facebook" }).where(eq(channels.workspace_id, workspaceId));
    const panel = await (await app.request(`/queue?open=${id}`, { headers: { cookie } })).text();
    const seenText = panel.match(/name="seenText" value="([^"]+)"/)?.[1];
    expect(seenText).toBeTruthy();
    const drafts = ["one", "two"];
    const results = await Promise.all(drafts.map(text => app.request(`/queue/${id}/text`, {
      method: "POST", headers: htmx(), body: new URLSearchParams({ text, seenText: seenText! }),
    })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const row = await db.query.deliveries.findFirst({ where: eq(deliveries.id, id) });
    expect(row?.payload).toMatchObject({ caption: drafts[results.findIndex(r => r.status === 200)] });
  });

  const retry = (id: string, seenStatus?: string, seenAttempts?: number) => app.request(`/queue/${id}/retry`, {
    method: "POST", headers: htmx(),
    body: seenStatus ? new URLSearchParams({ seenStatus, seenAttempts: String(seenAttempts) }).toString() : "",
  });
  const jobs = async (id: string) => (await db.execute(sql`select 1 from graphile_worker.jobs where key = ${`publish:${id}`}`)).rows.length;

  it("Retry from a card shown before the post changed is refused and queues nothing", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("failed");
    expect((await retry(id, "failed", 0)).status).toBe(200);
    await db.update(deliveries).set({ status: "unknown", attempts: 1 }).where(eq(deliveries.id, id));
    await db.execute(sql`select graphile_worker.remove_job(${`publish:${id}`})`);
    for (const seen of [["failed", 0], ["unknown", 0], []] as [string?, number?][]) {
      const res = await retry(id, ...seen);
      expect(res.status).toBe(409);
      expect(res.headers.get("HX-Trigger")).toContain("This post has changed. Refresh the list");
    }
    expect(await statusOf(id)).toBe("unknown");
    expect(await jobs(id)).toBe(0);
    await db.update(deliveries).set({ last_error: "the reason now" }).where(eq(deliveries.id, id));
    const detail = await app.request(`/queue/${id}/retry`, { method: "POST", headers: { ...htmx(), "HX-Target": "post-detail-head" }, body: "" });
    expect(await detail.text()).toMatch(/id="post-detail-error" hx-swap-oob="true"[\s\S]*the reason now/);
    expect((await retry(id, "unknown", 1)).status).toBe(200);
    expect(await jobs(id)).toBe(1);
  });

  it("every Retry form carries the state and attempts it was drawn with", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("unknown");
    await db.update(deliveries).set({ attempts: 2 }).where(eq(deliveries.id, id));
    for (const out of await views(id)) {
      const forms = out.match(new RegExp(`<form[^>]*action="/queue/${id}/retry"[\\s\\S]*?</form>`, "g"))!;
      for (const form of forms) {
        expect(form).toContain('name="seenStatus" value="unknown"');
        expect(form).toContain('name="seenAttempts" value="2"');
      }
    }
  });

  it("editing the date or text does not put an unconfirmed post back in the plan", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("unknown");
    const [post] = await seedPosts(id, 1);
    for (const body of [{ scheduledDate: new Date(Date.now() + 86_400_000).toISOString() }, { description: "new" }]) {
      const res = await app.request(`/api/v1/posts/${post!.id}`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(res.status).toBe(409);
    }
    expect(await statusOf(id)).toBe("unknown");
    expect(await postsLeft([post!])).toEqual([{ id: post!.id, delivery: id }]);
  });

  it("Delete post removes an unconfirmed publication that has no post", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("unknown");
    expect((await app.request(`/queue/${id}/delete`, { method: "POST", headers: htmx() })).status).toBe(200);
    expect(await statusOf(id)).toBe("canceled");
    expect(await (await app.request("/queue?status=attention", { headers: { cookie } })).text()).not.toContain(id);
  });

  it("Delete post removes every post sharing the publication and says how many", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("unknown");
    const linked = await seedPosts(id, 3);
    for (const out of await views(id)) expect(out).toMatch(/hx-confirm="Delete the 3 posts that share this publication from PostStack\?/);
    expect((await app.request(`/queue/${id}/delete`, { method: "POST", headers: htmx() })).status).toBe(200);
    expect(await postsLeft(linked)).toEqual([]);
    expect(await statusOf(id)).toBe("canceled");
  });

  it("Delete post is refused for every other state, and deleting through the API still works", async () => {
    if (!TEST_DB) return;
    const { id: failed } = await seedDelivery("failed");
    const [kept] = await seedPosts(failed, 1);
    expect((await app.request(`/queue/${failed}/delete`, { method: "POST", headers: htmx() })).status).toBe(409);
    expect(await postsLeft([kept!])).toHaveLength(1);
    for (const out of await views(failed)) expect(out).not.toContain(`/queue/${failed}/delete`);
    const { id } = await seedDelivery("unknown");
    const [post] = await seedPosts(id, 1);
    expect((await app.request(`/api/v1/posts/${post!.id}`, { method: "DELETE", headers: { cookie } })).status).toBeLessThan(300);
    expect(await statusOf(id)).toBe("canceled");
  });

  it("a file used by an unconfirmed publication asks to delete the post, not to cancel it", async () => {
    if (!TEST_DB) return;
    const { media } = await import("@/db/schema");
    const { deleteMedia } = await import("@/lib/media/service");
    const { id } = await seedDelivery("unknown");
    const [file] = await db.insert(media).values({ workspace_id: workspaceId, url: "https://cdn.example.test/a.jpg", kind: "image", status: "ready", checksum: "x", storage_key: "x" }).returning({ id: media.id });
    await db.update(deliveries).set({ payload: { format: "image", media: [{ mediaId: file!.id }] } }).where(eq(deliveries.id, id));
    await expect(deleteMedia(file!.id, { storage: { delete: async () => {}, publicUrl: (k: string) => k } as never }, workspaceId))
      .rejects.toThrow(/Delete the post with an unconfirmed publication to delete the file\./);
    await db.delete(media).where(eq(media.id, file!.id));
  });

  it("MQA13-B06: Retry asks for confirmation in the panel and in the list", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("failed", "boom");
    const detail = await (await app.request(`/queue/${id}`, { headers: { cookie } })).text();
    const list = await (await app.request("/queue?status=attention", { headers: { cookie } })).text();
    const panel = await (await app.request(`/queue?open=${id}`, { headers: { cookie } })).text(); // the panel on the list page
    expect(panel).toContain(`action="/queue/${id}/cancel"`);
    for (const out of [detail, list, panel]) {
      expect(out).toMatch(new RegExp(`<form[^>]*action="/queue/${id}/retry"[^>]*hx-confirm=`));
    }
  });

  it("reschedule returns the fresh list and updates the job and detail timeline", async () => {
    if (!TEST_DB) return;
    const { id } = await seedDelivery("held");
    const scheduledAt = new Date(Date.now() + 3600_000).toISOString();
    const res = await app.request(`/queue/${id}/reschedule`, { method: "POST", headers: htmx(), body: new URLSearchParams({ scheduledAt }).toString() });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.headers.get("HX-Trigger")!)["ps:toast"].msg).toBe("Schedule changed.");
    expect(await res.text()).toContain('id="data-list"');
    const row = await db.query.deliveries.findFirst({ where: eq(deliveries.id, id) });
    expect(row!.status).toBe("scheduled");
    expect(row!.scheduled_at.toISOString()).toBe(scheduledAt);
    const page = await (await app.request(`/queue/${id}`, { headers: { cookie } })).text();
    expect(page).toContain("Reschedule");
    expect(page).toContain("TikTok Direct Post");
    expect((await app.request(`/queue/${id}/reschedule`, { method: "POST", headers: htmx(), body: "scheduledAt=bad" })).status).toBe(422);
  });

  it("a delivery id from another workspace 404s", async () => {
    if (!TEST_DB) return;
    const otherWs = (await db.insert(workspaces).values({ name: "Other", slug: `other-q-${Math.random().toString(36).slice(2)}` }).returning())[0].id;
    const [ch] = await db.insert(channels).values({ workspace_id: otherWs, platform: "instagram", platform_id: "x", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "w" }).returning({ id: channels.id });
    const [d] = await db.insert(deliveries).values({ workspace_id: otherWs, channel_id: ch!.id, format: "reel", status: "failed", payload: {}, scheduled_at: new Date(), run_at: new Date() }).returning({ id: deliveries.id });
    expect((await app.request(`/queue/${d!.id}`, { headers: { cookie } })).status).toBe(404);
    await db.delete(workspaces).where(eq(workspaces.id, otherWs));
  });
});


afterEach(() => vi.unstubAllGlobals());

describe("posts of a removed channel", () => {
  const SENTENCE = "The channel for this post was removed, so it cannot be published.";
  const get = async (path: string) => (await app.request(path, { headers: { cookie } })).text();
  /** The markup of one post's row on the sectioned page or in a full list. */
  const rowOf = (page: string, id: string) => {
    const at = page.search(new RegExp(`<(li|tr)[^>]*data-row="${id}"`));
    expect(at).toBeGreaterThan(-1);
    return page.slice(at, page.indexOf(page.startsWith("<li", at) ? "</li>" : "</tr>", at));
  };
  async function views(status: (typeof deliveries.$inferInsert)["status"], removed: boolean) {
    const { chId, id } = await seedDelivery(status, "stored reason");
    if (removed) await db.update(channels).set({ deleted_at: new Date() }).where(eq(channels.id, chId));
    const section = status === "held" || status === "failed" || status === "unknown" ? "attention"
      : status === "sent" ? "published" : status === "canceled" ? "canceled" : "scheduled";
    const list = [rowOf(await get(`/queue?status=${section}&channel=${chId}`), id)];
    if (section !== "attention") list.push(rowOf(await get(`/queue?channel=${chId}`), id));
    const opened = await get(`/queue?status=${section}&channel=${chId}&open=${id}`);
    const panel = opened.slice(opened.indexOf("q-panel-status"), opened.indexOf("q-tech"));
    return { list, panel, page: await get(`/queue/${id}`) };
  }

  for (const status of ["scheduled", "held"] as const) {
    it(`says so on the list, the panel and the post page: ${status}`, async () => {
      if (!TEST_DB) return;
      const v = await views(status, true);
      for (const out of [...v.list, v.panel, v.page]) expect(out).toContain(SENTENCE);
    });
  }

  it("leaves a normal channel and every other status as they were", async () => {
    if (!TEST_DB) return;
    const cases = [
      ["scheduled", false], ["held", false], ["sending", true], ["processing", true],
      ["sent", true], ["canceled", true], ["failed", true], ["unknown", true],
    ] as const;
    for (const [status, removed] of cases) {
      const v = await views(status, removed);
      for (const out of [...v.list, v.panel, v.page]) expect(out, `${status} removed=${removed}`).not.toContain(SENTENCE);
      expect(v.page).toContain("stored reason");
    }
  });

  it("the remove dialog counts the channel's waiting posts of this workspace", async () => {
    if (!TEST_DB) return;
    const dialog = async (id: string) => /hx-confirm="(Remove this channel[^"]*)"/.exec(await get(`/channels/${id}`))?.[1];
    const plain = "Remove this channel? It stops publishing and leaves the list. Its conversations stay in the inbox, but you cannot reply until you connect it again. We stop collecting statistics and keep past data.";
    const { chId } = await seedDelivery("sent");
    expect(await dialog(chId)).toBe(plain);

    const add = (status: "scheduled" | "held" | "sending" | "canceled", workspace = workspaceId) =>
      db.insert(deliveries).values({ workspace_id: workspace, channel_id: chId, format: "reel", status, payload: {}, scheduled_at: new Date(), run_at: new Date() });
    const [other] = await db.insert(workspaces).values({ name: "Other", slug: `other-r-${Math.random().toString(36).slice(2)}` }).returning();
    await add("sending");
    await add("canceled");
    await add("scheduled", other!.id);
    await seedDelivery("scheduled"); // another channel
    expect(await dialog(chId)).toBe(plain);

    await add("scheduled");
    expect(await dialog(chId)).toBe(`${plain} 1 scheduled post on it will not be published while it is removed.`);
    await add("held");
    expect(await dialog(chId)).toBe(`${plain} 2 scheduled posts on it will not be published while it is removed.`);
    // The head re-rendered after an action carries the same dialog.
    const res = await app.request(`/channels/${chId}/pause`, { method: "POST", headers: htmx() });
    expect(await res.text()).toContain("2 scheduled posts on it");
    await db.delete(workspaces).where(eq(workspaces.id, other!.id));

    await db.update(channels).set({ platform: "youtube" }).where(eq(channels.id, chId));
    expect(await dialog(chId)).toContain("Its conversations and statistics are deleted within 7 days.");
    await db.update(channels).set({ platform: "facebook" }).where(eq(channels.id, chId));
    expect(await dialog(chId)).not.toContain("statistics");
    expect(await dialog(chId)).toContain("Its conversations stay in the inbox");
    await db.update(channels).set({ platform: "linkedin" }).where(eq(channels.id, chId));
    expect(await dialog(chId)).not.toContain("conversations");
  });
});

describe("TikTok Queue confirmation", () => {
  async function held() {
    const d = await seedDelivery("held", "Review current TikTok settings");
    await db.update(channels).set({ platform: "tiktok" }).where(eq(channels.id, d.chId));
    await db.update(deliveries).set({ format: "video", tiktok_confirmation: "required", payload: { format: "video", media: [], caption: "Caption <review>", options: { publishMode: "direct", privacyLevel: "SELF_ONLY" } } }).where(eq(deliveries.id, d.id));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { creator_nickname: "Current Creator", creator_avatar_url: "", privacy_level_options: ["SELF_ONLY"], comment_disabled: true, duet_disabled: false, stitch_disabled: true, max_video_post_duration_sec: 60 }, error: { code: "ok" } })));
    return d;
  }
  it("offers current creator choices with fresh consent and a playable preview", async () => {
    const { id } = await held();
    const detail = await (await app.request(`/queue/${id}`, { headers: { cookie } })).text();
    expect(detail).toContain(`/queue/${id}/confirm`);
    const response = await app.request(`/queue/${id}/confirm`, { headers: { cookie } });
    const out = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toContain("media-src 'self' https:");
    expect(out).toContain("Select who can view");
    expect(out).toContain("Music Usage Confirmation");
    expect(out).toContain("Publish now");
    expect(out).not.toContain('class="nav-item nav-locked"');
    const data = JSON.parse(out.match(/id="ps-tiktok-confirm-data">([\s\S]*?)<\/script>/)![1]!);
    expect(data.caption).toBe("Caption <review>");
    expect(data.creator.creator_info.creator_nickname).toBe("Current Creator");
    expect(out).not.toContain("Caption <review>");
  });
  it("requires a session and scopes confirmation to the workspace", async () => {
    const { id } = await held();
    expect((await app.request(`/queue/${id}/confirm`, { method: "POST" })).status).toBe(302);
    expect((await app.request("/queue/00000000-0000-0000-0000-000000000000/confirm", { headers: { cookie } })).status).toBe(404);
    expect((await app.request("/queue/------------------------------------/confirm", { headers: { cookie } })).status).toBe(404);
    const missingConsent = await app.request(`/queue/${id}/confirm`, { method: "POST", headers: htmx(), body: new URLSearchParams({ payload: JSON.stringify({ caption: "hi", tiktokPublishMode: "inbox", disclosure: false, consent: false }) }) });
    expect(missingConsent.status).toBe(422);
    expect((await db.query.deliveries.findFirst({ where: eq(deliveries.id, id) }))!.status).toBe("held");
  });
  it("shows processing through Queue and post delivery API", async () => {
    const { id } = await held();
    await db.update(deliveries).set({ status: "processing", tiktok_confirmation: "confirmed" }).where(eq(deliveries.id, id));
    const out = await (await app.request(`/queue/${id}`, { headers: { cookie } })).text();
    expect(out).toContain("processing");
    expect(out).not.toContain("Review TikTok settings");
    const posts = await import("@/db/schema");
    const [post] = await db.insert(posts.posts).values({ workspace_id: workspaceId, platform: "tiktok", status: "publishing", delivery_id: id }).returning();
    const result = await app.request(`/api/v1/posts/${post!.id}`, { headers: { cookie } });
    const body = await result.json();
    expect(body.data.delivery.status).toBe("processing");
    await db.delete(posts.posts).where(eq(posts.posts.id, post!.id));
  });
});
