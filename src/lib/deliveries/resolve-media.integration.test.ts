import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");
let resolveMedia: typeof import("./resolve-media").resolveMedia;
let PermanentError: typeof import("@/lib/providers/errors").PermanentError;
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
  ({ resolveMedia } = await import("./resolve-media"));
  ({ PermanentError } = await import("@/lib/providers/errors"));
  ({ seedWorkspace } = await import("../../../tests/helpers/workspace"));
  WS = await seedWorkspace(db, schema, { slug: `resolve-media-${Date.now()}` });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS));
  await db.$client.end();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.media).where(eq(schema.media.workspace_id, WS));
});

describe("resolveMedia", () => {
  it("maps media ids to their public urls in order", async () => {
    if (!TEST_DB) return;
    const [a] = await db
      .insert(schema.media)
      .values({ workspace_id: WS, checksum: `a${Math.random()}`, storage_key: "ka", url: "https://cdn/a.mp4", kind: "video" })
      .returning();
    const [b] = await db
      .insert(schema.media)
      .values({ workspace_id: WS, checksum: `b${Math.random()}`, storage_key: "kb", url: "https://cdn/b.mp4", kind: "video" })
      .returning();
    expect(await resolveMedia([{ mediaId: b!.id }, { mediaId: a!.id }], WS)).toEqual([
      "https://cdn/b.mp4",
      "https://cdn/a.mp4",
    ]);
  });

  it.each(["ingesting", "failed"] as const)("refuses %s media before resolving a publish URL", async status => {
    const [row] = await db.insert(schema.media).values({ workspace_id: WS, checksum: status, storage_key: "", url: "", kind: "", status }).returning();
    await expect(resolveMedia([{ mediaId: row.id }], WS)).rejects.toThrow(status === "ingesting" ? "is still downloading" : "could not be prepared");
    const { encryptTokens } = await import("@/lib/crypto");
    const [channel] = await db.insert(schema.channels).values({ workspace_id: WS, platform: "facebook", platform_id: status, token_encrypted: encryptTokens({ access_token: "fixture" }), webhook_secret: "fixture" }).returning();
    const { createDelivery } = await import("./service");
    await expect(createDelivery({ channelId: channel.id, scheduledAt: new Date().toISOString(), request: { format: "feed_post", media: [{ mediaId: row.id }] } }, WS)).rejects.toMatchObject({ status: 422, message: expect.stringContaining(`is ${status}`) });
    expect(await db.query.deliveries.findMany({ where: eq(schema.deliveries.workspace_id, WS) })).toHaveLength(0);
  });

  const addMedia = async (values: Partial<typeof schema.media.$inferInsert>) =>
    (await db.insert(schema.media).values({ workspace_id: WS, checksum: `m${Math.random()}`, storage_key: "", url: "", kind: "", ...values }).returning())[0]!;
  const failed = (source_url: string) => addMedia({ status: "failed", source_url, error: "download: Could not fetch media: 404" });
  const reasonOf = (...ids: string[]) =>
    resolveMedia(ids.map(mediaId => ({ mediaId })), WS).then(() => "resolved", (e: Error) => e.message);
  const GONE = "00000000-0000-0000-0000-000000000000";

  it("names the file that could not be downloaded", async () => {
    if (!TEST_DB) return;
    const row = await failed("https://files.example.com/photos/summer.jpg?signature=abc123");
    expect(await reasonOf(row.id)).toBe('Media file "summer.jpg" could not be prepared: Could not fetch media: 404');
  });

  it("gives the source address without its query when there is no file name", async () => {
    if (!TEST_DB) return;
    const row = await failed("https://user:pw@files.example.com/download/?signature=abc123#part");
    expect(await reasonOf(row.id)).toBe('Media file "https://files.example.com/download/" could not be prepared: Could not fetch media: 404');
  });

  it.each([
    ["za%C5%BC%C3%B3%C5%82%C4%87.jpg", "zażółć.jpg"],
    ["summer%20photo.jpg", "summer photo.jpg"],
    ["100%.jpg", "100%.jpg"],
    ["%E0%A4%A.jpg", "%E0%A4%A.jpg"],
    ["two%0Alines.jpg", "two%0Alines.jpg"],
    ["nul%00.jpg", "nul%00.jpg"],
  ])("shows the file name %s as %s", async (inAddress, shown) => {
    if (!TEST_DB) return;
    const row = await failed(`https://user:pw@files.example.com/photos/${inAddress}?signature=abc123`);
    expect(await reasonOf(row.id)).toBe(`Media file "${shown}" could not be prepared: Could not fetch media: 404`);
  });

  it("decodes the address it shows when there is no file name", async () => {
    if (!TEST_DB) return;
    const row = await failed("https://user:pw@files.example.com/moje%20zdj%C4%99cia/?signature=abc123");
    expect(await reasonOf(row.id)).toBe('Media file "https://files.example.com/moje zdjęcia/" could not be prepared: Could not fetch media: 404');
  });

  it("says a media file no longer exists", async () => {
    if (!TEST_DB) return;
    expect(await reasonOf(GONE)).toBe("The media file no longer exists");
  });

  it("says which of several files failed", async () => {
    if (!TEST_DB) return;
    const ok = await addMedia({ url: "https://cdn/ok.jpg", kind: "image" });
    const bad = await failed("https://files.example.com/b.jpg");
    expect(await reasonOf(ok.id, bad.id)).toBe('Media file 2 of 2 "b.jpg" could not be prepared: Could not fetch media: 404');
    expect(await reasonOf(ok.id, GONE)).toBe("Media file 2 of 2 no longer exists");
  });

  it("throws PermanentError when a referenced media is gone", async () => {
    if (!TEST_DB) return;
    await expect(
      resolveMedia([{ mediaId: "00000000-0000-0000-0000-000000000000" }], WS),
    ).rejects.toBeInstanceOf(PermanentError);
  });

  it("passes a temporary database error on, so the post is retried instead of failing for good", async () => {
    if (!TEST_DB) return;
    const row = await addMedia({ url: "https://cdn/ok.jpg", kind: "image" });
    const read = vi.spyOn(db.query.media, "findFirst").mockRejectedValueOnce(new Error("Connection terminated"));
    try {
      const err = await resolveMedia([{ mediaId: row.id }], WS).catch((e: unknown) => e);
      expect(err).toMatchObject({ message: "Connection terminated" });
      expect(err).not.toBeInstanceOf(PermanentError);
    } finally { read.mockRestore(); }
    expect(await resolveMedia([{ mediaId: row.id }], WS)).toEqual(["https://cdn/ok.jpg"]);
  });

  it("a media id belonging to another workspace resolves as not found (tenancy)", async () => {
    if (!TEST_DB) return;
    const WS2 = await seedWorkspace(db, schema, { slug: `resolve-media2-${Date.now()}` });
    const [other] = await db
      .insert(schema.media)
      .values({ workspace_id: WS2, checksum: `o${Math.random()}`, storage_key: "ko", url: "https://cdn/o.mp4", kind: "video" })
      .returning();
    await expect(resolveMedia([{ mediaId: other!.id }], WS)).rejects.toBeInstanceOf(PermanentError);
    await db.delete(schema.media).where(eq(schema.media.workspace_id, WS2));
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS2));
  });
});
