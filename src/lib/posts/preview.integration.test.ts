import tiktokRecorded from "@/lib/providers/__fixtures__/recorded/tiktok-direct-self-only.json";
import tiktokInbox from "@/lib/providers/__fixtures__/recorded/tiktok-inbox.json";
import publishDocs from "../../../tests/fixtures/provider-docs/publish-responses.json";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let preview: typeof import("./preview");
let storage: import("@/lib/storage/memory").InMemoryStorage;

const WS = "e7e7e7e7-0000-4000-8000-0000000000a1";
const OTHER_WS = "e7e7e7e7-0000-4000-8000-0000000000b1";
const CH = "e7e7e7e7-0000-4000-8000-0000000000c1";
const IG = "e7e7e7e7-0000-4000-8000-0000000000c2";
const OTHER_CH = "e7e7e7e7-0000-4000-8000-0000000000c3";
const DELIVERY = "e7e7e7e7-0000-4000-8000-0000000000d1";
const MEDIA = "e7e7e7e7-0000-4000-8000-0000000000e1";

// Recorded Graph shapes (GET /{id}?fields=…), see facebook.test.ts / instagram.test.ts.
const FB_POST = {
  message: "Nowy odcinek już jest 🎬",
  full_picture: "https://scontent-waw2-1.xx.fbcdn.net/v/t39.30808-6/465_n.jpg?stp=dst-jpg_s720x720&oe=6730A1B2",
  permalink_url: "https://www.facebook.com/122100000000000001/posts/pfbid02abc",
  created_time: "2026-10-30T08:15:00+0000",
  id: "PG1_122111111111111111",
};
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const realFetch = globalThis.fetch;
let graphCalls = 0;

function graph(status: number, body: unknown) {
  graphCalls = 0;
  globalThis.fetch = vi.fn(async () => {
    graphCalls++;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
const fetchImage = vi.fn(async () => new Response(JPEG, { status: 200, headers: { "content-type": "image/jpeg" } }));

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  preview = await import("./preview");
  const { InMemoryStorage } = await import("@/lib/storage/memory");
  storage = new InMemoryStorage("https://cdn.poststack.test");
});

beforeEach(async () => {
  if (!TEST_DB) return;
  fetchImage.mockClear();
  const { encryptTokens } = await import("@/lib/crypto");
  const token = encryptTokens({ access_token: "pagetok" });
  for (const id of [WS, OTHER_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, id));
  await db.insert(s.workspaces).values([{ id: WS, name: "P", slug: `p-${WS}` }, { id: OTHER_WS, name: "O", slug: `o-${OTHER_WS}` }]);
  await db.insert(s.channels).values([
    { id: CH, workspace_id: WS, platform: "facebook", platform_id: "PG1", display_name: "Acme Page", token_encrypted: token, webhook_secret: "a", status: "active" },
    { id: IG, workspace_id: WS, platform: "instagram", platform_id: "IG1", display_name: "Studio IG", token_encrypted: "not-decryptable", webhook_secret: "b", status: "active" },
    { id: OTHER_CH, workspace_id: OTHER_WS, platform: "facebook", platform_id: "PG9", display_name: "Foreign", token_encrypted: token, webhook_secret: "c", status: "active" },
  ]);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  if (!TEST_DB) return;
  for (const id of [WS, OTHER_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, id));
});

describe("externalPostCard (a post made outside PostStack)", () => {
  it("fetches once, copies the picture into our storage and serves later views from the database", async () => {
    if (!TEST_DB) return;
    graph(200, FB_POST);
    const card = await preview.externalPostCard(WS, CH, FB_POST.id, { storage, fetchImage });
    expect(card).toMatchObject({ platform: "facebook", channelName: "Acme Page", text: FB_POST.message, url: FB_POST.permalink_url, at: new Date("2026-10-30T08:15:00Z") });
    expect(card!.imageUrl).toMatch(/^https:\/\/cdn\.poststack\.test\/.+\.jpg$/);
    expect(fetchImage).toHaveBeenCalledWith(FB_POST.full_picture);
    expect(graphCalls).toBe(1);

    const again = await preview.externalPostCard(WS, CH, FB_POST.id, { storage, fetchImage });
    expect(again).toEqual(card);
    expect(graphCalls).toBe(1);
  });

  it("keeps a preview image while the last media entry is deleted", async () => {
    const { casKey } = await import("@/lib/media/cas");
    const { deleteMedia } = await import("@/lib/media/service");
    const checksum = createHash("sha256").update(JPEG).digest("hex");
    const key = casKey(checksum, "image/jpeg");
    const url = storage.publicUrl(key);
    await storage.putBytes(key, JPEG, "image/jpeg");
    await db.insert(s.media).values({ id: MEDIA, workspace_id: WS, checksum, storage_key: key, url, kind: "image" });
    graph(200, FB_POST);
    const checked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const head = storage.head.bind(storage);
    const checking = vi.spyOn(storage, "head").mockImplementationOnce(async object => {
      const result = await head(object);
      checked.resolve();
      await release.promise;
      return result;
    });
    const card = preview.externalPostCard(WS, CH, FB_POST.id, { storage, fetchImage });
    await checked.promise;
    const deleting = deleteMedia(MEDIA, { storage }, WS);
    try {
      await Promise.race([
        deleting,
        expect.poll(async () => (await db.execute(sql`
          select 1 from pg_stat_activity where datname = current_database()
          and wait_event = 'advisory' and query like 'select pg_advisory_xact_lock%'
        `)).rows.length).toBeGreaterThan(0),
      ]);
      release.resolve();
      expect((await card)?.imageUrl).toBe(url);
      await deleting;
      expect(await head(key)).toMatchObject({ exists: true });
    } finally {
      release.resolve();
      await Promise.allSettled([card, deleting]);
      checking.mockRestore();
    }
  });

  it("uploads the picture without blocking a delete of the same object, and stores it again if it was removed", async () => {
    const { casKey } = await import("@/lib/media/cas");
    const { deleteMedia } = await import("@/lib/media/service");
    const checksum = createHash("sha256").update(JPEG).digest("hex");
    const key = casKey(checksum, "image/jpeg");
    const url = storage.publicUrl(key);
    await storage.delete(key);
    graph(200, FB_POST);
    const uploaded = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const put = storage.putBytes.bind(storage);
    const uploading = vi.spyOn(storage, "putBytes").mockImplementationOnce(async (...args) => {
      await put(...args);
      uploaded.resolve();
      await release.promise;
    });
    const card = preview.externalPostCard(WS, CH, FB_POST.id, { storage, fetchImage });
    try {
      await uploaded.promise;
      await db.insert(s.media).values({ id: MEDIA, workspace_id: WS, checksum, storage_key: key, url, kind: "image" });
      let deleted = false;
      const deleting = deleteMedia(MEDIA, { storage }, WS).then(() => { deleted = true; });
      await expect.poll(() => deleted, { timeout: 3000 }).toBe(true);
      await deleting;
      expect(await storage.head(key)).toMatchObject({ exists: false });
      release.resolve();
      expect((await card)?.imageUrl).toBe(url);
      expect(await storage.head(key)).toMatchObject({ exists: true });
      expect(uploading).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await Promise.allSettled([card]);
      uploading.mockRestore();
    }
  });

  it("keeps only the text when the uploaded picture stays absent", async () => {
    const { casKey } = await import("@/lib/media/cas");
    const key = casKey(createHash("sha256").update(JPEG).digest("hex"), "image/jpeg");
    await storage.delete(key);
    graph(200, FB_POST);
    const uploading = vi.spyOn(storage, "putBytes").mockImplementation(async () => {});
    try {
      const card = await preview.externalPostCard(WS, CH, FB_POST.id, { storage, fetchImage });
      expect(card).toMatchObject({ text: FB_POST.message, imageUrl: null });
      expect(uploading).toHaveBeenCalledTimes(2);
    } finally {
      uploading.mockRestore();
    }
  });

  it.each(["head", "putBytes"] as const)("keeps the text when storage %s fails", async (operation) => {
    await storage.delete((await import("@/lib/media/cas")).casKey(createHash("sha256").update(JPEG).digest("hex"), "image/jpeg"));
    graph(200, FB_POST);
    const failing = vi.spyOn(storage, operation).mockRejectedValue(new Error("storage unavailable"));
    try {
      expect(await preview.externalPostCard(WS, CH, FB_POST.id, { storage, fetchImage })).toMatchObject({ text: FB_POST.message, imageUrl: null });
    } finally {
      failing.mockRestore();
    }
  });

  it("keeps the text when the picture cannot be copied", async () => {
    if (!TEST_DB) return;
    graph(200, FB_POST);
    const card = await preview.externalPostCard(WS, CH, FB_POST.id, { storage, fetchImage: async () => new Response("<html>", { status: 403 }) });
    expect(card).toMatchObject({ text: FB_POST.message, imageUrl: null });
  });

  it("a Graph error or an undecryptable token gives a card without content, remembered, never a throw", async () => {
    if (!TEST_DB) return;
    graph(400, { error: { message: "Unsupported get request", code: 100 } });
    expect(await preview.externalPostCard(WS, CH, "PG1_gone", { storage, fetchImage })).toMatchObject({ channelName: "Acme Page", text: null, imageUrl: null, url: null });
    expect(await preview.externalPostCard(WS, IG, "1811", { storage, fetchImage })).toMatchObject({ platform: "instagram", text: null });
    const rows = await db.select().from(s.postPreviews).where(eq(s.postPreviews.workspace_id, WS));
    expect(rows.map((r) => r.status).sort()).toEqual(["failed", "failed"]);
    await preview.externalPostCard(WS, CH, "PG1_gone", { storage, fetchImage });
    expect(graphCalls).toBe(1);
  });

  it("does not open another workspace's channel", async () => {
    if (!TEST_DB) return;
    graph(200, FB_POST);
    expect(await preview.externalPostCard(WS, OTHER_CH, FB_POST.id, { storage, fetchImage })).toBeUndefined();
    expect(graphCalls).toBe(0);
  });
});

describe("deliveryPostCard (a post PostStack published)", () => {
  beforeEach(async () => {
    if (!TEST_DB) return;
    await db.insert(s.media).values({ id: MEDIA, workspace_id: WS, checksum: "c1", storage_key: "k", url: "https://cdn.poststack.test/media/a.jpg", kind: "image" });
    await db.insert(s.deliveries).values({
      id: DELIVERY, workspace_id: WS, channel_id: CH, format: "post", status: "sent", scheduled_at: new Date("2026-10-29T10:00:00Z"),
      payload: { format: "post", media: [{ mediaId: MEDIA }], caption: "payload caption" }, provider_handle: "PG1_1",
    });
    await db.insert(s.posts).values({
      workspace_id: WS, delivery_id: DELIVERY, platform: "facebook", description: "Our caption", status: "published",
      published_url: "https://www.facebook.com/PG1/posts/1", published_at: new Date("2026-10-29T10:01:00Z"), platform_post_id: "PG1_1",
    });
  });

  it.each([tiktokRecorded.providerHandle, tiktokInbox.providerHandle])("labels a recorded TikTok upload's profile fallback (%s)", async (handle) => {
    await db.update(s.channels).set({ platform: "tiktok", username: "test_creator" }).where(eq(s.channels.id, CH));
    await db.update(s.deliveries).set({ provider_handle: handle }).where(eq(s.deliveries.id, DELIVERY));
    await db.update(s.posts).set({ published_url: null }).where(eq(s.posts.delivery_id, DELIVERY));
    const card = await preview.deliveryPostCard(WS, DELIVERY);
    expect(card).toMatchObject({ url: "https://www.tiktok.com/@test_creator", urlLabel: "View channel profile" });
    const { postPreview } = await import("@/server/ui/components/post-preview");
    expect(String(await postPreview(card!))).toContain("View channel profile ↗");
    await db.update(s.channels).set({ username: null }).where(eq(s.channels.id, CH));
    expect(await preview.deliveryPostCard(WS, DELIVERY)).toMatchObject({ url: null });
  });

  it("links an X post using the documented response (no recorded X channel)", async () => {
    const id = publishDocs.x.createPost.body.data.id;
    await db.update(s.channels).set({ platform: "twitter" }).where(eq(s.channels.id, CH));
    await db.update(s.deliveries).set({ provider_handle: id }).where(eq(s.deliveries.id, DELIVERY));
    await db.update(s.posts).set({ published_url: null }).where(eq(s.posts.delivery_id, DELIVERY));
    expect(await preview.deliveryPostCard(WS, DELIVERY)).toMatchObject({ url: `https://x.com/i/web/status/${id}` });
  });

  it("shows the picture of a file imported from a URL", async () => {
    if (!TEST_DB) return;
    const [handle] = await db.insert(s.media).values({ workspace_id: WS, checksum: "pending:import", storage_key: "", url: "", kind: "", canonical_id: MEDIA }).returning();
    await db.update(s.deliveries).set({ payload: { format: "post", media: [{ mediaId: handle!.id }] } }).where(eq(s.deliveries.id, DELIVERY));
    expect(await preview.deliveryPostCard(WS, DELIVERY)).toMatchObject({ imageUrl: "https://cdn.poststack.test/media/a.jpg", video: false });
  });

  it("names a PDF document instead of showing a picture", async () => {
    if (!TEST_DB) return;
    await db.update(s.media).set({ kind: "document", file_name: "Guide <1>.pdf" }).where(eq(s.media.workspace_id, WS));
    const { postPreview } = await import("@/server/ui/components/post-preview");
    const card = await preview.deliveryPostCard(WS, DELIVERY);
    expect(card).toMatchObject({ imageUrl: null, documentName: "Guide <1>.pdf" });
    expect(String(await postPreview(card!))).toContain("Guide &lt;1&gt;.pdf");
    await db.update(s.media).set({ file_name: null }).where(eq(s.media.workspace_id, WS));
    expect(await preview.deliveryPostCard(WS, DELIVERY)).toMatchObject({ documentName: "PDF document" });
  });

  it("builds the card from our own rows without calling the platform", async () => {
    if (!TEST_DB) return;
    graph(500, {});
    expect(await preview.deliveryPostCard(WS, DELIVERY)).toEqual({
      platform: "facebook", channelName: "Acme Page", text: "Our caption", imageUrl: "https://cdn.poststack.test/media/a.jpg", video: false,
      url: "https://www.facebook.com/PG1/posts/1", at: new Date("2026-10-29T10:01:00Z"),
    });
    expect(graphCalls).toBe(0);
    expect(await preview.deliveryPostCard(OTHER_WS, DELIVERY)).toBeUndefined();
  });

  // PROVFIX1 (recorded 2026-11-04, __fixtures__/recorded/prod-stored-handles.json): a reel stored before FBREEL1 kept
  // a bare post id; watch/?v=<it> opens Facebook's generic Watch page, /<page>/posts/<it> opens the reel.
  it("links a legacy bare-id Facebook reel through its Page, not the Watch page", async () => {
    if (!TEST_DB) return;
    await db.delete(s.posts).where(eq(s.posts.delivery_id, DELIVERY));
    await db.update(s.deliveries).set({ format: "reel", provider_handle: "9352453763801277" }).where(eq(s.deliveries.id, DELIVERY));
    expect((await preview.deliveryPostCard(WS, DELIVERY))?.url).toBe("https://www.facebook.com/PG1/posts/9352453763801277");
  });

  it("gives an unpublished (published=false) post no link — it has no public page", async () => {
    if (!TEST_DB) return;
    await db.delete(s.posts).where(eq(s.posts.delivery_id, DELIVERY));
    await db.update(s.deliveries).set({
      provider_handle: "554158337282822679",
      payload: { format: "post", media: [{ mediaId: MEDIA }], caption: "draft", options: { mediaKind: "image", published: false } },
    }).where(eq(s.deliveries.id, DELIVERY));
    expect((await preview.deliveryPostCard(WS, DELIVERY))?.url).toBeNull();
  });

  it("without a posts row the time is when it was published (sent_at), not the last row update", async () => {
    if (!TEST_DB) return;
    await db.delete(s.posts).where(eq(s.posts.delivery_id, DELIVERY));
    await db.update(s.deliveries).set({ sent_at: new Date("2026-10-29T10:01:00Z"), updated_at: new Date("2026-10-29T10:11:00Z") }).where(eq(s.deliveries.id, DELIVERY));
    expect((await preview.deliveryPostCard(WS, DELIVERY))?.at).toEqual(new Date("2026-10-29T10:01:00Z"));
  });
});
