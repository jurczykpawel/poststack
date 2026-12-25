import { describeIdempotencyKeyReuse } from "@/lib/api/__fixtures__/idempotency-key-cases";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHash } from "crypto";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";

const TEST_DB = process.env.TEST_DATABASE_URL;
const KEY = "sk_live_content_key_abcd0000000001";
const OTHER_KEY = "sk_live_content_other_abcd000000002";
const READ_KEY = "sk_live_content_read_abcd0000000003";
const WRITE_KEY = "sk_live_content_write_abcd000000004";
const UNRELATED_KEY = "sk_live_content_unrelated_abcd000005";
const CONTENT_AND_POSTS_READ_KEY = "sk_live_content_posts_read_abcd000006";

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let app: Hono;

const WS = "c0ffee07-0000-4000-8000-000000000c01";
const OTHER_WS = "c0ffee07-0000-4000-8000-000000000c02";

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
  await licenseInstance("pro");
  for (const ws of [WS, OTHER_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, ws));
  await db.insert(s.workspaces).values([
    { id: WS, name: "W", slug: `w-${WS}` },
    { id: OTHER_WS, name: "O", slug: `o-${OTHER_WS}` },
  ]);
  const hash = (k: string) => createHash("sha256").update(k).digest("hex");
  await db.insert(s.apiKeys).values([
    { workspace_id: WS, name: "k", key_hash: hash(KEY), key_prefix: "sk_live_ct" },
    { workspace_id: WS, name: "reader", key_hash: hash(READ_KEY), key_prefix: "sk_live_cr", scopes: ["content:read"] },
    { workspace_id: WS, name: "writer", key_hash: hash(WRITE_KEY), key_prefix: "sk_live_cw", scopes: ["content:write"] },
    { workspace_id: WS, name: "unrelated", key_hash: hash(UNRELATED_KEY), key_prefix: "sk_live_cu", scopes: ["stats:read"] },
    {
      workspace_id: WS,
      name: "content-and-posts-reader",
      key_hash: hash(CONTENT_AND_POSTS_READ_KEY),
      key_prefix: "sk_live_cp",
      scopes: ["content:read", "posts:read"],
    },
    { workspace_id: OTHER_WS, name: "o", key_hash: hash(OTHER_KEY), key_prefix: "sk_live_co" },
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

async function createOne(title = "My idea", key = KEY) {
  const res = await call("POST", "/content", { title, script: "hello" }, key);
  return { res, json: await res.json() };
}

describe.skipIf(!TEST_DB)("content brand must exist", () => {
  it("rejects an unknown brand on create and update, and accepts an existing one", async () => {
    const unknown = await call("POST", "/content", { title: "No brand", profile: "does-not-exist" });
    expect(unknown.status).toBe(422);
    expect((await unknown.json()).error.details).toEqual([{ path: "profile", message: expect.stringContaining("does-not-exist") }]);
    await db.insert(s.brands).values({ workspace_id: WS, key: "cafe", name: "Cafe" });
    await db.insert(s.brands).values({ workspace_id: OTHER_WS, key: "theirs", name: "Theirs" });
    const ok = await call("POST", "/content", { title: "With brand", profile: "cafe" });
    expect(ok.status).toBe(201);
    const id = (await ok.json()).data.id;
    expect((await call("PATCH", `/content/${id}`, { profile: "theirs" })).status).toBe(422);
    expect((await call("PATCH", `/content/${id}`, { profile: "" })).status).toBe(200);
  });
});

describe.skipIf(!TEST_DB)("/api/v1/content", () => {
  it("trims titles and rejects blank titles on create and update", async () => {
    expect((await call("POST", "/content", { title: "   " })).status).toBe(422);
    const created = await (await call("POST", "/content", { title: "  Title  " })).json();
    expect(created.data.title).toBe("Title");
    expect((await call("PATCH", `/content/${created.data.id}`, { title: "  " })).status).toBe(422);
    expect((await (await call("GET", `/content/${created.data.id}`)).json()).data.title).toBe("Title");
  });

  it("keeps an empty-scope key working for content creation", async () => {
    const { res, json } = await createOne();
    expect(res.status).toBe(201);
    expect(json.data).toMatchObject({ title: "My idea", script: "hello" });
    expect(json.data.id).toBeTruthy();
  });

  it("rejects content with no title (422)", async () => {
    expect((await call("POST", "/content", { script: "no title" })).status).toBe(422);
  });

  it("lists content scoped to the workspace", async () => {
    const { json } = await createOne();
    await createOne("other ws", OTHER_KEY);
    const list = await (await call("GET", "/content")).json();
    expect(Array.isArray(list.data.items)).toBe(true);
    const ids = list.data.items.map((c: { id: string }) => c.id);
    expect(ids).toContain(json.data.id);
    expect(ids).toHaveLength(1); // OTHER_WS content excluded
  });

  it("GET item returns it; PATCH updates; 404 on unknown", async () => {
    const { json } = await createOne();
    const got = await call("GET", `/content/${json.data.id}`);
    expect(got.status).toBe(200);
    const patched = await call("PATCH", `/content/${json.data.id}`, { title: "Renamed" });
    expect(patched.status).toBe(200);
    expect((await patched.json()).data.title).toBe("Renamed");
    expect((await call("GET", "/content/00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("DELETE removes it (then GET is 404)", async () => {
    const { json } = await createOne();
    expect((await call("DELETE", `/content/${json.data.id}`)).status).toBe(204);
    expect((await call("GET", `/content/${json.data.id}`)).status).toBe(404);
  });

  it("applies content:read to list and detail reads", async () => {
    const { json } = await createOne();

    expect((await call("GET", "/content", undefined, READ_KEY)).status).toBe(200);
    expect((await call("GET", `/content/${json.data.id}`, undefined, READ_KEY)).status).toBe(200);

    for (const key of [WRITE_KEY, UNRELATED_KEY]) {
      expect((await call("GET", "/content", undefined, key)).status).toBe(403);
      expect((await call("GET", `/content/${json.data.id}`, undefined, key)).status).toBe(403);
    }
  });

  it("only embeds related posts when the key also has posts:read", async () => {
    const { json: createdContent } = await createOne();
    const createdPost = await call("POST", "/posts", {
      contentId: createdContent.data.id,
      platform: "linkedin",
      description: "related post",
    });
    expect(createdPost.status).toBe(201);

    const contentOnly = await (await call(
      "GET",
      `/content/${createdContent.data.id}`,
      undefined,
      READ_KEY,
    )).json();
    expect(contentOnly.data).not.toHaveProperty("posts");

    const withPosts = await (await call(
      "GET",
      `/content/${createdContent.data.id}`,
      undefined,
      CONTENT_AND_POSTS_READ_KEY,
    )).json();
    expect(withPosts.data.posts).toHaveLength(1);
    expect(withPosts.data.posts[0]).toMatchObject({
      contentId: createdContent.data.id,
      description: "related post",
    });
  });

  it("applies content:write to create, update, and delete", async () => {
    const { json } = await createOne();

    for (const key of [READ_KEY, UNRELATED_KEY]) {
      const statuses = [
        (await call("POST", "/content", { title: "Scoped content" }, key)).status,
        (await call("PATCH", `/content/${json.data.id}`, { title: "Scoped content" }, key)).status,
        (await call("DELETE", `/content/${json.data.id}`, undefined, key)).status,
      ];
      expect(statuses).toEqual([403, 403, 403]);
    }

    const created = await createOne("Writer-created", WRITE_KEY);
    expect(created.res.status).toBe(201);
    expect((await call("PATCH", `/content/${created.json.data.id}`, { title: "Writer-updated" }, WRITE_KEY)).status).toBe(200);
    expect((await call("DELETE", `/content/${created.json.data.id}`, undefined, WRITE_KEY)).status).toBe(204);
  });

  it("is tenant-isolated: another workspace cannot read, patch, or delete (404)", async () => {
    const { json } = await createOne();
    expect((await call("GET", `/content/${json.data.id}`, undefined, OTHER_KEY)).status).toBe(404);
    expect((await call("PATCH", `/content/${json.data.id}`, { title: "x" }, OTHER_KEY)).status).toBe(404);
    expect((await call("DELETE", `/content/${json.data.id}`, undefined, OTHER_KEY)).status).toBe(404);
    expect(await db.query.content.findFirst({ where: eq(s.content.id, json.data.id) })).toBeTruthy();
  });

  it("401 without auth", async () => {
    expect((await call("GET", "/content", undefined, null)).status).toBe(401);
  });
});

it.each(["not a url", "https://", "ftp://example.com/video.mp4"])("rejects invalid content media URL %j", async (url) => {
  expect((await call("POST", "/content", { title: "Media test", mediaUrls: [url] })).status).toBe(422);
  const { json } = await createOne();
  expect((await call("PATCH", `/content/${json.data.id}`, { mediaUrls: [url] })).status).toBe(422);
});

it("keeps the scheduled post and delivery when deleting its content", async () => {
  const { json } = await createOne();
  const contentId = json.data.id;
  const [channel] = await db.insert(s.channels).values({
    workspace_id: WS, platform: "facebook", platform_id: contentId, token_encrypted: "unused", webhook_secret: "unused",
  }).returning();
  const [delivery] = await db.insert(s.deliveries).values({
    workspace_id: WS, channel_id: channel.id, status: "scheduled", format: "image", payload: {},
    scheduled_at: new Date("2030-01-02T08:30:00Z"),
  }).returning();
  const [post] = await db.insert(s.posts).values({
    workspace_id: WS, content_id: contentId, platform: "facebook", delivery_id: delivery.id, status: "scheduled",
  }).returning();

  expect((await call("DELETE", `/content/${contentId}`)).status).toBe(204);
  const saved = await (await call("GET", `/posts/${post.id}`)).json();
  expect(saved.data).toMatchObject({ contentId: null, deliveryId: delivery.id, delivery: { status: "scheduled" } });
});

describe.skipIf(!TEST_DB)("content type must be supported [#145]", () => {
  it("answers 422 for an unknown type, and still edits a row that already holds one", async () => {
    const bad = await call("POST", "/content", { title: "x", contentType: "foo" });
    expect(bad.status).toBe(422);
    expect((await bad.json()).error.details).toEqual([{ path: "contentType", message: expect.stringContaining("carousel") }]);

    const [old] = await db.insert(s.content).values({ workspace_id: WS, title: "Old", content_type: "legacy-kind" }).returning();
    expect((await call("GET", `/content/${old.id}`)).status).toBe(200);
    const renamed = await call("PATCH", `/content/${old.id}`, { title: "Renamed" });
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).data.contentType).toBe("legacy-kind");
    expect((await call("PATCH", `/content/${old.id}`, { contentType: "foo" })).status).toBe(422);
  });
});

describe.skipIf(!TEST_DB)("unknown content fields", () => {
  it("refuses them on create and update, names them and stores nothing", async () => {
    const created = await call("POST", "/content", { title: "x", titel: "y" });
    expect(created.status).toBe(422);
    expect((await created.json()).error.details).toEqual([{ path: "titel", message: expect.stringContaining('"titel"') }]);
    expect(await db.select().from(s.content).where(eq(s.content.workspace_id, WS))).toHaveLength(0);

    const { json } = await createOne();
    const patched = await call("PATCH", `/content/${json.data.id}`, { title: "Renamed", titel: "y" });
    expect(patched.status).toBe(422);
    expect((await patched.json()).error.details.map((d: { path: string }) => d.path)).toEqual(["titel"]);
    expect((await (await call("GET", `/content/${json.data.id}`)).json()).data.title).toBe("My idea");
  });
});

describeIdempotencyKeyReuse(() => ({
  path: "/content",
  table: "content",
  workspaces: [WS, OTHER_WS],
  keys: [KEY, OTHER_KEY],
  repeatStatus: 201,
  body: { title: "first", script: "hello" },
  other: { title: "second" },
  patch: { title: "edited" },
  field: "title",
  insertWithoutHash: (workspace_id, idempotency_key) => db.insert(s.content).values({ workspace_id, idempotency_key, title: "old" }),
  request: (method, path, body, apiKey, headers) => app.request(`/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }),
}));

it.skipIf(!TEST_DB)("returns linked posts without their request fingerprint", async () => {
  const { json } = await createOne();
  const post = await app.request("/api/v1/posts", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, "idempotency-key": "linked" },
    body: JSON.stringify({ platform: "facebook", contentId: json.data.id }),
  });
  expect(post.status).toBe(201);
  const text = await (await call("GET", `/content/${json.data.id}`)).text();
  expect(JSON.parse(text).data.posts).toHaveLength(1);
  expect(text).not.toMatch(/idempotency_?hash/i);
});

describe.skipIf(!TEST_DB)("request bodies across /api/v1", () => {
  const ID = "c0ffee07-0000-4000-8000-000000000c99";
  const BROKEN = '{"title": "cut';
  const MESSAGE = "Request body is not valid JSON.";
  const send = (method: string, path: string, body: string, key: string | null = KEY) =>
    app.request(`/api/v1${path}`, {
      method,
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body,
    });

  it.each([
    ["POST", "/content"], ["POST", "/posts"], ["POST", `/posts/${ID}/publish`], ["POST", "/brands"], ["POST", "/tags"],
    ["POST", "/rules"], ["POST", "/contacts"], ["POST", "/webhooks"], ["POST", `/deliveries/${ID}/reschedule`],
  ])("%s %s says that the body is not valid JSON", async (method, path) => {
    const res = await send(method, path, BROKEN);
    expect(res.status).toBe(422);
    expect((await res.json()).error).toEqual({ code: "validation_error", message: MESSAGE, details: [{ path: "", message: MESSAGE }] });
  });

  it("keeps the answers for an empty body", async () => {
    const publish = await send("POST", `/posts/${ID}/publish`, "");
    expect(publish.status).toBe(422);
    expect((await publish.json()).error.details.map((d: { path: string }) => d.path)).toEqual(["channelId"]);
    for (const path of ["/contacts", `/deliveries/${ID}/reschedule`]) {
      const res = await send("POST", path, "");
      expect(res.status).toBe(422);
      expect((await res.json()).error.message).toBe("Invalid request data");
    }
  });

  it("tells a signed-in user the same on a size-limited route, and still refuses an empty body", async () => {
    const USER = "c0ffee07-0000-4000-8000-000000000c98";
    await db.insert(s.users).values({ id: USER, email: "body-session@example.test" }).onConflictDoNothing();
    await db.insert(s.workspaceMembers).values({ workspace_id: WS, user_id: USER });
    const cookie = `session=${await (await import("@/lib/auth")).signSession(USER, WS)}`;
    const create = (body: string) =>
      app.request("/api/v1/api-keys", { method: "POST", headers: { cookie, origin: process.env.APP_URL!, "content-type": "application/json" }, body });
    const broken = await create(BROKEN);
    expect(broken.status).toBe(422);
    expect((await broken.json()).error.message).toBe(MESSAGE);
    expect((await create("")).status).toBe(400);
    await db.delete(s.users).where(eq(s.users.id, USER));
  });

  it("checks the key and the plan before reading the body", async () => {
    for (const path of ["/content", "/contacts", "/api-keys"]) expect((await send("POST", path, BROKEN, null)).status).toBe(401);
    await db.delete(s.instanceLicense);
    (await import("@/lib/license/gate")).invalidateLicenseCache();
    expect((await send("POST", "/contacts", BROKEN)).status).toBe(402);
  });
});
