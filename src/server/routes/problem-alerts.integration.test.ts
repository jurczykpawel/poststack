import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
const WS = "dddddddd-0000-0000-0000-0000000000f1";
const USER = "dddddddd-0000-0000-0000-0000000000f2";
const OTHER_WS = "dddddddd-0000-0000-0000-0000000000f3";
const OTHER_USER = "dddddddd-0000-0000-0000-0000000000f4";
const KEY = "CHANNEL_ALERT_WEBHOOK_URL";

let app: Hono;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let cookie: string;
let otherCookie: string;
let invalidate: () => void;

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  const { env } = await import("@/lib/env");
  Object.assign(env, { INSTANCE_ADMIN_EMAILS: `u-${USER}@test.local` });
  ({ invalidateConfigCache: invalidate } = await import("@/lib/settings/config"));
  const { buildApp } = await import("../app");
  app = buildApp();
  const { signSession } = await import("@/lib/auth");
  cookie = `session=${await signSession(USER, WS)}`;
  otherCookie = `session=${await signSession(OTHER_USER, OTHER_WS)}`;
  await licenseInstance();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  for (const [w, u] of [[WS, USER], [OTHER_WS, OTHER_USER]]) {
    await db.delete(s.workspaces).where(eq(s.workspaces.id, w));
    await db.delete(s.users).where(eq(s.users.id, u));
    await db.insert(s.users).values({ id: u, email: `u-${u}@test.local` });
    await db.insert(s.workspaces).values({ id: w, name: "M", slug: `m-${w}` });
    await db.insert(s.workspaceMembers).values({ workspace_id: w, user_id: u, role: "owner" });
  }
  await db.delete(s.instanceSettings).where(eq(s.instanceSettings.key, KEY));
  invalidate();
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.instanceSettings).where(eq(s.instanceSettings.key, KEY));
  for (const [w, u] of [[WS, USER], [OTHER_WS, OTHER_USER]]) {
    await db.delete(s.workspaces).where(eq(s.workspaces.id, w));
    await db.delete(s.users).where(eq(s.users.id, u));
  }
  invalidate();
  await db.$client.end();
});

const post = (body: unknown, as = cookie) =>
  app.request("/settings/credentials", { method: "POST", headers: { cookie: as, "content-type": "application/json" }, body: JSON.stringify(body) });
const page = async (as = cookie) => (await app.request("/webhooks", { headers: { cookie: as } })).text();

describe("Problem alerts card: installation fallback", () => {
  it("MQA13-B08: rejects non-http(s) and private/metadata fallback URLs, saves nothing", async () => {
    if (!TEST_DB) return;
    for (const value of ["javascript:alert(1)", "http://169.254.169.254/latest", "http://10.0.0.5/hook", "not a url"]) {
      expect((await post({ key: KEY, value })).status, value).toBe(422);
    }
    expect(await page()).toContain("not set");
  });

  it("refuses credentials in both alert addresses and masks ones saved earlier", async () => {
    if (!TEST_DB) return;
    const withPw = Object.assign(new URL("https://hooks.example.com/a"), { username: "user", password: "pw-secret" }).href;
    const save = async (url: string) => (await app.request("/settings/alert-webhook", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ url, enabled: "true" }) })).text();
    const fallback = await post({ key: KEY, value: withPw });
    expect(fallback.status).toBe(422);
    const refused = await fallback.text();
    expect(refused).toContain("without a user name or password");
    expect(refused).not.toContain("pw-secret");
    expect(await save(withPw)).toContain("Authorization header");
    const { upsertAlertWebhook, getAlertWebhook } = await import("@/lib/notifications/alert-webhook");
    await upsertAlertWebhook(WS, { url: withPw });
    expect(await save("https://***:***@hooks.example.com/a")).toContain("Alert webhook saved.");
    expect((await getAlertWebhook(WS))!.url).toBe(withPw);
    const { setConfig } = await import("@/lib/settings/config");
    await setConfig(KEY, withPw);
    const body = await page();
    expect(body).toContain("https://***:***@hooks.example.com/a");
    expect(body).not.toContain("pw-secret");
  });

  it("#147: shows every refusal in an announced error box, and success in the green one", async () => {
    if (!TEST_DB) return;
    const url = "https://hooks.example.com/a";
    const save = async (body: object) => (await app.request("/settings/alert-webhook", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) })).text();
    const withUser = Object.assign(new URL(url), { username: "user" }).href;
    for (const body of [{ url: "not a url" }, { url: "http://10.0.0.5/hook" }, { url: withUser }, { url, extra: "{" }, { url, headers: "no colon here" }]) {
      expect(await save(body), JSON.stringify(body)).toMatch(/<div class="notice notice-err" role="alert">[^<]*nothing saved\./);
    }
    expect(await save({ url })).toContain('<div class="notice notice-ok">Alert webhook saved.');
  });

  it("headers belong to one server: the alert form asks again, takes new ones, or removes the saved ones", async () => {
    if (!TEST_DB) return;
    const { getAlertWebhook } = await import("@/lib/notifications/alert-webhook");
    const save = (body: object) => app.request("/settings/alert-webhook", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
    const a = "https://hooks.example.com/a";
    const b = "https://other.example.com/a";
    await save({ url: a, headers: "X-Old: 1" });
    expect((await save({ url: `${a}/path` })).status).toBe(200);

    const refused = await save({ url: b });
    expect(refused.status).toBe(422);
    expect(refused.headers.get("HX-Retarget")).toBe("#alert-headers-error");
    expect(await refused.text()).toContain("belong to one server");
    expect(await getAlertWebhook(WS)).toMatchObject({ url: `${a}/path`, headers: { "X-Old": "1" } });

    const moved = await (await save({ url: b, headers: "X-New: 2", clear_headers: "true" })).text();
    expect(moved).toContain('name="clear_headers"');
    expect(await getAlertWebhook(WS)).toMatchObject({ url: b, headers: { "X-New": "2" } });

    expect((await save({ url: a, clear_headers: "true" })).status).toBe(200);
    expect(await getAlertWebhook(WS)).toMatchObject({ url: a, headers: {} });
  });

  it("headers belong to one server: an alert save waiting on a parallel move sees the moved row", async () => {
    if (!TEST_DB) return;
    const { upsertAlertWebhook, getAlertWebhook, saveAlertWebhook } = await import("@/lib/notifications/alert-webhook");
    const { encryptHeaderMap } = await import("@/lib/webhooks/header-map");
    await upsertAlertWebhook(WS, { url: "https://a.example.com/x", headers: { "X-Key": "for-a" } });
    let edit!: Promise<unknown>;
    await db.transaction(async (tx) => {
      await tx.update(s.alertWebhooks)
        .set({ url: "https://b.example.com/x", custom_headers_encrypted: encryptHeaderMap({ "X-Key": "for-b" }) })
        .where(eq(s.alertWebhooks.workspace_id, WS));
      edit = saveAlertWebhook(WS, { url: "https://a.example.com/y" }).catch((err: unknown) => err);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await edit).toMatchObject({ status: 422 });
    expect(await getAlertWebhook(WS)).toMatchObject({ url: "https://b.example.com/x", headers: { "X-Key": "for-b" } });
  });

  it("shows state, then edits and clears the fallback through the existing credentials route", async () => {
    if (!TEST_DB) return;
    let body = await page();
    expect(body).toContain("data-alert-fallback");
    expect(body).toContain("not set");

    expect((await post({ key: KEY, value: "https://hooks.example.com/fallback-1" })).status).toBe(200);
    body = await page();
    expect(body).toContain("set here");
    expect(body).toContain("https://hooks.example.com/fallback-1");
    expect(body).toContain("Clear fallback");

    await post({ key: KEY, value: "https://hooks.example.com/fallback-2" });
    body = await page();
    expect(body).toContain("https://hooks.example.com/fallback-2");
    expect(body).not.toContain("https://hooks.example.com/fallback-1");

    await post({ key: KEY, clear: "1" });
    body = await page();
    expect(body).not.toContain("fallback-2");
    expect(body).not.toContain("Clear fallback");
    expect(await db.query.instanceSettings.findFirst({ where: eq(s.instanceSettings.key, KEY) })).toBeUndefined();
  });

  it("hides the fallback from non-operators and refuses their writes", async () => {
    if (!TEST_DB) return;
    await post({ key: KEY, value: "https://hooks.example.com/secret-fallback" });
    const body = await page(otherCookie);
    expect(body).not.toContain("data-alert-fallback");
    expect(body).not.toContain("secret-fallback");
    expect((await post({ key: KEY, clear: "1" }, otherCookie)).status).toBe(403);
  });
});
