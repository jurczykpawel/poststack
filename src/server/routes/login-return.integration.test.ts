import { beforeAll, beforeEach, afterAll, describe, it, expect } from "vitest";
import { eq, inArray, like } from "drizzle-orm";
import { instanceLicense, rateLimitCounters, users, workspaces, workspaceMembers } from "@/db/schema";
import type { Hono } from "hono";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

let db: typeof import("@/lib/db").db;
let app: Hono;
let auth: typeof import("@/lib/auth");
let workspaceId: string;
let userId: string;
const email = `${crypto.randomUUID()}@example.test`;
const password = "return-path-password-1";
const DEEP = "/content?status=failed&page=2";
const HOSTILE = ["https://evil.example", "//evil.example", "/\\evil.example", "/.//evil.example", "javascript:alert(1)", "/logout"];
const registered: string[] = [];
const registrationEnabled = process.env.REGISTRATION_ENABLED;

beforeAll(async () => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL!;
  process.env.ENCRYPTION_KEY = "0".repeat(64);
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  delete process.env.ALTCHA_HMAC_KEY;
  process.env.REGISTRATION_ENABLED = "true";
  ({ db } = await import("@/lib/db"));
  auth = await import("@/lib/auth");
  app = (await import("../app")).buildApp();
  const { hashPassword } = await import("@/lib/auth/password");
  const [ws] = await db.insert(workspaces).values({ name: "return", slug: `return-${crypto.randomUUID()}` }).returning();
  const [user] = await db.insert(users).values({ email, password_hash: await hashPassword(password) }).returning();
  workspaceId = ws.id;
  userId = user.id;
  await db.insert(workspaceMembers).values({ user_id: userId, workspace_id: workspaceId });
  await licenseInstance("business"); // a second workspace needs multitenancy
});

beforeEach(async () => {
  await db.delete(rateLimitCounters).where(like(rateLimitCounters.key, "rl:login:%"));
  await db.delete(rateLimitCounters).where(like(rateLimitCounters.key, "rl:register%"));
});

afterAll(async () => {
  if (registrationEnabled === undefined) delete process.env.REGISTRATION_ENABLED;
  else process.env.REGISTRATION_ENABLED = registrationEnabled;
  if (registered.length) {
    const created = await db.select({ userId: users.id, workspaceId: workspaceMembers.workspace_id }).from(users)
      .innerJoin(workspaceMembers, eq(workspaceMembers.user_id, users.id)).where(inArray(users.email, registered));
    for (const row of created) await db.delete(workspaces).where(eq(workspaces.id, row.workspaceId));
    await db.delete(users).where(inArray(users.email, registered));
  }
  await db.delete(instanceLicense);
  (await import("@/lib/license/gate")).invalidateLicenseCache();
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
  await (await import("@/lib/queue/client")).closeQueue();
  await db.$client.end();
});

const signIn = (action: string) =>
  app.request(action, { method: "POST", headers: { "content-type": "application/json", "HX-Request": "true" }, body: JSON.stringify({ email, password }) });
const sessionHeader = async () => ({ cookie: `session=${await auth.signSession(userId, workspaceId)}` });
const formAction = (body: string) => body.match(/hx-post="([^"]+)"/)![1].replaceAll("&amp;", "&");
const linkHref = (body: string, label: string) => body.match(new RegExp(`<a href="([^"]+)">${label}</a>`))![1].replaceAll("&amp;", "&");
const page = async (path: string) => (await app.request(path)).text();
const register = (action: string, address = `${crypto.randomUUID()}@example.test`) => {
  registered.push(address);
  return app.request(action, { method: "POST", headers: { "content-type": "application/json", "HX-Request": "true" }, body: JSON.stringify({ email: address, password }) });
};

describe("return path after sign-in", () => {
  it("carries a deep link through the sign-in form", async () => {
    const gate = await app.request(DEEP);
    expect(gate.headers.get("location")).toBe(`/login?next=${encodeURIComponent(DEEP)}`);
    const body = await (await app.request(gate.headers.get("location")!)).text();
    expect(body).toContain("Sign in to your account");
    const action = formAction(body);
    expect(action).toBe(`/login?next=${encodeURIComponent(DEEP)}`);
    expect((await signIn(action)).headers.get("HX-Redirect")).toBe(DEEP);
  });

  it.each(HOSTILE)(
    "lands in the inbox for %j",
    async (next) => {
      const query = `?next=${encodeURIComponent(next)}`;
      expect(formAction(await (await app.request(`/login${query}`)).text())).toBe("/login");
      expect((await signIn(`/login${query}`)).headers.get("HX-Redirect")).toBe("/inbox");
      const signedIn = await app.request(`/login${query}`, { headers: await sessionHeader() });
      expect(signedIn.headers.get("location")).toBe("/inbox");
    },
  );

  it("keeps the connect-an-app subtitle for the consent screen only", async () => {
    const body = await (await app.request(`/login?next=${encodeURIComponent("/oauth/authorize?client_id=x")}`)).text();
    expect(body).toContain("Sign in to connect an app");
    expect(formAction(body)).toBe(`/login?next=${encodeURIComponent("/oauth/authorize?client_id=x")}`);
  });

  it.each(["/login", "/register"])("sends a signed-in visitor of %s to the panel", async (path) => {
    const headers = await sessionHeader();
    const plain = await app.request(path, { headers });
    expect(plain.status).toBe(302);
    expect(plain.headers.get("location")).toBe("/inbox");
    expect(plain.headers.get("Cache-Control")).toBe("private, no-store");
    const deep = await app.request(`${path}?next=${encodeURIComponent(DEEP)}`, { headers });
    expect(deep.headers.get("location")).toBe(DEEP);
  });

  it.each(["/login", "/register"])("shows the %s form for an unusable session", async (path) => {
    const retired = await sessionHeader();
    await auth.invalidateSession(retired.cookie.slice("session=".length));
    for (const headers of [retired, { cookie: "session=garbage" }, {}]) {
      const res = await app.request(path, { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await res.text()).toContain('name="password"');
    }
  });

  it("uses plain /login for HTMX requests and writes", async () => {
    const hx = await app.request(DEEP, { headers: { "HX-Request": "true" } });
    expect(hx.headers.get("HX-Redirect")).toBe("/login");
    const write = await app.request("/sources", { method: "POST" });
    expect(write.headers.get("location")).toBe("/login");
  });
});

describe("return path through registration", () => {
  it.each([DEEP, "/oauth/authorize?client_id=x&state=a%2Bb"])("carries %s from sign-in to the new account", async (next) => {
    const query = `?next=${encodeURIComponent(next)}`;
    const createOne = linkHref(await page(`/login${query}`), "Create one");
    expect(createOne).toBe(`/register${query}`);
    const form = await page(createOne);
    expect(linkHref(form, "Sign in")).toBe(`/login${query}`);
    const action = formAction(form);
    expect(action).toBe(`/register${query}`);
    const res = await register(action);
    expect(res.headers.get("HX-Redirect")).toBe(next);
    expect(res.headers.get("set-cookie")).toMatch(/session=[^;]+/);
  });

  it.each([undefined, ...HOSTILE])("uses plain links and the inbox for %j", async (next) => {
    const query = next === undefined ? "" : `?next=${encodeURIComponent(next)}`;
    expect(linkHref(await page(`/login${query}`), "Create one")).toBe("/register");
    const form = await page(`/register${query}`);
    expect(formAction(form)).toBe("/register");
    expect(linkHref(form, "Sign in")).toBe("/login");
    expect((await register(`/register${query}`)).headers.get("HX-Redirect")).toBe("/inbox");
  });

  it("shows the error of a refused registration without leaving the form", async () => {
    const res = await register(`/register?next=${encodeURIComponent(DEEP)}`, "not-an-address");
    expect(res.headers.get("HX-Redirect")).toBeNull();
    expect(await res.text()).toContain("Enter a valid email address");
  });
});
