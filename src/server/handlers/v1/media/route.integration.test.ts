import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";

// Media/provider fetches now connect over the net core's node:http(s) pinned connector (NOT global
// fetch). Keep the REAL SSRF policy (assertSafeUrl: DNS resolve + classify + pin) and route only the
// transport to the global fetch stub these tests install — mock transport, keep policy.
vi.mock("@/lib/net/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/net/safe-fetch")>();
  return {
    ...actual,
    safeFetch: async (url: string, init: RequestInit, opts: Parameters<typeof actual.safeFetch>[2]) => {
      await actual.assertSafeUrl(url, opts); // real policy: refuse non-public BEFORE any transport
      return fetch(url, { ...init, redirect: "error" }); // transport via the test's global fetch stub
    },
  };
});

import { createHash } from "crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { runOnce } from "graphile-worker";
import { settledJobs } from "../../../../../tests/helpers/drain-queue";
import { and, eq, sql } from "drizzle-orm";
import type { Hono } from "hono";

// POST /api/v1/media reference fast-path: when sha256+mime+kind are supplied, an object already in the
// shared CAS bucket is LINKED with no outbound fetch (registerKnownMedia); on not_present it falls back
// to a remote ingestion job. The route's getStorage() returns the process-global InMemoryStorage
// singleton in tests, so seeding it via getStorage().putBytes makes the route's HEAD hit.
const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");
let app: Hono;
let casKey: typeof import("@/lib/media/cas").casKey;
let getStorage: typeof import("@/lib/storage").getStorage;
let resetStorage: typeof import("@/lib/storage").__resetStorage;
let WS = "";
const RAW_KEY = "sk_live_media_fastpath_key_0123456789abcd";
const WRITE_KEY = "sk_live_media_write_key_0123456789abcde";
const UNRELATED_KEY = "sk_live_media_unrelated_0123456789abcdef";
const SHA = "c".repeat(64);
// Minimal ftyp/mp42 header so the fallback probe accepts the body as a video.
const mp4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "test-encryption-key-at-least-32-characters-long";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  schema = await import("@/db/schema");
  const { seedWorkspace } = await import("../../../../../tests/helpers/workspace");
  const { buildApp } = await import("../../../app");
  ({ casKey } = await import("@/lib/media/cas"));
  const storage = await import("@/lib/storage");
  getStorage = storage.getStorage;
  resetStorage = storage.__resetStorage;
  app = buildApp();
  WS = await seedWorkspace(db, schema, { slug: `media-route-${Date.now()}` });
  await db.insert(schema.apiKeys).values([
    {
      workspace_id: WS,
      name: "media",
      key_hash: createHash("sha256").update(RAW_KEY).digest("hex"),
      key_prefix: RAW_KEY.slice(0, 16),
    },
    {
      workspace_id: WS,
      name: "media-writer",
      key_hash: createHash("sha256").update(WRITE_KEY).digest("hex"),
      key_prefix: WRITE_KEY.slice(0, 16),
      scopes: ["media:write"],
    },
    {
      workspace_id: WS,
      name: "media-unrelated",
      key_hash: createHash("sha256").update(UNRELATED_KEY).digest("hex"),
      key_prefix: UNRELATED_KEY.slice(0, 16),
      scopes: ["stats:read"],
    },
  ]);
});

afterAll(async () => {
  if (!TEST_DB) return;
  await (await import("@/lib/queue/client")).closeQueue();
  await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS));
  await db.$client.end();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await licenseInstance("pro");
  await db.delete(schema.media).where(eq(schema.media.workspace_id, WS));
  resetStorage();
});
afterEach(() => vi.unstubAllGlobals());

const auth = { authorization: `Bearer ${RAW_KEY}`, "content-type": "application/json" };
const post = (body: unknown, key = RAW_KEY) =>
  app.request("/api/v1/media", {
    method: "POST",
    headers: { ...auth, authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });

// An object a trusted integration (ReelStack) wrote into the bucket, registered into this workspace.
async function storeVideo() {
  const key = casKey(SHA, "video/mp4");
  await getStorage().putBytes(key, mp4, "video/mp4");
  const { registerKnownMedia } = await import("@/lib/media/service");
  const row = await registerKnownMedia({ checksum: SHA, mime: "video/mp4", kind: "video", size: mp4.length }, { storage: getStorage(), trustedSource: true }, WS);
  return { id: row.id, storageKey: row.storage_key!, url: row.url };
}
const remove = (id: string, key = WRITE_KEY) => app.request(`/api/v1/media/${id}`, {
  method: "DELETE", headers: { authorization: `Bearer ${key}` },
});

describe("POST /api/v1/media — sha256 reference fast-path", () => {
  it("requires media:write before validating the request", async () => {
    if (!TEST_DB) return;
    expect((await post({}, UNRELATED_KEY)).status).toBe(403);
    expect((await post({}, WRITE_KEY)).status).toBe(422);
  });

  it("links an object already in this workspace's library by reference WITHOUT fetching the source URL", async () => {
    if (!TEST_DB) return;
    await storeVideo();
    const fetchSpy = vi.fn(async () => new Response(mp4, { status: 200, headers: { "content-type": "video/mp4" } }));
    vi.stubGlobal("fetch", fetchSpy);

    const res = await post({ url: "https://example.com/ignored.mp4", sha256: SHA, mime: "video/mp4", kind: "video", durationSec: 5 });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.checksum).toBe(SHA);
    expect(body.data.storageKey).toBe(casKey(SHA, "video/mp4"));
    expect(fetchSpy).not.toHaveBeenCalled(); // proof of the no-fetch fast-path
  });

  it("never links another workspace's file by hash: same answer as an unknown hash, owner's delete removes it", async () => {
    if (!TEST_DB) return;
    const { seedWorkspace } = await import("../../../../../tests/helpers/workspace");
    const other = await seedWorkspace(db, schema, { slug: `media-hash-other-${Date.now()}` });
    const OTHER_KEY = `sk_live_media_other_${Date.now()}_0123456789ab`;
    await db.insert(schema.apiKeys).values({
      workspace_id: other, name: "other", key_hash: createHash("sha256").update(OTHER_KEY).digest("hex"),
      key_prefix: OTHER_KEY.slice(0, 16), scopes: ["media:write"],
    });
    try {
      // Workspace A uploads a file; B knows only its hash (it is in the public URL).
      const uploaded = await app.request("/api/v1/media", {
        method: "POST", headers: { authorization: `Bearer ${WRITE_KEY}`, "content-type": "application/octet-stream" }, body: mp4,
      });
      expect(uploaded.status).toBe(201);
      const owner = (await uploaded.json()).data as { id: string; checksum: string; storageKey: string };
      expect((await getStorage().head(owner.storageKey)).exists).toBe(true);

      const fetchSpy = vi.fn(async () => new Response(null, { status: 404 }));
      vi.stubGlobal("fetch", fetchSpy);
      const attempt = async (sha256: string) => {
        const response = await post({ url: "https://example.com/not-mine.mp4", sha256, mime: "video/mp4", kind: "video" }, OTHER_KEY);
        const body = await response.json();
        await drain();
        const final = (await (await get(body.data.id, OTHER_KEY)).json()).data;
        return { status: response.status, initial: body.data.status, final: final.status, error: final.error };
      };
      const known = await attempt(owner.checksum);
      const unknown = await attempt("e".repeat(64));
      expect(known).toEqual(unknown);
      expect(known).toMatchObject({ status: 202, initial: "ingesting", final: "failed" });
      expect(fetchSpy).toHaveBeenCalledTimes(2); // B must send (here: let us fetch) the bytes itself
      const otherRows = await db.query.media.findMany({ where: and(eq(schema.media.workspace_id, other), eq(schema.media.status, "ready")) });
      expect(otherRows).toEqual([]);

      expect((await remove(owner.id)).status).toBe(200);
      expect(await getStorage().head(owner.storageKey)).toEqual({ exists: false });
    } finally {
      await db.delete(schema.workspaces).where(eq(schema.workspaces.id, other));
    }
  });

  it("falls back to fetch+store when the referenced object is NOT in the bucket", async () => {
    if (!TEST_DB) return;
    getStorage(); // empty bucket — HEAD will miss
    const fetchSpy = vi.fn(async () => new Response(mp4, { status: 200, headers: { "content-type": "video/mp4" } }));
    vi.stubGlobal("fetch", fetchSpy);

    const res = await post({ url: "https://example.com/real.mp4", sha256: "d".repeat(64), mime: "video/mp4", kind: "video" });
    expect(res.status).toBe(202);
    await drain();
    expect(fetchSpy).toHaveBeenCalled();
  });

  it("rejects sha256 without kind+mime (422) and attempts no fetch", async () => {
    if (!TEST_DB) return;
    const fetchSpy = vi.fn(async () => new Response(mp4, { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    const res = await post({ url: "https://example.com/x.mp4", sha256: SHA }); // no kind/mime
    expect(res.status).toBe(422);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("url-only request returns a polling handle", async () => {
    if (!TEST_DB) return;
    getStorage();
    const fetchSpy = vi.fn(async () => new Response(mp4, { status: 200, headers: { "content-type": "video/mp4" } }));
    vi.stubGlobal("fetch", fetchSpy);
    const res = await post({ url: "https://example.com/plain.mp4" });
    expect(res.status).toBe(202);
    await drain();
    expect(fetchSpy).toHaveBeenCalled();
  });
});

async function drain() {
  const { createTaskList } = await import("@/lib/queue/tasks");
  await runOnce({ connectionString: TEST_DB!, taskList: { "media-ingest": createTaskList()["media-ingest"] } });
  await settledJobs(db.$client);
}
const get = (id: string, key = WRITE_KEY) => app.request(`/api/v1/media/${id}`, { headers: { authorization: `Bearer ${key}` } });

describe("remote media polling contract", () => {
  it("accepts a slow HTTP source immediately, shares the in-flight handle, and exposes playable metadata", async () => {
    const bytes = readFileSync("e2e/fixtures/tiktok-preview.mp4");
    let downloads = 0;
    const source = createServer((_req, res) => {
      downloads++;
      setTimeout(() => { res.writeHead(200, { "content-type": "video/mp4" }); res.end(bytes); }, 20_000);
    });
    await new Promise<void>(resolve => source.listen(0, "127.0.0.1", resolve));
    const port = (source.address() as { port: number }).port;
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => nativeFetch(`http://127.0.0.1:${port}/video`, init));
    try {
      const start = Date.now();
      const responses = await Promise.all([post({ url: "https://example.com/slow.mp4" }), post({ url: "https://example.com/slow.mp4" })]);
      expect(responses.map(r => r.status)).toEqual([202, 202]);
      expect(Date.now() - start).toBeLessThan(2000);
      const [first, second] = await Promise.all(responses.map(r => r.json()));
      expect(first.data.status).toBe("ingesting");
      expect(second.data.id).toBe(first.data.id);
      expect(downloads).toBe(0);
      expect((await (await get(first.data.id)).json()).data.status).toBe("ingesting");
      expect((await get(first.data.id, UNRELATED_KEY)).status).toBe(403);
      await drain();
      const ready = await (await get(first.data.id)).json();
      expect(ready.data).toMatchObject({ id: first.data.id, status: "ready", size: bytes.length, durationSec: 1, kind: "video", mime: "video/mp4", error: null });
      expect(ready.data.url).toMatch(/^https?:/);
      expect(ready.data.checksum).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(downloads).toBe(1);
    } finally { await new Promise<void>(resolve => source.close(() => resolve())); }
  });

  it("keeps an accepted job after the requester disconnects and supports bounded wait", async () => {
    vi.stubGlobal("fetch", async () => new Response(mp4, { headers: { "content-type": "video/mp4" } }));
    const controller = new AbortController();
    const response = await app.request("/api/v1/media", { method: "POST", headers: auth, body: JSON.stringify({ url: "https://example.com/detached.mp4" }), signal: controller.signal });
    expect(response.status).toBe(202);
    const { data } = await response.json();
    controller.abort();
    await drain();
    expect((await (await get(data.id)).json()).data.status).toBe("ready");
    const waiting = app.request("/api/v1/media?wait=true", { method: "POST", headers: auth, body: JSON.stringify({ url: "https://example.com/wait.mp4" }) });
    await expect.poll(async () => (await db.query.media.findMany()).some(m => m.source_url === "https://example.com/wait.mp4")).toBe(true);
    await drain();
    const ready = await waiting;
    expect(ready.status).toBe(201);
    expect((await ready.json()).data.status).toBe("ready");
  });

  it("does not return or deduplicate another workspace's handle", async () => {
    const { seedWorkspace } = await import("../../../../../tests/helpers/workspace");
    const other = await seedWorkspace(db, schema, { slug: `media-other-${Date.now()}` });
    const { enqueueIngest } = await import("@/lib/media/async-ingest");
    try {
      const outside = await enqueueIngest("https://example.com/same.mp4", other);
      expect((await get(outside.id)).status).toBe(404);
      const inside = await (await post({ url: "https://example.com/same.mp4" })).json();
      expect(inside.data.id).not.toBe(outside.id);
    } finally {
      await db.delete(schema.workspaces).where(eq(schema.workspaces.id, other));
    }
  });

  it("persists a source failure and rejects unknown handles", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    const response = await post({ url: "https://example.com/unavailable.mp4" });
    expect(response.status).toBe(202);
    const { data } = await response.json();
    await drain();
    const failed = await (await get(data.id)).json();
    expect(failed.data.status).toBe("failed");
    expect(failed.data.error).toContain("503");
    expect((await get("00000000-0000-0000-0000-000000000000")).status).toBe(404);
    expect((await get("bad-id")).status).toBe(422);
  });

  it.each(["download", "upload", "probe"])("exposes the %s stage when an accepted job fails", async stage => {
    const storage = getStorage();
    const bytes = stage === "probe" ? new Uint8Array([1, 2, 3]) : mp4;
    vi.stubGlobal("fetch", async () => new Response(stage === "download"
      ? new ReadableStream({ pull(controller) { controller.error(new Error("aborted")); } }) : bytes,
    { headers: { "content-type": "video/mp4" } }));
    const upload = stage === "upload" ? vi.spyOn(storage, "putStream").mockRejectedValue(new Error("S3 multipart part failed")) : undefined;
    try {
      const { data } = await (await post({ url: `https://example.com/${stage}.mp4` })).json();
      await drain();
      const failed = (await (await get(data.id)).json()).data;
      expect(failed.status).toBe("failed");
      expect(failed.error).toMatch(new RegExp(`^${stage}: `));
      expect(failed.error).toContain(stage === "download" ? "aborted" : stage === "upload" ? "S3 multipart part failed" : "Unrecognized media format");
    } finally { upload?.mockRestore(); }
  });
});

it("rejects a PNG signature without image data", async () => {
  const signature = Buffer.from("89504e470d0a1a0a", "hex");
  const response = await app.request("/api/v1/media", {
    method: "POST", headers: { authorization: `Bearer ${WRITE_KEY}`, "content-type": "image/png" }, body: signature,
  });
  expect(response.status).toBe(400);
  expect((await response.json()).error.code).toBe("unsupported_media");
});

it("lists and uploads media with the publishing scope and standard response envelope", async () => {
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const upload = (key: string) => app.request("/api/v1/media", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/octet-stream" }, body: bytes });
  expect((await app.request("/api/v1/media", { headers: { authorization: `Bearer ${UNRELATED_KEY}` } })).status).toBe(403);
  expect((await upload(UNRELATED_KEY)).status).toBe(403);
  const created = await upload(WRITE_KEY);
  expect(created.status).toBe(201);
  const stored = await created.json();
  expect(stored).toMatchObject({ error: null, data: { kind: "image", status: "ready", workspaceId: WS } });
  const library = await app.request("/api/v1/media", { headers: { authorization: `Bearer ${WRITE_KEY}` } });
  expect(library.status).toBe(200);
  expect(await library.json()).toMatchObject({ error: null, data: [{ id: stored.data.id, url: stored.data.url, kind: "image" }] });
});

describe("DELETE /api/v1/media/:id", () => {
  const uploadByUrl = async (url: string) => {
    vi.stubGlobal("fetch", async () => new Response(mp4, { headers: { "content-type": "video/mp4" } }));
    const waiting = app.request("/api/v1/media?wait=true", { method: "POST", headers: auth, body: JSON.stringify({ url }) });
    await expect.poll(async () => (await db.query.media.findMany()).some(m => m.source_url === url)).toBe(true);
    await drain();
    const response = await waiting;
    expect(response.status).toBe(201);
    return (await response.json()).data as { id: string; storageKey: string; url: string };
  };
  const listed = async () => (await (await app.request("/api/v1/media", { headers: { authorization: `Bearer ${WRITE_KEY}` } })).json()).data as { id: string; url: string }[];

  it("deletes the listed file when the client deletes the id returned by a URL upload", async () => {
    const handle = await uploadByUrl("https://example.com/handle-delete.mp4");
    expect((await listed()).map(m => m.url)).toEqual([handle.url]);
    const response = await remove(handle.id);
    expect(response.status).toBe(200);
    expect(await listed()).toEqual([]);
    expect((await get(handle.id)).status).toBe(404);
    expect(await db.query.media.findMany({ where: eq(schema.media.workspace_id, WS) })).toEqual([]);
    expect((await getStorage().head(handle.storageKey)).exists).toBe(false);
  });

  it("keeps the file when a scheduled post uses it and the client deletes the upload id", async () => {
    const handle = await uploadByUrl("https://example.com/handle-in-use.mp4");
    const [canonical] = await listed();
    const [channel] = await db.insert(schema.channels).values({
      workspace_id: WS, platform: "facebook", platform_id: "media-handle", token_encrypted: "fixture", webhook_secret: "fixture",
    }).returning();
    try {
      await db.insert(schema.deliveries).values({
        workspace_id: WS, channel_id: channel.id, format: "reel", scheduled_at: new Date(),
        payload: { format: "reel", media: [{ mediaId: canonical.id }] },
      });
      const blocked = await remove(handle.id);
      expect(blocked.status).toBe(409);
      expect((await get(handle.id)).status).toBe(200);
      expect((await getStorage().head(handle.storageKey)).exists).toBe(true);
    } finally {
      await db.delete(schema.channels).where(eq(schema.channels.id, channel.id));
    }
  });

  it("deletes the object and releases the workspace's registered bytes", async () => {
    const stored = await storeVideo();
    const bytes = async () => (await db.query.media.findMany({ where: eq(schema.media.workspace_id, WS) }))
      .reduce((sum, row) => sum + (row.size ?? 0), 0);
    expect(await bytes()).toBe(mp4.length);
    const response = await remove(stored.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { deleted: true }, error: null });
    expect(await bytes()).toBe(0);
    expect(await getStorage().head(stored.storageKey)).toEqual({ exists: false });
    expect((await get(stored.id)).status).toBe(404);
    expect((await remove(stored.id)).status).toBe(404);
  });

  it("requires media:write and validates the ID", async () => {
    const stored = await storeVideo();
    expect((await remove(stored.id, UNRELATED_KEY)).status).toBe(403);
    expect((await remove("bad-id")).status).toBe(422);
    expect((await get(stored.id)).status).toBe(200);
  });

  it("hides another workspace's media and leaves a shared object in storage", async () => {
    const stored = await storeVideo();
    const { seedWorkspace } = await import("../../../../../tests/helpers/workspace");
    const { registerKnownMedia } = await import("@/lib/media/service");
    const other = await seedWorkspace(db, schema, { slug: `media-delete-other-${Date.now()}` });
    try {
      // The other workspace sent the same bytes itself (upload/fetch), so the object is shared.
      await getStorage().putBytes("temporary/shared.mp4", mp4, "video/mp4");
      const shared = await registerKnownMedia({ checksum: SHA, mime: "video/mp4", kind: "video" }, { storage: getStorage(), temporary: "temporary/shared.mp4" }, other);
      expect((await remove(shared.id)).status).toBe(404);
      expect((await remove(stored.id)).status).toBe(200);
      expect(await getStorage().head(stored.storageKey)).toMatchObject({ exists: true });
      expect((await db.query.media.findFirst({ where: eq(schema.media.id, shared.id) }))?.workspace_id).toBe(other);
    } finally {
      await db.delete(schema.workspaces).where(eq(schema.workspaces.id, other));
    }
  });

  it("keeps the object while another media record refers to its key", async () => {
    const stored = await storeVideo();
    const [shared] = await db.insert(schema.media).values({
      workspace_id: WS, checksum: "legacy-checksum", storage_key: stored.storageKey, url: stored.url, kind: "video",
    }).returning();
    expect((await remove(stored.id)).status).toBe(200);
    expect(await getStorage().head(stored.storageKey)).toMatchObject({ exists: true });
    expect((await remove(shared.id)).status).toBe(200);
    expect(await getStorage().head(stored.storageKey)).toEqual({ exists: false });
  });

  it("keeps an object referenced by a post preview", async () => {
    const stored = await storeVideo();
    const [channel] = await db.insert(schema.channels).values({
      workspace_id: WS, platform: "facebook", platform_id: "media-preview", token_encrypted: "fixture", webhook_secret: "fixture",
    }).returning();
    try {
      await db.insert(schema.postPreviews).values({
        workspace_id: WS, channel_id: channel.id, post_id: "preview", status: "ready", image_url: stored.url,
      });
      expect((await remove(stored.id)).status).toBe(200);
      expect(await getStorage().head(stored.storageKey)).toMatchObject({ exists: true });
    } finally {
      await db.delete(schema.channels).where(eq(schema.channels.id, channel.id));
    }
  });

  it("does not register a reference while the last copy is being deleted", async () => {
    const stored = await storeVideo();
    const storage = getStorage();
    const deleteObject = storage.delete.bind(storage);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const deletion = vi.spyOn(storage, "delete").mockImplementationOnce(async (key) => {
      started.resolve();
      await release.promise;
      await deleteObject(key);
    });
    const removing = remove(stored.id);
    try {
      await started.promise;
      const { registerKnownMedia } = await import("@/lib/media/service");
      const registering = registerKnownMedia({ checksum: SHA, mime: "video/mp4", kind: "video" }, { storage }, WS)
        .catch(error => error);
      await expect.poll(async () => (await db.execute(sql`
        select 1 from pg_stat_activity where wait_event = 'advisory' and query like 'select pg_advisory_xact_lock%'
      `)).rows.length).toBe(1);
      release.resolve();
      expect((await removing).status).toBe(200);
      expect(await registering).toMatchObject({ status: 422, code: "not_present" });
    } finally {
      release.resolve();
      await removing;
      deletion.mockRestore();
    }
  });

  it("copies outside a database transaction and restores the object if DELETE removes that copy", async () => {
    const stored = await storeVideo();
    const storage = getStorage();
    const temporary = "temporary/video.mp4";
    await storage.putBytes(temporary, mp4, "video/mp4");
    await storage.delete(stored.storageKey);

    const copyObject = storage.copy.bind(storage);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const copying = vi.spyOn(storage, "copy").mockImplementationOnce(async (...args) => {
      await copyObject(...args);
      started.resolve();
      await release.promise;
    });
    const { registerKnownMedia } = await import("@/lib/media/service");
    const registering = registerKnownMedia({ checksum: SHA, mime: "video/mp4", kind: "video" }, { storage, temporary }, WS);
    try {
      await Promise.race([started.promise, registering]);
      const activity = await db.execute(sql`
        select pid from pg_stat_activity where datname = current_database() and state = 'idle in transaction'
      `);
      expect(activity.rows).toHaveLength(0);
      const removing = remove(stored.id);
      try {
        await expect.poll(async () => (await storage.head(stored.storageKey)).exists).toBe(false);
      } finally {
        release.resolve();
        expect((await removing).status).toBe(200);
      }
      const registered = await registering;
      expect(registered.id).not.toBe(stored.id);
      expect((await get(registered.id)).status).toBe(200);
      expect(await storage.head(registered.storage_key)).toMatchObject({ exists: true });
      expect(copying).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await Promise.allSettled([registering]);
      copying.mockRestore();
    }
  });

  it.each(["failed", "held", "processing"] as const)("keeps media used only as a cover by a %s delivery", async (status) => {
    const stored = await storeVideo();
    const [channel] = await db.insert(schema.channels).values({
      workspace_id: WS, platform: "facebook", platform_id: "media-cover", token_encrypted: "fixture", webhook_secret: "fixture",
    }).returning();
    try {
      await db.insert(schema.deliveries).values({
        workspace_id: WS, channel_id: channel.id, format: "reel", scheduled_at: new Date(), status,
        payload: { format: "reel", media: [], options: { coverUrl: stored.url } },
      }).returning();
      const blocked = await remove(stored.id);
      expect(blocked.status).toBe(409);
      const { error } = await blocked.json();
      expect(error.message).toMatch(/a post · \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
      if (status === "failed") expect(error.message).toMatch(/cancel the post to delete the file/i);
      expect((await get(stored.id)).status).toBe(200);
      expect(await getStorage().head(stored.storageKey)).toMatchObject({ exists: true });
    } finally {
      await db.delete(schema.channels).where(eq(schema.channels.id, channel.id));
    }
  });

  it.each([
    { platform: "facebook", format: "feed_post", minutesAgo: 59, expected: 409 },
    { platform: "facebook", format: "reel", minutesAgo: 59, expected: 409 },
    { platform: "facebook", format: "reel", minutesAgo: 61, expected: 200 },
    { platform: "youtube", format: "video", minutesAgo: 1, expected: 200 },
  ] as const)("returns $expected for sent $platform $format media after $minutesAgo minutes", async ({ platform, format, minutesAgo, expected }) => {
    const stored = await storeVideo();
    const [channel] = await db.insert(schema.channels).values({
      workspace_id: WS, platform, platform_id: "media-sent", token_encrypted: "fixture", webhook_secret: "fixture",
    }).returning();
    try {
      await db.insert(schema.deliveries).values({
        workspace_id: WS, channel_id: channel.id, format, scheduled_at: new Date(), status: "sent",
        sent_at: new Date(Date.now() - minutesAgo * 60_000),
        payload: { format, media: [{ mediaId: stored.id }] },
      }).returning();
      const response = await remove(stored.id);
      expect(response.status).toBe(expected);
      if (expected === 409) {
        const { error } = await response.json();
        expect(error.message).toMatch(/a post · \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
        expect(error.message).toMatch(/one hour after publication/i);
      }
      expect((await getStorage().head(stored.storageKey)).exists).toBe(expected === 409);
    } finally {
      await db.delete(schema.channels).where(eq(schema.channels.id, channel.id));
    }
  });

  it("blocks a scheduled post that uses an ingest handle, then permits deletion after publication", async () => {
    const stored = await storeVideo();
    const [alias] = await db.insert(schema.media).values({
      workspace_id: WS, checksum: "alias", canonical_id: stored.id, storage_key: "", url: "", kind: "",
    }).returning();
    const [channel] = await db.insert(schema.channels).values({
      workspace_id: WS, platform: "facebook", platform_id: "media-delete", token_encrypted: "fixture", webhook_secret: "fixture",
    }).returning();
    try {
      const [delivery] = await db.insert(schema.deliveries).values({
        workspace_id: WS, channel_id: channel.id, format: "reel", scheduled_at: new Date(),
        payload: { format: "reel", media: [{ mediaId: alias.id }] },
      }).returning();
      const [editorial] = await db.insert(schema.posts).values({
        workspace_id: WS, platform: "facebook", delivery_id: delivery.id, status: "scheduled", title: "Weekly update",
      }).returning();
      const blocked = await remove(stored.id);
      expect(blocked.status).toBe(409);
      const { error } = await blocked.json();
      expect(error.message).toContain("Weekly update");
      expect(error.message).not.toContain(editorial.id);
      expect(await getStorage().head(stored.storageKey)).toMatchObject({ exists: true });

      await db.update(schema.deliveries).set({ status: "sent" }).where(eq(schema.deliveries.id, delivery.id));
      await db.update(schema.posts).set({ status: "published" }).where(eq(schema.posts.id, editorial.id));
      const { addJobTx } = await import("@/lib/queue/client");
      const storyKey = `auto-story:${delivery.id}`;
      await addJobTx(db, "publish-story", { channelId: channel.id, deliveryId: delivery.id }, { jobKey: storyKey });
      try {
        expect((await remove(stored.id)).status).toBe(409);
      } finally {
        await db.execute(sql`select graphile_worker.remove_job(${storyKey})`);
      }
      await db.insert(schema.outboundDeliveries).values({
        workspace_id: WS, channel_id: channel.id, delivery_key: storyKey, task_name: "publish-story", status: "held", payload: {},
      });
      expect((await remove(stored.id)).status).toBe(409);
      await db.update(schema.outboundDeliveries).set({ status: "sent" })
        .where(and(eq(schema.outboundDeliveries.workspace_id, WS), eq(schema.outboundDeliveries.delivery_key, storyKey)));
      expect((await remove(stored.id)).status).toBe(200);
      expect((await get(alias.id)).status).toBe(404);
    } finally {
      await db.delete(schema.posts).where(eq(schema.posts.workspace_id, WS));
      await db.delete(schema.channels).where(eq(schema.channels.id, channel.id));
    }
  });

  it("ignores tasks other than Story publication for already sent media", async () => {
    const stored = await storeVideo();
    const [channel] = await db.insert(schema.channels).values({
      workspace_id: WS, platform: "facebook", platform_id: "media-sent", token_encrypted: "fixture", webhook_secret: "fixture",
    }).returning();
    const [delivery] = await db.insert(schema.deliveries).values({
      workspace_id: WS, channel_id: channel.id, format: "reel", scheduled_at: new Date(), status: "sent",
      payload: { format: "reel", media: [{ mediaId: stored.id }] },
    }).returning();
    const storyKey = `auto-story:${delivery.id}`;
    try {
      await db.execute(sql`select graphile_worker.add_job('fixture-task', job_key => ${storyKey})`);
      expect((await remove(stored.id)).status).toBe(200);
    } finally {
      await db.execute(sql`select graphile_worker.remove_job(${storyKey})`);
      await db.delete(schema.channels).where(eq(schema.channels.id, channel.id));
    }
  });

  it("keeps a registered row if object deletion fails and allows retry", async () => {
    const stored = await storeVideo();
    const deletion = vi.spyOn(getStorage(), "delete").mockRejectedValueOnce(new Error("Storage unavailable"));
    try {
      expect((await remove(stored.id)).status).toBe(500);
      expect((await get(stored.id)).status).toBe(200);
      expect((await remove(stored.id)).status).toBe(200);
    } finally {
      deletion.mockRestore();
    }
  });
});

describe("PDF upload and file names", () => {
  const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.7\n${text}`);
  const upload = async (body: Uint8Array, query = "", type = "application/pdf") => {
    const res = await app.request(`/api/v1/media${query}`, { method: "POST", headers: { authorization: `Bearer ${RAW_KEY}`, "content-type": type }, body: new Uint8Array(body) });
    return { status: res.status, data: ((await res.json()) as { data: Record<string, unknown> | null }).data };
  };

  it("stores a PDF as a document with its cleaned name, and the first name stays", async () => {
    if (!TEST_DB) return;
    const first = await upload(pdf("a"), `?fileName=${encodeURIComponent("../Plan 2027.pdf")}`);
    expect(first).toMatchObject({ status: 201, data: { kind: "document", mime: "application/pdf", fileName: "Plan 2027.pdf" } });
    expect(first.data!.url).toMatch(/\.pdf$/);
    expect((await upload(pdf("a"), "?fileName=other.pdf")).data).toMatchObject({ id: first.data!.id, fileName: "Plan 2027.pdf" });
    const list = await app.request("/api/v1/media", { headers: { authorization: `Bearer ${RAW_KEY}` } });
    expect(((await list.json()) as { data: unknown[] }).data).toContainEqual({ id: first.data!.id, url: first.data!.url, kind: "document", fileName: "Plan 2027.pdf" });
  });

  it("refuses a file that only claims to be a PDF", async () => {
    if (!TEST_DB) return;
    expect((await upload(new TextEncoder().encode("hello"))).status).toBe(400);
  });

  it.each([
    [undefined, "My guide.pdf"],
    ["Named by client.pdf", "Named by client.pdf"],
  ])("names a URL import (fileName %s)", async (fileName, expected) => {
    if (!TEST_DB) return;
    const res = await app.request("/api/v1/media", { method: "POST", headers: { authorization: `Bearer ${RAW_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ url: `https://cdn.example.com/${fileName ? "x" : "y"}/My%20guide.pdf?sig=1`, ...(fileName ? { fileName } : {}) }) });
    expect(res.status).toBe(202);
    const { data } = (await res.json()) as { data: { id: string } };
    expect(await db.query.media.findFirst({ where: eq(schema.media.id, data.id) })).toMatchObject({ file_name: expected });
  });
});
