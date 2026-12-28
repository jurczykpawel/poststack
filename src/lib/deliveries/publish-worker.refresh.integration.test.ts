import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { JobHelpers } from "graphile-worker";
import { eq, sql } from "drizzle-orm";

// The media source is read through the pinned connector; send it to the stubbed fetch below.
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "8.8.8.8", family: 4 }] }));
vi.mock("@/lib/net/safe-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/net/safe-fetch")>()),
  safeFetch: (url: string, init: RequestInit) => fetch(url, init),
}));

// Alerts leave through the pinned webhook connector, not globalThis.fetch.
const { alertPost } = vi.hoisted(() => ({ alertPost: vi.fn(async (_url: string, _init: RequestInit) => new Response()) }));
vi.mock("@/lib/webhooks/safe-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/webhooks/safe-target")>()),
  safeFetchWebhook: alertPost,
}));

// Pre-publish freshness guard (§5C): an oauth channel whose token is about to expire is refreshed
// INLINE before the worker publishes. PostStack proved this with a synthetic provider; the trunk's
// platform column is an enum, so we re-express the invariant against a real refreshable provider
// (tiktok: requiresTokenRefresh() === true), spying its refreshToken + publish.
const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let decryptTokens: typeof import("@/lib/crypto").decryptTokens;
let processPublish: typeof import("./publish-worker").processPublish;
let seedWorkspace: typeof import("../../../tests/helpers/workspace").seedWorkspace;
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
  ({ encryptTokens, decryptTokens } = await import("@/lib/crypto"));
  ({ processPublish } = await import("./publish-worker"));
  ({ seedWorkspace } = await import("../../../tests/helpers/workspace"));
  WS = await seedWorkspace(db, schema, { slug: `refresh-${Date.now()}` });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
  await db.delete(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS));
  await db.delete(schema.media).where(eq(schema.media.workspace_id, WS));
  await db.delete(schema.channels).where(eq(schema.channels.workspace_id, WS));
  await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS));
  await db.$client.end();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS));
  await db.delete(schema.media).where(eq(schema.media.workspace_id, WS));
  await db.delete(schema.channels).where(eq(schema.channels.workspace_id, WS));
  await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
});
afterEach(() => vi.restoreAllMocks());

describe("pre-publish freshness guard", () => {
  it("refreshes an expiring oauth token inline before publishing", async () => {
    if (!TEST_DB) return;
    const [c] = await db
      .insert(schema.channels)
      .values({
        workspace_id: WS,
        platform: "tiktok",
        platform_id: "A",
        connection_mode: "oauth",
        status: "active",
        token_encrypted: encryptTokens({ access_token: "old", refresh_token: "R" }),
        token_expires_at: new Date(Date.now() + 60_000), // within the 5-minute freshness buffer
        webhook_secret: "wh",
      })
      .returning();
    const [m] = await db
      .insert(schema.media)
      .values({ workspace_id: WS, checksum: `x${Math.random()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: "video" })
      .returning();
    const [p] = await db
      .insert(schema.deliveries)
      .values({
        workspace_id: WS,
        channel_id: c!.id,
        format: "video",
        status: "scheduled",
        payload: { format: "video", media: [{ mediaId: m!.id }] },
        scheduled_at: sql`now()`,
        run_at: sql`now()`,
      })
      .returning();

    const tt = (await import("@/lib/providers/tiktok")).tiktokProvider;
    // Precondition (makes the coupling explicit + self-protecting): tiktok stands in for "a real
    // refreshable oauth provider". If it ever stops requiring refresh, fail HERE with a clear reason
    // — switch to another refreshable provider — rather than silently no-op'ing the §5C path below.
    expect(tt.requiresTokenRefresh()).toBe(true);
    const refresh = vi.spyOn(tt, "refreshToken").mockResolvedValue({
      accessToken: "new",
      refreshToken: "R",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const publish = vi.spyOn(tt, "publish").mockResolvedValue({ providerHandle: "ok" });

    await processPublish({ postId: p!.id }, helpers);

    expect(refresh).toHaveBeenCalled();
    // the refreshed token was persisted AND handed to publish (no stale "old" token sent)
    const ch = await db.query.channels.findFirst({ where: eq(schema.channels.id, c!.id) });
    expect(decryptTokens(ch!.token_encrypted).access_token).toBe("new");
    expect(publish.mock.calls[0]![0].tokens.accessToken).toBe("new");
    expect((await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, p!.id) }))!.status).toBe("sent");
  });

  it.each(["scheduled", "sending"] as const)("handles channel removal during refresh for a %s post", async (initial) => {
    if (!TEST_DB) return;
    const [c] = await db
      .insert(schema.channels)
      .values({
        workspace_id: WS,
        platform: "tiktok",
        platform_id: "A",
        connection_mode: "oauth",
        status: "active",
        token_encrypted: encryptTokens({ access_token: "old", refresh_token: "R" }),
        token_expires_at: new Date(Date.now() + 60_000), // within the 5-minute freshness buffer
        webhook_secret: "wh",
      })
      .returning();
    const [m] = await db
      .insert(schema.media)
      .values({ workspace_id: WS, checksum: `x${Math.random()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: "video" })
      .returning();
    const [p] = await db
      .insert(schema.deliveries)
      .values({
        workspace_id: WS,
        channel_id: c!.id,
        format: "video",
        status: initial,
        payload: { format: "video", media: [{ mediaId: m!.id }] },
        scheduled_at: sql`now()`,
        run_at: sql`now()`,
      })
      .returning();

    const tt = (await import("@/lib/providers/tiktok")).tiktokProvider;
    vi.spyOn(tt, "refreshToken").mockImplementation(async () => {
      await db.update(schema.channels).set({ deleted_at: new Date(), status: "disabled" }).where(eq(schema.channels.id, c!.id));
      return { accessToken: "new", refreshToken: "R", expiresAt: new Date(Date.now() + 3600_000).toISOString() };
    });

    await processPublish({ postId: p!.id }, helpers);

    expect(await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, p!.id) }))
      .toMatchObject(initial === "sending" ? { status: "unknown" } : { status: "held", last_error: "The channel is disconnected. Connect it again to publish this post." });
  });
});

describe("YouTube pre-publish refresh", () => {
  type TokenAnswer = (clientId: string) => Response;
  const granted = () => Response.json({ access_token: "new", expires_in: 3600 });
  const refused = (error: string, status = 400) => Response.json({ error }, { status });
  let tokenCalls: string[] = [];
  let uploadAuth: string[] = [];

  function stubGoogle(answer: TokenAnswer) {
    tokenCalls = [];
    uploadAuth = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        const clientId = new URLSearchParams(String(init?.body)).get("client_id")!;
        tokenCalls.push(clientId);
        return answer(clientId);
      }
      if (url.startsWith("https://cdn/")) {
        if (init?.method === "HEAD") return new Response(null, { headers: { "content-length": "4" } });
        return new Response("abcd", { status: 206, headers: { "content-range": "bytes 0-3/4", "content-length": "4" } });
      }
      if (url.includes("/upload/youtube/v3/videos?")) {
        uploadAuth.push(new Headers(init?.headers).get("authorization")!);
        return new Response(null, { headers: { location: "https://www.googleapis.com/upload/session" } });
      }
      if (url === "https://www.googleapis.com/upload/session") return Response.json({ id: "VIDEO1" });
      if (url.includes("/commentThreads")) return new Response(null, { status: 304 });
      return new Response("Not Found", { status: 404 });
    }));
  }

  function apps(google: [string, string], direct: [string, string]) {
    vi.stubEnv("GOOGLE_CLIENT_ID", google[0]);
    vi.stubEnv("GOOGLE_CLIENT_SECRET", google[1]);
    vi.stubEnv("YOUTUBE_CLIENT_ID", direct[0]);
    vi.stubEnv("YOUTUBE_CLIENT_SECRET", direct[1]);
  }
  const GOOGLE: [string, string] = ["panel-id", "panel-secret"];
  const DIRECT: [string, string] = ["direct-id", "direct-secret"];
  const NONE: [string, string] = ["", ""];

  async function seed(expiresInMs = 60_000) {
    const expiresAt = Date.now() + expiresInMs;
    const [c] = await db.insert(schema.channels).values({
      workspace_id: WS, platform: "youtube", platform_id: "UCx", username: "@mine", connection_mode: "oauth", status: "active",
      token_encrypted: encryptTokens({ access_token: "old", refresh_token: "R", expires_at: Math.floor(expiresAt / 1000) }),
      token_expires_at: new Date(expiresAt), webhook_secret: "wh",
    }).returning();
    const [m] = await db.insert(schema.media).values({ workspace_id: WS, checksum: `y${Math.random()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: "video" }).returning();
    const [p] = await db.insert(schema.deliveries).values({
      workspace_id: WS, channel_id: c!.id, format: "video", status: "scheduled",
      payload: { format: "video", title: "T", media: [{ mediaId: m!.id }] },
      scheduled_at: sql`now()`, run_at: sql`now()`,
    }).returning();
    return { channelId: c!.id, postId: p!.id };
  }
  const delivery = async (id: string) => (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, id) }))!;
  const channelRow = async (id: string) => (await db.query.channels.findFirst({ where: eq(schema.channels.id, id) }))!;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("sends a dashboard-connected channel's video on the first try", async () => {
    if (!TEST_DB) return;
    apps(GOOGLE, NONE);
    stubGoogle((id) => (id === "panel-id" ? granted() : refused("invalid_request")));
    const { postId } = await seed();
    await processPublish({ postId }, helpers);
    expect(tokenCalls).toEqual(["panel-id"]);
    expect(uploadAuth).toEqual(["Bearer new"]);
    expect(await delivery(postId)).toMatchObject({ status: "sent", attempts: 1, last_error: null });
  });

  it.each([["unauthorized_client", 401], ["invalid_grant", 400], ["invalid_client", 401], ["invalid_request", 400]] as const)(
    "tries the direct publishing app after %s", async (error, status) => {
      if (!TEST_DB) return;
      apps(GOOGLE, DIRECT);
      stubGoogle((id) => (id === "direct-id" ? granted() : refused(error, status)));
      const { channelId, postId } = await seed();
      await processPublish({ postId }, helpers);
      expect(tokenCalls).toEqual(["panel-id", "direct-id"]);
      expect((await channelRow(channelId)).status).toBe("active");
      expect((await delivery(postId)).status).toBe("sent");
    });

  it.each(["invalid_grant", "unauthorized_client"])("asks to reconnect when the token is dead and the other app answers %s", async (other) => {
    if (!TEST_DB) return;
    apps(GOOGLE, DIRECT);
    stubGoogle((id) => refused(id === "panel-id" ? "invalid_grant" : other));
    const { channelId, postId } = await seed();
    await processPublish({ postId }, helpers);
    expect(tokenCalls).toEqual(["panel-id", "direct-id"]);
    expect((await channelRow(channelId)).status).toBe("needs_reauth");
    expect((await delivery(postId)).status).toBe("held");
  });

  it("shows why a post is still waiting and clears it once sent", async () => {
    if (!TEST_DB) return;
    apps(GOOGLE, DIRECT);
    stubGoogle(() => new Response("{}", { status: 503 }));
    const { postId } = await seed();
    await expect(processPublish({ postId }, helpers)).rejects.toThrow("YouTube is temporarily unavailable (503). We will try again automatically.");
    expect(tokenCalls).toEqual(["panel-id"]);
    expect(await delivery(postId)).toMatchObject({ status: "scheduled", attempts: 0, last_error: "YouTube is temporarily unavailable (503). We will try again automatically." });
    stubGoogle(granted);
    await processPublish({ postId }, helpers);
    expect(await delivery(postId)).toMatchObject({ status: "sent", last_error: null });
  });

  it("does not call Google without a configured app and says what to set", async () => {
    if (!TEST_DB) return;
    apps(["panel-id", ""], NONE);
    stubGoogle(granted);
    const { postId } = await seed();
    await expect(processPublish({ postId }, helpers)).rejects.toThrow("Settings");
    expect(tokenCalls).toEqual([]);
    expect((await delivery(postId)).last_error).toContain("Google OAuth Client ID and Secret");
  });

  it("publishes with the token the comment poll refreshed, without a second refresh", async () => {
    if (!TEST_DB) return;
    apps(GOOGLE, NONE);
    stubGoogle(granted);
    const { channelId, postId } = await seed(-60_000);
    const { pollYouTubeChannel } = await import("@/lib/youtube/poll");
    await pollYouTubeChannel(channelId);
    expect((await channelRow(channelId)).token_expires_at!.getTime()).toBeGreaterThan(Date.now() + 3_000_000);
    await processPublish({ postId }, helpers);
    expect(tokenCalls).toEqual(["panel-id"]);
    expect(uploadAuth).toEqual(["Bearer new"]);
  });
});

describe("the job's last attempt fails", () => {
  const attempt = (attempts: number) => ({ ...helpers, job: { attempts, max_attempts: 10 } }) as unknown as JobHelpers;
  const alerts = () => alertPost.mock.calls.map(([, init]) => JSON.parse(String(init.body)) as Record<string, unknown>);
  const delivery = async (id: string) => (await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, id) }))!;
  const failedEvents = async (id: string) => (await db.query.events.findMany({ where: eq(schema.events.subject_id, id) })).filter(e => e.type === "post.failed");

  beforeEach(() => {
    alertPost.mockClear();
    vi.stubEnv("CHANNEL_ALERT_WEBHOOK_URL", "https://hooks.example.com/alert");
    vi.stubEnv("GOOGLE_CLIENT_ID", "panel-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "panel-secret");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function seed(tokenExpiresInMs = 60_000) {
    const [c] = await db.insert(schema.channels).values({
      workspace_id: WS, platform: "youtube", platform_id: "UCx", connection_mode: "oauth", status: "active",
      token_encrypted: encryptTokens({ access_token: "old", refresh_token: "R" }),
      token_expires_at: new Date(Date.now() + tokenExpiresInMs), webhook_secret: "wh",
    }).returning();
    const [m] = await db.insert(schema.media).values({ workspace_id: WS, checksum: `z${Math.random()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: "video" }).returning();
    const [p] = await db.insert(schema.deliveries).values({
      workspace_id: WS, channel_id: c!.id, format: "video", status: "scheduled",
      payload: { format: "video", title: "T", media: [{ mediaId: m!.id }] },
      scheduled_at: sql`now()`, run_at: sql`now()`,
    }).returning();
    return p!.id;
  }
  async function breakMedia(afterReads = 0) {
    const service = await import("@/lib/media/service");
    const read = service.getMedia;
    let reads = 0;
    vi.spyOn(service, "getMedia").mockImplementation(async (...args) => {
      if (reads++ < afterReads) return read(...args);
      throw new Error("Storage is unavailable");
    });
  }
  async function expectFailedOnce(id: string, reason: string) {
    expect(await delivery(id)).toMatchObject({ status: "failed", last_error: reason });
    expect(await failedEvents(id)).toHaveLength(1);
    expect(alerts()).toEqual([expect.objectContaining({ type: "delivery_failed", detail: reason })]);
  }

  it.each([
    ["access renewal", async () => {}, "YouTube is temporarily unavailable (503)."],
    ["the media check", () => breakMedia(), "Storage is unavailable"],
    ["reading media for the send", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ access_token: "new", expires_in: 3600 })));
      await breakMedia(1);
    }, "Storage is unavailable"],
  ])("fails the post once, without promising a retry, after %s", async (_name, arrange, reason) => {
    if (!TEST_DB) return;
    await arrange();
    const id = await seed();
    await expect(processPublish({ postId: id }, attempt(10))).rejects.toThrow(reason);
    await processPublish({ postId: id }, attempt(10));
    await expectFailedOnce(id, reason);
  });

  it("keeps the post scheduled while another attempt is left", async () => {
    if (!TEST_DB) return;
    const id = await seed();
    await expect(processPublish({ postId: id }, attempt(9))).rejects.toThrow("503");
    expect(await delivery(id)).toMatchObject({ status: "scheduled", last_error: "YouTube is temporarily unavailable (503). We will try again automatically." });
    expect(alerts()).toEqual([]);
  });

  it.each([
    ["canceled", { status: "canceled" as const }],
    ["scheduled", { scheduled_at: new Date(Date.now() + 3600_000) }],
    ["scheduled", { scheduled_at: new Date(Date.now() - 3600_000) }],
    ["sent", { status: "sent" as const }],
  ])("leaves a post changed during the attempt as %s", async (status, change) => {
    if (!TEST_DB) return;
    const id = await seed();
    vi.stubGlobal("fetch", vi.fn(async () => {
      await db.update(schema.deliveries).set(change).where(eq(schema.deliveries.id, id));
      return new Response("{}", { status: 503 });
    }));
    await expect(processPublish({ postId: id }, attempt(10))).rejects.toThrow("503");
    expect((await delivery(id)).status).toBe(status);
    expect(await failedEvents(id)).toHaveLength(0);
    expect(alerts()).toEqual([]);
  });

  it("leaves a send with an unknown result as sending", async () => {
    if (!TEST_DB) return;
    const id = await seed(3600_000);
    const { youtubeProvider } = await import("@/lib/providers/youtube");
    vi.spyOn(youtubeProvider, "publish").mockRejectedValue(new Error("Connection reset"));
    await expect(processPublish({ postId: id }, attempt(10))).rejects.toThrow("Connection reset");
    expect((await delivery(id)).status).toBe("sending");
    expect(alerts()).toEqual([]);
  });
});
