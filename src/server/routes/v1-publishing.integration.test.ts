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
import { eq } from "drizzle-orm";
import type { Hono } from "hono";

// End-to-end smoke for the publishing /api/v1 surface (Phase 1 DoD): create content → create post →
// publish → a scheduled delivery is created and linked, all via the REST API authenticated with an
// API key, workspace-scoped. Also proves cross-workspace isolation + unauthenticated rejection.
const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");
let app: Hono;
let WS = "";
let CH = "";
const READ_KEY = "sk_live_publishing_reader_0123456789ab";
const RAW_KEY = "sk_live_publishing_smoke_key_0123456789ab";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "test-encryption-key-at-least-32-characters-long";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  schema = await import("@/db/schema");
  const { seedWorkspace } = await import("../../../tests/helpers/workspace");
  const { encryptTokens } = await import("@/lib/crypto");
  const { buildApp } = await import("../app");
  app = buildApp();
  WS = await seedWorkspace(db, schema, { slug: `v1pub-${Date.now()}` });
  await db.insert(schema.apiKeys).values({
    workspace_id: WS,
    name: "smoke",
    key_hash: createHash("sha256").update(RAW_KEY).digest("hex"),
    key_prefix: RAW_KEY.slice(0, 16),
    scopes: ["content:write", "posts:write"],
  });
  await db.insert(schema.apiKeys).values({
    workspace_id: WS, name: "reader", key_hash: createHash("sha256").update(READ_KEY).digest("hex"),
    key_prefix: READ_KEY.slice(0, 16), scopes: ["posts:read"],
  });
  const [c] = await db
    .insert(schema.channels)
    .values({
      workspace_id: WS,
      platform: "tiktok",
      platform_id: "ACCT-SMOKE",
      connection_mode: "manual_token",
      status: "active",
      token_encrypted: encryptTokens({ access_token: "T" }),
      webhook_secret: "wh",
    })
    .returning({ id: schema.channels.id });
  CH = c!.id;
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS));
  await db.$client.end();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await licenseInstance("pro");
  await db.delete(schema.posts).where(eq(schema.posts.workspace_id, WS));
  await db.delete(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS));
  await db.delete(schema.content).where(eq(schema.content.workspace_id, WS));
  await db.delete(schema.media).where(eq(schema.media.workspace_id, WS));
});
afterEach(() => vi.unstubAllGlobals());

const auth = { authorization: `Bearer ${RAW_KEY}`, "content-type": "application/json" };
const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
  app.request(`/api/v1${path}`, { method: "POST", headers, body: JSON.stringify(body) });

describe("publishing /api/v1 (e2e smoke)", () => {
  it("REST reschedule and PATCH keep the actual delivery schedule in sync", async () => {
    if (!TEST_DB) return;
    const [d] = await db.insert(schema.deliveries).values({ workspace_id: WS, channel_id: CH, format: "text", payload: { options: { consent: true } }, scheduled_at: new Date(), run_at: new Date() }).returning();
    const [p] = await db.insert(schema.posts).values({ workspace_id: WS, platform: "tiktok", delivery_id: d!.id }).returning();
    const scheduledAt = new Date(Date.now() + 3600_000).toISOString();
    const path = `/deliveries/${d!.id}/reschedule`;
    expect((await post(path, { scheduledAt }, {})).status).toBe(401);
    expect((await post(path, { scheduledAt: "bad" })).status).toBe(422);
    expect((await post(path, { scheduledAt }, { ...auth, authorization: `Bearer ${READ_KEY}` })).status).toBe(403);
    const res = await post(path, { scheduledAt });
    expect(res.status).toBe(200);
    expect((await res.json()).data.scheduledAt).toBe(scheduledAt);
    const next = new Date(Date.now() + 7200_000).toISOString();
    const changed = await app.request(`/api/v1/posts/${p!.id}`, { method: "PATCH", headers: auth, body: JSON.stringify({ scheduledDate: next }) });
    expect(changed.status).toBe(200);
    expect((await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, d!.id) }))!.scheduled_at.toISOString()).toBe(next);
    await db.update(schema.deliveries).set({ status: "sending" }).where(eq(schema.deliveries.id, d!.id));
    const conflict = await post(path, { scheduledAt });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error.code).toBe("conflict");
    expect((await post(`/deliveries/00000000-0000-4000-8000-000000000000/reschedule`, { scheduledAt })).status).toBe(404);
  });

  it("rejects an unauthenticated request", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/api/v1/content", { method: "GET" });
    expect(res.status).toBe(401);
  });

  it("content → post → publish creates a linked scheduled delivery (camelCase envelope)", async () => {
    if (!TEST_DB) return;
    // stub the media fetch with a real mp4 magic-byte body so the probe accepts it (publish registers
    // the post's video URL into storage). example.com resolves to a public IP → passes the SSRF guard.
    const mp4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(mp4, { status: 200, headers: { "content-type": "video/mp4" } })));

    const cRes = await post("/content", { title: "Smoke reel", contentType: "video" });
    expect(cRes.status).toBe(201);
    const cBody = await cRes.json();
    expect(cBody.data.id).toBeTruthy();
    expect(cBody.data.createdAt).toBeTruthy(); // camelCase envelope

    const pRes = await post("/posts", { contentId: cBody.data.id, platform: "tiktok", videoUrl: "https://example.com/x.mp4", description: "hello" });
    expect(pRes.status).toBe(201);
    const postId = (await pRes.json()).data.id;

    const pubRes = await post(`/posts/${postId}/publish`, { channelId: CH, when: "now" });
    expect(pubRes.status).toBe(200);
    const pub = await pubRes.json();
    expect(pub.data.delivery.status).toBe("scheduled");
    expect(pub.data.post.deliveryId).toBe(pub.data.delivery.id);

    // the delivery row really exists and is workspace-scoped
    const d = await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, pub.data.delivery.id) });
    expect(d!.workspace_id).toBe(WS);
    expect(d!.channel_id).toBe(CH);
  });

  it.each(["now", "2030-01-01T08:00:00Z"])("TikTok Direct requires fresh consent for %s and records the confirmed request", async (when) => {
    const p = await (await post("/posts", { platform: "tiktok", videoUrl: "https://example.com/consent.mp4", description: "Reviewed caption", tiktokPublishMode: "direct", tiktokPrivacyLevel: "SELF_ONLY" })).json();
    for (const tiktokConsent of [undefined, false, "true"]) {
      const response = await post(`/posts/${p.data.id}/publish`, { channelId: CH, when, tiktokConsent });
      expect(response.status).toBe(422);
      expect(JSON.stringify(await response.json())).toContain("tiktokConsent");
    }
    expect(await db.select().from(schema.deliveries).where(eq(schema.deliveries.workspace_id, WS))).toHaveLength(0);
    await db.insert(schema.media).values({ workspace_id: WS, checksum: "consent", storage_key: "c", url: "https://example.com/consent.mp4", kind: "video", status: "ready" });
    const response = await post(`/posts/${p.data.id}/publish`, { channelId: CH, when, tiktokConsent: true });
    expect(response.status).toBe(200);
    const logs = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.target_id, p.data.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ workspace_id: WS, actor_type: "api_key", action: "tiktok.submission_confirmed", metadata: { channelId: CH, postIds: [p.data.id], settings: { privacyLevel: "SELF_ONLY" }, submissionHash: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  });

  it("validates TikTok photo title and description separately from video", async () => {
    const c = await (await post("/content", { title: "Photos", contentType: "image" })).json();
    for (const fields of [{ title: "😀".repeat(45) + "a" }, { description: "😀".repeat(2000) + "a" }]) {
      const p = await (await post("/posts", { contentId: c.data.id, platform: "tiktok", mediaUrl: "https://example.com/photo.jpg", ...fields })).json();
      expect((await post(`/posts/${p.data.id}/publish`, { channelId: CH })).status).toBe(422);
    }
  });

  it("a publish to another workspace's channel is rejected (tenancy)", async () => {
    if (!TEST_DB) return;
    const { seedWorkspace } = await import("../../../tests/helpers/workspace");
    const { encryptTokens } = await import("@/lib/crypto");
    const WS2 = await seedWorkspace(db, schema, { slug: `v1pub2-${Date.now()}` });
    const [otherCh] = await db.insert(schema.channels).values({
      workspace_id: WS2, platform: "tiktok", platform_id: "OTHER", connection_mode: "manual_token",
      status: "active", token_encrypted: encryptTokens({ access_token: "T" }), webhook_secret: "wh",
    }).returning({ id: schema.channels.id });

    const cRes = await post("/content", { title: "x", contentType: "video" });
    const pRes = await post("/posts", { contentId: (await cRes.json()).data.id, platform: "tiktok", videoUrl: "https://example.com/x.mp4" });
    const postId = (await pRes.json()).data.id;
    // WS's key publishing to WS2's channel → 404 (channel not found in this workspace)
    const pubRes = await post(`/posts/${postId}/publish`, { channelId: otherCh!.id, when: "now" });
    expect(pubRes.status).toBe(404);
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS2));
  });
});
