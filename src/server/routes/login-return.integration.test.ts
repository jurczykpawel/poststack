import { beforeAll, beforeEach, afterAll, describe, it, expect } from "vitest";
import { eq, like } from "drizzle-orm";
import { rateLimitCounters, users, workspaces, workspaceMembers } from "@/db/schema";
import type { Hono } from "hono";

let db: typeof import("@/lib/db").db;
let app: Hono;
let auth: typeof import("@/lib/auth");
let workspaceId: string;
let userId: string;
const email = `${crypto.randomUUID()}@example.test`;
const password = "return-path-password-1";
const DEEP = "/content?status=failed&page=2";

beforeAll(async () => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL!;
  process.env.ENCRYPTION_KEY = "0".repeat(64);
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  delete process.env.ALTCHA_HMAC_KEY;
  ({ db } = await import("@/lib/db"));
  auth = await import("@/lib/auth");
  app = (await import("../app")).buildApp();
  const { hashPassword } = await import("@/lib/auth/password");
  const [ws] = await db.insert(workspaces).values({ name: "return", slug: `return-${crypto.randomUUID()}` }).returning();
  const [user] = await db.insert(users).values({ email, password_hash: await hashPassword(password) }).returning();
  workspaceId = ws.id;
  userId = user.id;
  await db.insert(workspaceMembers).values({ user_id: userId, workspace_id: workspaceId });
});

beforeEach(async () => {
  await db.delete(rateLimitCounters).where(like(rateLimitCounters.key, "rl:login:%"));
});

afterAll(async () => {
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await db.delete(users).where(eq(users.id, userId));
  await (await import("@/lib/queue/client")).closeQueue();
  await db.$client.end();
});

const signIn = (action: string) =>
  app.request(action, { method: "POST", headers: { "content-type": "application/json", "HX-Request": "true" }, body: JSON.stringify({ email, password }) });
const sessionHeader = async () => ({ cookie: `session=${await auth.signSession(userId, workspaceId)}` });
const formAction = (body: string) => body.match(/hx-post="([^"]+)"/)![1].replaceAll("&amp;", "&");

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

  it.each(["https://evil.example", "//evil.example", "/\\evil.example", "/.//evil.example", "javascript:alert(1)", "/logout"])(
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
