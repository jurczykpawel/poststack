import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { apiKeys, brands, content, media, users, workspaces, workspaceMembers } from "@/db/schema";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";
import type { Hono } from "hono";

let db: typeof import("@/lib/db").db;
let app: Hono;
let auth: typeof import("@/lib/auth");
let endpoints: typeof import("@/lib/webhooks/endpoints");
let cookie: string;
let key: string;
let own: string;
let other: string;
let ownContent: string;
let otherContent: string;
let secret: string;
const userIds: string[] = [];
const paths = ["/overview", "/inbox", "/channels", "/channels/pick/linkedin", "/content", "/brands", "/compose", "/queue", "/contacts", "/rules", "/sequences", "/approvals", "/sources", "/activity", "/engagement", "/insights", "/settings/api-keys", "/settings/ai", "/nav/counts", "/webhooks", "/webhooks/outbound"];

beforeAll(async () => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL!;
  process.env.ENCRYPTION_KEY = "0".repeat(64);
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  ({ db } = await import("@/lib/db"));
  auth = await import("@/lib/auth");
  endpoints = await import("@/lib/webhooks/endpoints");
  app = (await import("../app")).buildApp();
  await licenseInstance("pro");
  for (const name of ["session-first", "session-second"]) {
    const [ws] = await db.insert(workspaces).values({ name, slug: `${name}-${crypto.randomUUID()}` }).returning();
    const [user] = await db.insert(users).values({ email: `${crypto.randomUUID()}@example.test` }).returning();
    userIds.push(user.id);
    await db.insert(workspaceMembers).values({ user_id: user.id, workspace_id: ws.id });
    const [item] = await db.insert(content).values({ workspace_id: ws.id, title: name, script: `${name} private script` }).returning();
    await db.insert(brands).values({ workspace_id: ws.id, key: name, name });
    if (!own) {
      own = ws.id;
      ownContent = item.id;
      cookie = `session=${await auth.signSession(user.id, own)}`;
    } else {
      other = ws.id;
      otherContent = item.id;
      const generated = auth.generateApiKey();
      key = generated.plaintext;
      await db.insert(apiKeys).values({ workspace_id: other, name, key_hash: generated.hash, key_prefix: generated.prefix, scopes: ["brands:read"] });
    }
  }
  secret = (await endpoints.createEndpoint(own, { url: "https://hooks.example.test/first" })).secret;
  await endpoints.createEndpoint(other, { url: "https://hooks.example.test/second" });
});

afterAll(async () => {
  await (await import("@/lib/realtime/hub")).stopRealtimeListener();
  await (await import("@/lib/queue/client")).closeQueue();
  await db.delete(workspaces).where(inArray(workspaces.id, [own, other]));
  await db.delete(users).where(inArray(users.id, userIds));
  await db.$client.end();
});

describe("dashboard session requests", () => {
  it.each(paths.flatMap(path => [false, true].map(hx => ({ path, hx }))))("requires session-only headers on $path (hx=$hx)", async ({ path, hx }) => {
    const res = await app.request(path, { headers: { cookie, Authorization: `Bearer ${key}`, ...(hx ? { "HX-Request": "true" } : {}) } });
    expect(hx ? res.headers.get("HX-Redirect") : res.headers.get("location")).toBe(hx ? "/login" : `/login?next=${encodeURIComponent(path)}`);
    expect(await res.text()).not.toContain("session-second");
  });

  it("requires session-only headers for content details and form actions", async () => {
    for (const path of [`/content/${otherContent}`, `/content/${ownContent}`]) {
      const res = await app.request(path, { headers: { cookie, Authorization: `Bearer ${key}`, "HX-Request": "true" } });
      expect(res.headers.get("HX-Redirect")).toBe("/login");
      expect(await res.text()).not.toContain("private script");
    }
    const res = await app.request("/sources", { method: "POST", headers: { cookie, Authorization: `Bearer ${key}`, "HX-Request": "true", "content-type": "application/json" }, body: JSON.stringify({ name: "unused", type: "manual" }) });
    expect(res.headers.get("HX-Redirect")).toBe("/login");
  });

  it("retains scoped REST responses and requires a cookie for pages and streams", async () => {
    const headers = { Authorization: `Bearer ${key}` };
    expect((await app.request(`/api/v1/content/${otherContent}`, { headers })).status).toBe(403);
    expect((await app.request("/api/v1/webhooks", { headers })).status).toBe(403);
    expect((await app.request("/api/v1/brands", { headers })).status).toBe(200);
    expect((await app.request("/content", { headers })).headers.get("location")).toBe("/login?next=%2Fcontent");
    const stream = await app.request("/events/stream", { headers });
    await stream.body?.cancel();
    expect(stream.status).toBe(401);
    const mixed = await app.request("/events/stream", { headers: { ...headers, cookie } });
    await mixed.body?.cancel();
    expect(mixed.status).toBe(401);
    expect((await app.request("/", { headers })).status).toBe(200);
    expect((await app.request("/", { headers: { ...headers, cookie } })).status).toBe(200);
  });

  it("keeps routine endpoint HTML masked across repeated reads", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await app.request("/webhooks/outbound", { headers: { cookie, "HX-Request": "true" } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain(secret);
      expect(html).not.toContain('x-ref="sec"');
    }
  });

  it.each([false, true])("accepts unknown activity platform filters (hx=%s)", async hx => {
    const res = await app.request("/activity?source=webhooks&platform=unknown-platform", { headers: { cookie, ...(hx ? { "HX-Request": "true" } : {}) } });
    expect(res.status).toBe(200);
  });

  it.each(["/content", "/brands", "/settings/api-keys", "/webhooks/outbound", "/activity", "/engagement", "/insights"])("does not store dashboard responses at %s", async path => {
    const res = await app.request(path, { headers: { cookie, "HX-Request": "true" } });
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("clears browser data through both logout endpoints and retires the old session", async () => {
    for (const path of ["/logout", "/api/auth/logout"]) {
      const freshCookie = `session=${await auth.signSession(userIds[0], own)}`;
      const res = await app.request(path, { method: "POST", headers: { cookie: freshCookie } });
      expect(res.headers.get("Clear-Site-Data")).toBe('"cache", "storage"');
      expect((await app.request("/content", { headers: { cookie: freshCookie } })).headers.get("location")).toBe("/login?next=%2Fcontent");
    }
  });

  it.each(["/logout", "/api/auth/logout"])("keeps the session when %s receives a different site", async path => {
    const sites: Record<string, string>[] = [{ "sec-fetch-site": "cross-site" }, { origin: "https://other.example.test" }];
    for (const headers of sites) {
      const freshCookie = `session=${await auth.signSession(userIds[0], own)}`;
      for (const withCookie of [false, true]) {
        const res = await app.request(path, { method: "POST", headers: { ...headers, ...(withCookie ? { cookie: freshCookie } : {}) } });
        expect(res.status).toBe(403);
        expect(res.headers.get("set-cookie")).toBeNull();
        expect(res.headers.get("Clear-Site-Data")).toBeNull();
      }
      expect(await auth.authenticateDashboard(new Request("http://localhost/content", { headers: { cookie: freshCookie } }))).not.toBeNull();
    }
  });
});

describe("a page rendered for another account", () => {
  const sessionFor = async (user: string, ws: string) => `session=${await auth.signSession(user, ws)}`;
  const pageAccount = () => `${userIds[0]}.${own}`;
  const rows = async () => ({
    brands: (await db.select().from(brands).where(inArray(brands.workspace_id, [own, other]))).length,
    content: (await db.select().from(content).where(inArray(content.workspace_id, [own, other]))).length,
    media: (await db.select().from(media).where(inArray(media.workspace_id, [own, other]))).length,
    names: (await db.select().from(workspaces).where(inArray(workspaces.id, [own, other]))).map(w => w.name).sort(),
  });
  const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
  const urlencoded = { "content-type": "application/x-www-form-urlencoded" };
  const composed = JSON.stringify({ brand: "session-first", title: "Stale post", mediaUrl: "", baseDescription: "Body", posts: [], publish: { mode: "draft" } });
  const writes: Array<[string, string, string, () => RequestInit]> = [
    ["htmx form", "header", "/brands", () => ({ method: "POST", headers: { ...urlencoded, "HX-Request": "true" }, body: form({ key: "stale-htmx", name: "Stale htmx" }) })],
    ["json-enc form", "header", "/settings/workspace", () => ({ method: "POST", headers: { "content-type": "application/json", "HX-Request": "true" }, body: JSON.stringify({ name: "Stale name" }) })],
    ["htmx delete", "header", "/brands/session-first/delete", () => ({ method: "POST", headers: { "HX-Request": "true" } })],
    ["plain form", "query", "/compose", () => ({ method: "POST", headers: urlencoded, body: form({ payload: composed }) })],
    ["fetch upload", "header", "/api/v1/media", () => ({ method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) })],
    ["connect start", "query", "/api/oauth/facebook", () => ({ method: "GET" })],
    ["connect start (generic)", "query", "/api/oauth/connect/x", () => ({ method: "GET" })],
    ["account check", "header", "/session/check", () => ({ method: "POST" })],
  ];
  const send = (path: string, via: string, init: RequestInit, cookieHeader: string, value: string) =>
    app.request(via === "query" ? `${path}?ps_account=${value}` : path, {
      ...init, headers: { ...(init.headers as Record<string, string>), cookie: cookieHeader, ...(via === "header" ? { "X-PS-Account": value } : {}) },
    });

  it.each(writes)("writes nothing for %s", async (_name, via, path, init) => {
    const before = await rows();
    const res = await send(path, via, init(), await sessionFor(userIds[1], other), pageAccount());
    expect(res.status).toBe(409);
    expect(res.headers.get("X-PS-Account-Changed")).toBe("1");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain("A different account is now signed in");
    expect(await rows()).toEqual(before);
  });

  it.each(writes.filter(([, via]) => via === "header"))("reports the ended session and writes nothing for %s", async (_name, _via, path, init) => {
    const before = await rows();
    const res = await send(path, "header", init(), "", pageAccount());
    expect(res.status).toBe(401);
    expect(res.headers.get("X-PS-Session-Expired")).toBe("1");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await rows()).toEqual(before);
  });

  it("refuses the same user signed in to another workspace", async () => {
    await db.insert(workspaceMembers).values({ user_id: userIds[0], workspace_id: other });
    try {
      const before = await rows();
      const res = await send("/brands", "header", writes[0][3](), await sessionFor(userIds[0], other), pageAccount());
      expect(res.status).toBe(409);
      expect(await rows()).toEqual(before);
    } finally {
      await db.delete(workspaceMembers).where(and(eq(workspaceMembers.user_id, userIds[0]), eq(workspaceMembers.workspace_id, other)));
    }
  });

  it("saves after the same account signs in again, and without the page value", async () => {
    for (const headers of [{ "X-PS-Account": pageAccount() }, {}] as Record<string, string>[]) {
      const before = await rows();
      const res = await app.request("/brands", { method: "POST", headers: { ...urlencoded, ...headers, "HX-Request": "true", cookie: await sessionFor(userIds[0], own) }, body: form({ key: `again-${crypto.randomUUID()}`, name: "Again" }) });
      expect(res.status).toBeLessThan(300);
      expect((await rows()).brands).toBe(before.brands + 1);
      const posted = await app.request("X-PS-Account" in headers ? `/compose?ps_account=${pageAccount()}` : "/compose", { method: "POST", headers: { ...urlencoded, cookie: await sessionFor(userIds[0], own) }, body: form({ payload: composed }) });
      expect(posted.status).toBe(303);
      expect((await rows()).content).toBe(before.content + 1);
    }
  });

  it("leaves API keys and sign out unchanged", async () => {
    const res = await app.request("/api/v1/brands", { headers: { Authorization: `Bearer ${key}`, "X-PS-Account": pageAccount() } });
    expect(res.status).toBe(200);
    const denied = await app.request("/api/v1/brands", { method: "POST", headers: { Authorization: `Bearer ${key}`, "X-PS-Account": pageAccount(), "content-type": "application/json" }, body: "{}" });
    expect(denied.headers.get("X-PS-Account-Changed")).toBeNull();
    for (const path of ["/logout", "/api/auth/logout"]) {
      const out = await app.request(path, { method: "POST", headers: { cookie: await sessionFor(userIds[1], other), "X-PS-Account": pageAccount() } });
      expect(out.headers.get("Clear-Site-Data")).toBe('"cache", "storage"');
    }
  });

  const read = (path: string, headers: Record<string, string>) => app.request(path, { headers: { "HX-Request": "true", ...headers } });

  it.each(["/content", "/inbox/list", "/nav/counts", "/api/v1/media"])("reads nothing of the other account from %s", async path => {
    const same = await read(path, { cookie: await sessionFor(userIds[0], own), "X-PS-Account": pageAccount() });
    expect(same.status).toBe(200);
    const res = await read(path, { cookie: await sessionFor(userIds[1], other), "X-PS-Account": pageAccount() });
    expect(res.status).toBe(409);
    expect(res.headers.get("X-PS-Account-Changed")).toBe("1");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
    const body = await res.text();
    expect(body).not.toContain("session-second");
    expect(JSON.parse(body).error.message).toBe("A different account is now signed in in this browser.");
  });

  it("leaves navigations and reads after the session ended as they were", async () => {
    const cookie = await sessionFor(userIds[1], other);
    for (const path of ["/content", `/content?ps_account=${pageAccount()}`]) {
      const res = await app.request(path, { headers: { cookie } });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("session-second");
    }
    const ended = await read("/content", { "X-PS-Account": pageAccount() });
    expect(ended.headers.get("HX-Redirect")).toBe("/login");
    expect(ended.headers.get("X-PS-Session-Expired")).toBeNull();
  });

  it("states the account each dashboard page was rendered for", async () => {
    const res = await app.request("/brands", { headers: { cookie: await sessionFor(userIds[0], own) } });
    expect(await res.text()).toContain(`<meta name="ps-account" content="${pageAccount()}"`);
  });

  it.each<[string, () => string, number, number]>([
    ["an unknown address", () => "/no-such-page", 0, 404],
    ["a panel route", () => `/queue/${otherContent}`, 0, 404],
    ["a refused page", () => "/settings/integrations/meta", 1, 403],
  ])("states the account on the error page for %s", async (_name, path, user, status) => {
    const ws = [own, other][user];
    const res = await app.request(path(), { headers: { cookie: await sessionFor(userIds[user], ws) } });
    expect(res.status).toBe(status);
    expect(await res.text()).toContain(`<meta name="ps-account" content="${userIds[user]}.${ws}"`);
  });

  it("serves a brand preview only to the account its page was rendered for", async () => {
    await db.insert(brands).values([own, other].map(workspace_id => ({ workspace_id, key: "shared-preview", name: "Shared preview" })));
    const cookie = await sessionFor(userIds[0], own);
    const page = await (await app.request("/brands", { headers: { cookie } })).text();
    const [src, base] = ["src", "data-base"].map(attr =>
      page.match(new RegExp(` ${attr}="(/brands/shared-preview/story-preview[^"]*)"`))![1].replaceAll("&amp;", "&"));
    for (const url of [src, `${base}phone`]) {
      expect(new URL(url, "http://localhost").searchParams.get("ps_account")).toBe(pageAccount());
      const same = await app.request(url, { headers: { cookie } });
      expect(same.status).toBe(200);
      expect(same.headers.get("content-type")).toBe("image/jpeg");
      const changed = await app.request(url, { headers: { cookie: await sessionFor(userIds[1], other) } });
      expect(changed.status).toBe(409);
      expect(await changed.text()).toBe("");
    }
    expect((await app.request("/brands/shared-preview/story-preview", { headers: { cookie } })).status).toBe(200);
  });
});
