import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHash } from "crypto";
import { and, eq, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let auth: typeof import("./index");

const WS = "bbbbbbbb-0000-0000-0000-0000000000a1";
const USER = "bbbbbbbb-0000-0000-0000-0000000000a2";
const EMAIL = "auth-int@example.test";
const RAW_KEY = "sk_live_auth_int_key_abcdef0123456789";
const KEY_HASH = createHash("sha256").update(RAW_KEY).digest("hex");

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.JWT_EXPIRY = "7d";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  auth = await import("./index");
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.users).where(eq(s.users.id, USER));
  await db.delete(s.revokedTokens).where(eq(s.revokedTokens.jti, "auth-int-jti"));
  await db.insert(s.workspaces).values({ id: WS, name: "Auth", slug: `auth-${WS}` });
  await db.insert(s.users).values({ id: USER, email: EMAIL });
  await db.insert(s.workspaceMembers).values({ workspace_id: WS, user_id: USER });
  await db.insert(s.apiKeys).values({
    workspace_id: WS, name: "k", key_hash: KEY_HASH, key_prefix: "sk_live_auth", scopes: ["channels:read", "contacts:read"],
  });
  await licenseInstance("pro");
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.users).where(eq(s.users.id, USER));
  await db.$client.end?.();
});

const sessionReq = (token: string) =>
  new Request("http://x/api/v1/test", { headers: { cookie: `session=${token}` } });
const keyReq = (k: string) =>
  new Request("http://x/api/v1/test", { headers: { authorization: `Bearer ${k}` } });

async function authenticateFromSession(request: Request) {
  return auth.authenticateSession(request);
}

describe("authenticateSession — interactive session boundary (real Postgres)", () => {
  it("rejects a valid API key when no session cookie is present", async () => {
    if (!TEST_DB) return;
    expect(await authenticateFromSession(keyReq(RAW_KEY))).toBeNull();
  });

  it("authenticates a valid signed session", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    const ctx = await authenticateFromSession(sessionReq(token));

    expect(ctx).toMatchObject({
      userId: USER,
      workspaceId: WS,
      authMethod: "session",
      scopes: [],
    });
    expect(ctx?.sessionId).toEqual(expect.any(String));
  });

  it("authenticates from the session cookie even when a Bearer header is also present", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    const request = new Request("http://x/api/oauth/facebook", {
      headers: {
        authorization: `Bearer ${RAW_KEY}`,
        cookie: `session=${token}`,
      },
    });

    const ctx = await authenticateFromSession(request);
    expect(ctx?.authMethod).toBe("session");
    expect(ctx?.userId).toBe(USER);
    expect(ctx?.workspaceId).toBe(WS);
  });

  it("stops authenticating after the workspace membership is removed", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    await db.delete(s.workspaceMembers).where(
      and(eq(s.workspaceMembers.user_id, USER), eq(s.workspaceMembers.workspace_id, WS)),
    );
    expect(await authenticateFromSession(sessionReq(token))).toBeNull();
  });

  it("stops authenticating after the session is invalidated", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    await auth.invalidateSession(token);
    expect(await authenticateFromSession(sessionReq(token))).toBeNull();
  });
});

describe("authenticate — session (real Postgres)", () => {
  it("authenticates a valid session for an existing user", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    const ctx = await auth.authenticate(sessionReq(token));
    expect(ctx).not.toBeNull();
    expect(ctx!.userId).toBe(USER);
    expect(ctx!.workspaceId).toBe(WS);
    expect(ctx!.authMethod).toBe("session");
    expect(ctx!.scopes).toEqual([]);
  });

  it("treats a valid session as full access for registered API scopes", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    expect(await auth.authenticateWithScope(sessionReq(token), "posts:write")).not.toBeNull();
    expect(await auth.authenticateWithScope(sessionReq(token), "content:write")).not.toBeNull();
    expect(await auth.authenticateWithScope(sessionReq(token), "brands:write")).not.toBeNull();
    expect(await auth.authenticateWithScope(sessionReq(token), "media:write")).not.toBeNull();
  });

  it("returns null for a deleted user", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    await db.delete(s.users).where(eq(s.users.id, USER));
    expect(await auth.authenticate(sessionReq(token))).toBeNull();
  });

  // a session must stop authorizing once the user is no longer a member of the
  // workspace named in the token, even though the user still exists.
  it("returns null after the user's workspace membership is removed", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    expect(await auth.authenticate(sessionReq(token))).not.toBeNull();
    await db.delete(s.workspaceMembers).where(and(eq(s.workspaceMembers.user_id, USER), eq(s.workspaceMembers.workspace_id, WS)));
    expect(await auth.authenticate(sessionReq(token))).toBeNull();
  });

  it("returns null when the jti is on the denylist", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    await auth.invalidateSession(token);
    expect(await auth.authenticate(sessionReq(token))).toBeNull();
  });
});

describe("authenticate — API key (real Postgres)", () => {
  it("authenticates a valid key with its scopes", async () => {
    if (!TEST_DB) return;
    const ctx = await auth.authenticate(keyReq(RAW_KEY));
    expect(ctx).not.toBeNull();
    expect(ctx!.workspaceId).toBe(WS);
    expect(ctx!.authMethod).toBe("api_key");
    expect(ctx!.scopes).toEqual(["channels:read", "contacts:read"]);
  });

  it("requires an explicitly granted scope on a restricted key", async () => {
    if (!TEST_DB) return;
    expect(await auth.authenticateWithScope(keyReq(RAW_KEY), "channels:read")).not.toBeNull();
    await expect(auth.authenticateWithScope(keyReq(RAW_KEY), "posts:read")).rejects.toMatchObject({ status: 403, code: "insufficient_scope", message: expect.stringContaining("requires posts:read") });
  });

  it("keeps a legacy null scope list as full access", async () => {
    if (!TEST_DB) return;
    await db.update(s.apiKeys).set({ scopes: null }).where(eq(s.apiKeys.key_hash, KEY_HASH));

    const ctx = await auth.authenticate(keyReq(RAW_KEY));
    expect(ctx?.scopes).toEqual([]);
    expect(await auth.authenticateWithScope(keyReq(RAW_KEY), "posts:write")).not.toBeNull();
  });

  it("returns null for an unknown key", async () => {
    if (!TEST_DB) return;
    expect(await auth.authenticate(keyReq("sk_live_nope000000000000000000000000"))).toBeNull();
  });

  it("returns null for an expired key", async () => {
    if (!TEST_DB) return;
    await db.update(s.apiKeys).set({ expires_at: new Date("2020-01-01") }).where(eq(s.apiKeys.key_hash, KEY_HASH));
    expect(await auth.authenticate(keyReq(RAW_KEY))).toBeNull();
  });

  it("rejects a key for the wrong workspace when required", async () => {
    if (!TEST_DB) return;
    expect(await auth.authenticate(keyReq(RAW_KEY), "some-other-ws")).toBeNull();
  });
});

describe("invalidateSession (real Postgres)", () => {
  it("adds the jti to the denylist with an expiry within the token lifetime", async () => {
    if (!TEST_DB) return;
    const token = await auth.signSession(USER, WS);
    await auth.invalidateSession(token);
    const rows = await db.select().from(s.revokedTokens);
    const recent = rows.filter((r) => r.expires_at.getTime() > Date.now());
    expect(recent.length).toBeGreaterThan(0);
  });

  // logout is unauthenticated, so the caller controls the token. A token merely signed
  // with this JWT_SECRET but with a foreign issuer/audience (e.g. minted by a sibling service that
  // shares the secret) must NOT be able to push an arbitrary jti onto the denylist.
  it("ignores a token with a foreign issuer/audience (jti not denylisted)", async () => {
    if (!TEST_DB) return;
    const { SignJWT } = await import("jose");
    const secret = new TextEncoder().encode(process.env.JWT_SECRET);
    const foreign = await new SignJWT({ wid: WS })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(USER)
      .setIssuer("evil")
      .setAudience("evil")
      .setJti("foreign-jti-aud98")
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(secret);

    await auth.invalidateSession(foreign);
    const row = await db.query.revokedTokens.findFirst({ where: eq(s.revokedTokens.jti, "foreign-jti-aud98") });
    expect(row).toBeUndefined();
  });
});

describe("scoped HTTP responses", () => {
  it("returns the missing scope for every documented scoped operation", async () => {
    const { buildApp } = await import("@/server/app");
    const { openApiSpec } = await import("@/lib/api/openapi");
    const app = buildApp();
    for (const [path, methods] of Object.entries(openApiSpec.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const scope = (operation as { "x-required-scope"?: string })["x-required-scope"];
        if (!scope) continue;
        await db.update(s.apiKeys).set({ scopes: [scope === "stats:read" ? "channels:read" : "stats:read"] }).where(eq(s.apiKeys.key_hash, KEY_HASH));
        const url = path.replace(/\{[^}]+\}/g, WS);
        const response = await app.request(`/api/v1${url}`, {
          method: method.toUpperCase(), headers: { authorization: `Bearer ${RAW_KEY}` },
        });
        expect(response.status, `${method} ${path}`).toBe(403);
        expect(await response.json()).toEqual({ data: null, error: {
          code: "insufficient_scope", message: expect.stringContaining(`requires ${scope}`),
        } });
      }
    }
  });

  it("keeps missing, invalid and expired credentials at 401", async () => {
    const app = (await import("@/server/app")).buildApp();
    await db.update(s.apiKeys).set({ expires_at: new Date("2020-01-01") }).where(eq(s.apiKeys.key_hash, KEY_HASH));
    const credentials: Record<string, string>[] = [
      {}, { authorization: "Bearer sk_live_unknown" },
      { authorization: `Bearer ${RAW_KEY}` }, { cookie: "session=invalid" },
    ];
    for (const headers of credentials) {
      const response = await app.request("/api/v1/brands", { headers });
      expect(response.status).toBe(401);
      expect((await response.json()).error.code).toBe("unauthorized");
    }
  });

  it("allows matching, empty and null scopes and dashboard sessions", async () => {
    const app = (await import("@/server/app")).buildApp();
    for (const scopes of [["brands:read"], [], null]) {
      await db.update(s.apiKeys).set({ scopes }).where(eq(s.apiKeys.key_hash, KEY_HASH));
      expect((await app.request("/api/v1/brands", { headers: { authorization: `Bearer ${RAW_KEY}` } })).status).toBe(200);
    }
    const token = await auth.signSession(USER, WS);
    expect((await app.request("/api/v1/brands", { headers: { cookie: `session=${token}` } })).status).toBe(200);
  });
});

describe("API keys when the plan loses API access", () => {
  it("pauses keys with 402 and resumes the same key when PRO is active again", async () => {
    const app = (await import("@/server/app")).buildApp();
    const gate = await import("@/lib/license/gate");
    const { cronTaskList } = await import("@/lib/workers/cron");
    await db.update(s.apiKeys).set({ scopes: ["brands:read"] }).where(eq(s.apiKeys.key_hash, KEY_HASH));
    const brands = () => app.request("/api/v1/brands", { headers: { authorization: `Bearer ${RAW_KEY}` } });

    await db.delete(s.instanceLicense);
    gate.invalidateLicenseCache();
    await cronTaskList["license-refresh"]();
    const paused = await brands();
    expect(paused.status).toBe(402);
    expect((await paused.json()).error).toMatchObject({ code: "pro_required", message: expect.stringMatching(/paused/i), details: { feature: "api_access" } });
    const pausedKey = await db.query.apiKeys.findFirst({ where: eq(s.apiKeys.key_hash, KEY_HASH) });
    expect(pausedKey?.expires_at).toBeNull();
    // A refused request does not count as use (the panel would show "Used now" next to "Paused").
    await new Promise(resolve => setTimeout(resolve, 200));
    expect((await db.query.apiKeys.findFirst({ where: eq(s.apiKeys.key_hash, KEY_HASH) }))?.last_used_at).toBeNull();

    await licenseInstance("pro");
    expect((await brands()).status).toBe(200);
    await expect.poll(async () => (await db.query.apiKeys.findFirst({ where: eq(s.apiKeys.key_hash, KEY_HASH) }))?.last_used_at).toBeInstanceOf(Date);
  });
});

// A database migrated by a newer release (PostStack Cloud) carries `users.session_generation`; that release
// bumps it to end every session (password reset). Rolling back to this version must not revive them.
describe("authenticateSession — users.session_generation from a newer release (real Postgres)", () => {
  const setGeneration = (value: number) => db.execute(sql`update users set session_generation = ${value} where id = ${USER}`);

  beforeAll(async () => {
    if (!TEST_DB) return;
    await db.execute(sql`alter table users add column if not exists session_generation integer default 0 not null`);
    auth.__resetSessionGenerationSupport();
  });
  afterAll(async () => {
    if (!TEST_DB) return;
    await db.execute(sql`alter table users drop column if exists session_generation`);
    auth.__resetSessionGenerationSupport();
  });

  it("accepts a session signed at the current generation and rejects it after the generation moves on", async () => {
    if (!TEST_DB) return;
    await setGeneration(3);
    const token = await auth.signSession(USER, WS);
    expect((await authenticateFromSession(sessionReq(token)))?.userId).toBe(USER);
    await setGeneration(4);
    expect(await authenticateFromSession(sessionReq(token))).toBeNull();
    // A fresh login picks up the new generation.
    expect((await authenticateFromSession(sessionReq(await auth.signSession(USER, WS))))?.userId).toBe(USER);
  });

  it("rejects a session that carries no generation while the column exists", async () => {
    if (!TEST_DB) return;
    await db.execute(sql`alter table users drop column session_generation`);
    auth.__resetSessionGenerationSupport();
    const legacy = await auth.signSession(USER, WS);
    expect((await authenticateFromSession(sessionReq(legacy)))?.userId).toBe(USER);
    await db.execute(sql`alter table users add column session_generation integer default 0 not null`);
    auth.__resetSessionGenerationSupport();
    expect(await authenticateFromSession(sessionReq(legacy))).toBeNull();
  });
});
