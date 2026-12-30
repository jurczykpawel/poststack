import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { workspaces, channels, brands, content, posts, deliveries, media, auditLogs, users, rateLimitCounters } from "@/db/schema";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
const EMAIL = "content-tiktok@example.test";
const VIDEO = "https://cdn.example.test/consent.mp4";
const TICK = "Tick the TikTok confirmation on this post, then try again.";
const STALE = "This post or its TikTok channel changed. Review the post and confirm again.";

let db: typeof import("@/lib/db").db;
let app: Hono;
let cookie = "";
let ws = "";
let userId = "";

describe.skipIf(!TEST_DB)("TikTok consent from a Content card", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
    process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
    process.env.APP_URL = "http://localhost:3000";
    process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
    process.env.REGISTRATION_ENABLED = "true";
    delete process.env.ALTCHA_HMAC_KEY;
    ({ db } = await import("@/lib/db"));
    app = (await import("../../app")).buildApp();
    await licenseInstance();
    await db.delete(users).where(eq(users.email, EMAIL));
    await db.delete(rateLimitCounters);
    await db.delete(workspaces);
    const res = await app.request("/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: EMAIL, password: "supersecret123" }) });
    cookie = res.headers.get("set-cookie")!.match(/session=[^;]+/)![0];
    const user = await db.query.users.findFirst({ where: eq(users.email, EMAIL), with: { workspaceMembers: true } });
    userId = user!.id;
    ws = user!.workspaceMembers[0]!.workspace_id;
  });
  afterAll(async () => {
    if (ws) await db.delete(workspaces).where(eq(workspaces.id, ws));
    await db.delete(users).where(eq(users.email, EMAIL));
    await (await import("@/lib/queue/client")).closeQueue();
    await db.$client.end();
  });
  beforeEach(async () => {
    for (const table of [content, deliveries, channels, brands, media, auditLogs]) await db.delete(table).where(eq(table.workspace_id, ws));
    await db.insert(brands).values({ workspace_id: ws, key: "tsa", name: "TSA" });
    await db.insert(media).values({ workspace_id: ws, checksum: "c", storage_key: "c", url: VIDEO, kind: "video", status: "ready" });
  });

  async function seed(mode: "direct" | "inbox" = "direct") {
    const { encryptTokens } = await import("@/lib/crypto");
    const [tiktok, instagram] = await db.insert(channels).values((["tiktok", "instagram"] as const).map((platform) => ({
      workspace_id: ws, platform, platform_id: `${platform}-1`, display_name: platform, connection_mode: "manual_token" as const,
      brand_key: "tsa", token_encrypted: encryptTokens({ access_token: "t" }), webhook_secret: "w",
    }))).returning();
    const [c] = await db.insert(content).values({ workspace_id: ws, title: "Reel", content_type: "video", status: "approved", profile: "tsa" }).returning();
    const base = { workspace_id: ws, content_id: c!.id, description: "caption", video_url: VIDEO, status: "planned" };
    const [tt] = await db.insert(posts).values({ ...base, platform: "tiktok", tiktok_publish_mode: mode, tiktok_privacy_level: "PUBLIC_TO_EVERYONE", tiktok_brand_content_toggle: true }).returning();
    const [ig] = await db.insert(posts).values({ ...base, platform: "instagram" }).returning();
    return { contentId: c!.id, tt: tt!, ig: ig!, value: `${tt!.id}:${tiktok!.id}:${tt!.updated_at.getTime()}`, channelId: tiktok!.id, instagram };
  }
  async function send(path: string, fields: [string, string][]) {
    const res = await app.request(path, { method: "POST", headers: { cookie, "HX-Request": "true", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
    expect(res.status).toBe(200);
    return { toast: res.headers.get("HX-Trigger") ?? "", html: await res.text() };
  }
  const delivered = async (id: string) => !!(await db.query.posts.findFirst({ where: eq(posts.id, id) }))!.delivery_id;
  const logs = () => db.select().from(auditLogs).where(eq(auditLogs.workspace_id, ws));
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const times: [string, [string, string][]][] = [["now", [["mode", "now"]]], ["schedule", [["mode", "schedule"], ["at", future]]]];

  it("shows the audience, disclosure, policies and an unticked confirmation on a Direct Post card only", async () => {
    const s = await seed();
    const out = await (await app.request(`/content/${s.contentId}`, { headers: { cookie } })).text();
    expect(out).toContain("Everyone");
    expect(out).toContain("Paid partnership");
    expect(out).toContain("music-usage-confirmation");
    expect(out).toContain("bc-policy");
    expect(out).toContain("I confirm this TikTok submission with these settings.");
    expect(out.match(/name="tiktokConsent"/g)).toHaveLength(1);
    expect(out).toContain(`value="${s.value}"`);
    expect(out).not.toMatch(/name="tiktokConsent"[^>]*checked/);
    await db.update(posts).set({ tiktok_publish_mode: "inbox" }).where(eq(posts.id, s.tt.id));
    expect(await (await app.request(`/content/${s.contentId}`, { headers: { cookie } })).text()).not.toContain('name="tiktokConsent"');
  });

  it.each(times)("refuses to publish (%s) a Direct Post without the confirmation", async (_name, when) => {
    const s = await seed();
    const { toast } = await send(`/content/${s.contentId}/posts/${s.tt.id}/publish`, when);
    expect(toast).toContain(TICK);
    expect(toast).not.toContain("tiktokConsent");
    expect(await delivered(s.tt.id)).toBe(false);
    expect(await logs()).toHaveLength(0);
  });

  it.each(times)("publishes (%s) a confirmed Direct Post and records who confirmed it", async (name, when) => {
    const s = await seed();
    await send(`/content/${s.contentId}/posts/${s.tt.id}/publish`, [...when, ["tiktokConsent", s.value]]);
    expect(await delivered(s.tt.id)).toBe(true);
    const all = await logs();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ actor_type: "user", actor_id: userId, action: "tiktok.submission_confirmed", target_id: s.tt.id, metadata: { channelId: s.channelId, mode: name } });
  });

  it.each(["post", "channel"])("refuses a confirmation given before the %s changed", async (what) => {
    const s = await seed();
    if (what === "post") await db.update(posts).set({ tiktok_privacy_level: "SELF_ONLY", tiktok_brand_content_toggle: false, updated_at: new Date(Date.now() + 1000) }).where(eq(posts.id, s.tt.id));
    const value = what === "post" ? s.value : s.value.replace(s.channelId, "00000000-0000-4000-8000-000000000000");
    const { toast, html } = await send(`/content/${s.contentId}/posts/${s.tt.id}/publish`, [["mode", "now"], ["tiktokConsent", value]]);
    expect(toast).toContain(STALE);
    expect(html).toContain('name="tiktokConsent"');
    expect(await delivered(s.tt.id)).toBe(false);
    expect(await logs()).toHaveLength(0);
  });

  it("publishes the other posts of a batch and says why TikTok was left out", async () => {
    const s = await seed();
    const { toast } = await send(`/content/${s.contentId}/publish-batch`, [["postIds", s.tt.id], ["postIds", s.ig.id], ["mode", "now"]]);
    expect(toast).toContain("Published 1 (1 skipped");
    expect(toast).toContain(TICK);
    expect(await delivered(s.tt.id)).toBe(false);
    expect(await delivered(s.ig.id)).toBe(true);
  });

  it("says why a confirmed Direct Post was refused in a batch", async () => {
    const s = await seed();
    await db.update(posts).set({ video_url: null, updated_at: s.tt.updated_at }).where(eq(posts.id, s.tt.id));
    const single = await send(`/content/${s.contentId}/posts/${s.tt.id}/publish`, [["mode", "now"], ["tiktokConsent", s.value]]);
    const reason = JSON.parse(single.toast)["ps:toast"].msg as string;
    const { toast } = await send(`/content/${s.contentId}/publish-batch`, [["postIds", s.tt.id], ["postIds", s.ig.id], ["mode", "now"], ["tiktokConsent", s.value]]);
    expect(JSON.parse(toast)["ps:toast"].msg).toBe(`Published 1 (1 skipped: ${reason})`);
    expect(await delivered(s.tt.id)).toBe(false);
  });

  it.each(times)("sends a confirmed batch (%s) with one record", async (_name, when) => {
    const s = await seed();
    await send(`/content/${s.contentId}/publish-batch`, [...when, ["postIds", s.tt.id], ["postIds", s.ig.id], ["tiktokConsent", s.value]]);
    expect(await delivered(s.tt.id)).toBe(true);
    expect(await delivered(s.ig.id)).toBe(true);
    expect(await logs()).toHaveLength(1);
  });

  it("asks nothing for an inbox post", async () => {
    const s = await seed("inbox");
    await send(`/content/${s.contentId}/posts/${s.tt.id}/publish`, [["mode", "now"]]);
    expect(await delivered(s.tt.id)).toBe(true);
    expect(await logs()).toHaveLength(0);
  });
});
