import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { SessionAuthContext } from "@/lib/auth";
import tiktokDocs from "../../../tests/fixtures/provider-docs/tiktok.json";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let connect: typeof import("./connect");
let generateOAuthState: typeof import("./state").generateOAuthState;
let pkceCookie: typeof import("./state").pkceCookie;
let createPkcePair: typeof import("./authorize").createPkcePair;
let decryptTokens: typeof import("@/lib/crypto").decryptTokens;
let gate: typeof import("@/lib/license/gate");
let licenseInstance: typeof import("@/lib/license/__fixtures__/license-instance").licenseInstance;

const WS = "eeee0000-0000-0000-0000-00000000ee01";
const AUTH: SessionAuthContext = {
  userId: "eeee0000-0000-0000-0000-00000000ee02",
  workspaceId: WS,
  sessionId: "oauth-connect-session",
  authMethod: "session",
  scopes: [],
};
const realFetch = globalThis.fetch;

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.OAUTH_CALLBACK_ORIGINS = "tiktok=https://old.example";
  process.env.TIKTOK_CLIENT_KEY = "tt-key";
  process.env.TIKTOK_CLIENT_SECRET = "tt-secret";
  process.env.LINKEDIN_CLIENT_ID = "li-id";
  process.env.LINKEDIN_CLIENT_SECRET = "li-secret";
  process.env.THREADS_CLIENT_ID = "th-id";
  process.env.THREADS_CLIENT_SECRET = "th-secret";
  process.env.X_CLIENT_ID = "x-id";
  process.env.X_CLIENT_SECRET = "x-secret";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  connect = await import("./connect");
  ({ generateOAuthState, pkceCookie } = await import("./state"));
  ({ createPkcePair } = await import("./authorize"));
  ({ decryptTokens } = await import("@/lib/crypto"));
  gate = await import("@/lib/license/gate");
  ({ licenseInstance } = await import("@/lib/license/__fixtures__/license-instance"));
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "OA", slug: `oa-${WS}` });
  await db.delete(s.instanceLicense);
  gate.invalidateLicenseCache();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.instanceLicense);
  gate.invalidateLicenseCache();
  await db.$client.end();
});

// Stub the TikTok token endpoint + the provider healthCheck (userinfo) network calls.
function mockTikTok(accountId = "tt-account-1") {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/oauth/token")) {
      return Response.json({ access_token: "AT", refresh_token: "RT", expires_in: 86400 });
    }
    // TikTok healthCheck → user info
    if (url.includes("/user/info") || url.includes("user.info")) {
      return Response.json({ ...tiktokDocs.userInfo.ok.body, data: { user: { open_id: accountId, display_name: "My TikTok", avatar_url: "https://x/y.jpg" } } });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

describe("completePublishOAuth (real Postgres)", () => {
  it("verifies state, exchanges the code, resolves the account, and upserts an oauth channel", async () => {
    if (!TEST_DB) return;
    await licenseInstance("pro"); // a non-Meta channel needs non_meta_channels
    mockTikTok("tt-acc-1");
    const { state, setCookie } = generateOAuthState(AUTH, "connect:tiktok");
    const cookieHeader = setCookie.split(";")[0]!; // "rs_oauth_state=<value>"

    const r = await connect.completePublishOAuth({
      platform: "tiktok",
      code: "AUTHCODE",
      state,
      cookieHeader,
      redirectUri: "https://app/cb",
      auth: AUTH,
    });

    expect(r.accountId).toBe("tt-acc-1");
    const ch = await db.query.channels.findFirst({ where: eq(s.channels.id, r.channelId) });
    expect(ch!.workspace_id).toBe(WS);
    expect(ch!.platform).toBe("tiktok");
    expect(ch!.platform_id).toBe("tt-acc-1");
    expect(ch!.connection_mode).toBe("oauth");
    // token was encrypted at rest, and round-trips back to what the exchange returned
    expect(decryptTokens(ch!.token_encrypted!).access_token).toBe("AT");
    // and the cookies to clear are returned
    expect(r.clearCookies.some((c) => c.startsWith("rs_oauth_state="))).toBe(true);
  });

  it.each(["tiktok", "linkedin", "x", "threads"])("reconnects %s into the same channel", async (platform) => {
    if (!TEST_DB) return;
    await licenseInstance("pro");
    const storedPlatform = platform === "x" ? "twitter" : platform;
    const id = await seedChannel(storedPlatform, "g9-account", "needs_reauth");
    await db.update(s.channels).set({ needs_reauth_reason: "expired" }).where(eq(s.channels.id, id));
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/userinfo")) return Response.json({ sub: "g9-account", name: "LinkedIn account" });
      if (url.includes("/user/info")) return Response.json({ ...tiktokDocs.userInfo.ok.body, data: { user: { open_id: "g9-account", display_name: "TikTok account" } } });
      if (url.includes("/users/me")) return Response.json({ data: { id: "g9-account", username: "x-account" } });
      if (url.includes("/v1.0/me")) return Response.json({ id: "g9-account", username: "threads-account" });
      return Response.json({ access_token: "NEW", refresh_token: "RT", expires_in: 86400 });
    }) as typeof fetch;
    const { state, setCookie } = generateOAuthState(AUTH, `connect:${platform}`);
    const { verifier } = createPkcePair();
    const r = await connect.completePublishOAuth({
      platform, code: "C", state,
      cookieHeader: `${setCookie.split(";")[0]}; ${pkceCookie(verifier).split(";")[0]}`,
      redirectUri: "https://app/cb", auth: AUTH,
    });
    expect(r.channelId).toBe(id);
    const rows = await db.query.channels.findMany({ where: eq(s.channels.workspace_id, WS) });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, platform: storedPlatform, platform_id: "g9-account", status: "active", needs_reauth_reason: null });
    expect(decryptTokens(rows[0]!.token_encrypted).access_token).toBe("NEW");
  });

  it("rejects a mismatched state (CSRF) before any token exchange", async () => {
    if (!TEST_DB) return;
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    await expect(
      connect.completePublishOAuth({
        platform: "tiktok",
        code: "AUTHCODE",
        state: "GOOD",
        cookieHeader: "rs_oauth_state=DIFFERENT",
        redirectUri: "https://app/cb",
        auth: AUTH,
      }),
    ).rejects.toThrow(/Invalid OAuth state/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("requires the PKCE verifier cookie for a PKCE provider (X)", async () => {
    if (!TEST_DB) return;
    const { state, setCookie } = generateOAuthState(AUTH, "connect:twitter");
    const stateCookie = setCookie.split(";")[0]!;
    // state present but PKCE cookie missing → reject before exchange
    await expect(
      connect.completePublishOAuth({
        platform: "twitter",
        code: "C",
        state,
        cookieHeader: stateCookie,
        redirectUri: "https://app/cb",
        auth: AUTH,
      }),
    ).rejects.toThrow(/PKCE/);
  });

  it("sends the PKCE verifier to the token endpoint when present", async () => {
    if (!TEST_DB) return;
    const bodies: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2/token")) {
        bodies.push(String(init?.body));
        return Response.json({ access_token: "AT", expires_in: 7200 });
      }
      if (url.includes("users/me") || url.includes("/2/users")) {
        return Response.json({ data: { id: "x-acc-1", name: "X User", username: "xuser" } });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    await licenseInstance("pro");
    const { state, setCookie } = generateOAuthState(AUTH, "connect:twitter");
    const { verifier } = createPkcePair();
    const cookieHeader = `${setCookie.split(";")[0]}; ${pkceCookie(verifier).split(";")[0]}`;

    const r = await connect.completePublishOAuth({
      platform: "twitter",
      code: "C",
      state,
      cookieHeader,
      redirectUri: "https://app/cb",
      auth: AUTH,
    });
    expect(r.accountId).toBe("x-acc-1");
    expect(new URLSearchParams(bodies[0]!).get("code_verifier")).toBe(verifier);
  });

  // The generic connect URL is keyed by PROVIDER id (/connect/x), but a channel's `platform` column is
  // the RS platform value "twitter" — the enum has no "x". completePublishOAuth must map the connect id
  // to the platform, else the channel upsert fails ("invalid input value for enum platform: 'x'").
  it("connecting via provider id 'x' stores the channel under platform 'twitter'", async () => {
    if (!TEST_DB) return;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2/token")) return Response.json({ access_token: "AT", expires_in: 7200 });
      if (url.includes("users/me") || url.includes("/2/users")) return Response.json({ data: { id: "x-acc-2", username: "xuser2" } });
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    await licenseInstance("pro");
    const { state, setCookie } = generateOAuthState(AUTH, "connect:x");
    const { verifier } = createPkcePair();
    const cookieHeader = `${setCookie.split(";")[0]}; ${pkceCookie(verifier).split(";")[0]}`;

    const r = await connect.completePublishOAuth({
      platform: "x", // ← the provider id, as the /connect/x URL passes it
      code: "C",
      state,
      cookieHeader,
      redirectUri: "https://app/cb",
      auth: AUTH,
    });
    const ch = await db.query.channels.findFirst({ where: eq(s.channels.id, r.channelId) });
    expect(ch!.platform).toBe("twitter"); // stored under the RS platform, not "x"
    expect(ch!.platform_id).toBe("x-acc-2");
  });

  // SEEDCH1 self-cleanup: reconnecting mints a new API-id-keyed row; the old handle-keyed row it
  // supersedes (flagged needs_reauth) should be soft-deleted automatically, so no orphan lingers.
  function mockX(id: string, username: string) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("oauth2/token")) return Response.json({ access_token: "AT", expires_in: 7200 });
      if (url.includes("users/me") || url.includes("/2/users")) return Response.json({ data: { id, username } });
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
  }
  async function seedChannel(platform: string, platform_id: string, status: string) {
    const [row] = await db
      .insert(s.channels)
      .values({ workspace_id: WS, platform: platform as never, platform_id, status: status as never, token_encrypted: "x", webhook_secret: "x" })
      .returning();
    return row!.id;
  }
  async function connectX(handleUsername: string, numericId: string) {
    const { state, setCookie } = generateOAuthState(AUTH, "connect:twitter");
    const { verifier } = createPkcePair();
    const cookieHeader = `${setCookie.split(";")[0]}; ${pkceCookie(verifier).split(";")[0]}`;
    mockX(numericId, handleUsername);
    return connect.completePublishOAuth({ platform: "twitter", code: "C", state, cookieHeader, redirectUri: "https://app/cb", auth: AUTH });
  }

  it("soft-deletes a needs_reauth handle-orphan for the same account on reconnect", async () => {
    if (!TEST_DB) return;
    await licenseInstance("pro");
    const orphan = await seedChannel("twitter", "oldhandle", "needs_reauth");
    const r = await connectX("oldhandle", "55501");
    const newCh = await db.query.channels.findFirst({ where: eq(s.channels.id, r.channelId) });
    expect(newCh!.platform_id).toBe("55501");
    expect(newCh!.deleted_at).toBeNull();
    const orphaned = await db.query.channels.findFirst({ where: eq(s.channels.id, orphan) });
    expect(orphaned!.deleted_at).not.toBeNull(); // swept
  });

  it("leaves a needs_reauth sibling with a DIFFERENT handle untouched", async () => {
    if (!TEST_DB) return;
    await licenseInstance("pro");
    const other = await seedChannel("twitter", "differenthandle", "needs_reauth");
    await connectX("oldhandle", "55502");
    const still = await db.query.channels.findFirst({ where: eq(s.channels.id, other) });
    expect(still!.deleted_at).toBeNull(); // not this account — kept
  });

  it("never touches an ACTIVE sibling even with a matching handle", async () => {
    if (!TEST_DB) return;
    await licenseInstance("pro");
    const active = await seedChannel("twitter", "oldhandle", "active");
    await connectX("oldhandle", "55503");
    const still = await db.query.channels.findFirst({ where: eq(s.channels.id, active) });
    expect(still!.deleted_at).toBeNull(); // only needs_reauth rows are swept
  });

  it("softDeleteReauthOrphans sweeps a youtube @handle orphan (used by the YouTube callback)", async () => {
    if (!TEST_DB) return;
    const orphan = await seedChannel("youtube", "@tipstack-ai", "needs_reauth");
    const keep = await seedChannel("youtube", "UCrealchannelid00000000", "active");
    await db.update(s.channels).set({ google_account_id: "account-1" }).where(eq(s.channels.id, orphan));
    const n = await connect.softDeleteReauthOrphans(WS, "youtube" as never, "@tipstack-ai", keep);
    expect(n).toBe(1);
    const swept = await db.query.channels.findFirst({ where: eq(s.channels.id, orphan) });
    expect(swept).toMatchObject({ token_encrypted: "", google_account_id: null });
    expect(swept!.deleted_at).not.toBeNull();
    expect((await db.query.channels.findFirst({ where: eq(s.channels.id, keep) }))!.deleted_at).toBeNull();
  });

  it("gates a non-Meta channel behind PRO on a free instance (ProRequiredError → 402)", async () => {
    if (!TEST_DB) return;
    mockTikTok("tt-acc-free");
    const { state, setCookie } = generateOAuthState(AUTH, "connect:tiktok");
    const cookieHeader = setCookie.split(";")[0]!;
    await expect(
      connect.completePublishOAuth({
        platform: "tiktok",
        code: "AUTHCODE",
        state,
        cookieHeader,
        redirectUri: "https://app/cb",
        auth: AUTH,
      }),
    ).rejects.toMatchObject({ feature: "non_meta_channels" });
    // nothing was connected
    const chans = await db.query.channels.findMany({ where: eq(s.channels.workspace_id, WS) });
    expect(chans).toHaveLength(0);
  });
});

describe("LinkedIn member grants", () => {
  it.each(["paused", "needs_reauth"] as const)("preserves the %s Page during profile authorization", async status => {
    await licenseInstance("pro");
    const { encryptTokens } = await import("@/lib/crypto");
    const { runHealthCheck } = await import("@/lib/channels/service");
    const { sql } = await import("drizzle-orm");
    const platform = "linkedin";
    const redirectUri = "https://app/cb";
    const start = () => connect.startPublishOAuth(platform, redirectUri, AUTH);
    const pending = status === "needs_reauth" ? await start() : null;
    const token = encryptTokens({ access_token: "old-page" });
    const [page] = await db.insert(s.channels).values({
      workspace_id: WS, platform, platform_id: "90000002", display_name: "Page", status, webhook_secret: "test-page",
      token_encrypted: token, metadata: { subKind: "organization", memberId: "ABCdef123" },
    }).returning();
    if (!pending) {
      globalThis.fetch = vi.fn(async () => new Response(null, { status: 401 })) as typeof fetch;
      expect(await runHealthCheck(WS, page!.id)).toBe("paused");
    }
    const flow = pending ?? await start();
    const params = new URL(flow.url).searchParams;
    const scope = params.get("scope")!;
    if (pending) expect(scope.split(" ").sort()).toEqual(["openid", "profile", "w_member_social"]);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => String(input).includes("/accessToken")
      ? Response.json({ access_token: "profile", scope, expires_in: 86400 })
      : Response.json({ sub: "ABCdef123", name: "Member" })) as typeof fetch;
    await connect.completePublishOAuth({ platform, redirectUri, auth: AUTH, code: "C", state: params.get("state")!,
      cookieHeader: flow.cookies.map(c => c.split(";")[0]).join("; ") });
    const rows = await db.select().from(s.channels).where(eq(s.channels.workspace_id, WS));
    expect(rows.find(r => r.platform_id === "ABCdef123")).toBeDefined();
    expect(rows.find(r => r.id === page!.id)).toMatchObject({ status, token_encrypted: token });
    expect((await db.execute(sql`select key from graphile_worker.jobs where key = ${"drain-channel:" + page!.id}`)).rows).toHaveLength(0);
  });

  it.each([false, true])("keeps both channels authorized (page first: %s)", async (pageFirst) => {
    await licenseInstance("pro");
    const { connectPicked, readPick } = await import("./pick");
    const { default: pages } = await import("../../../tests/fixtures/provider-docs/linkedin-pages.json");
    const valid = new Set<string>();
    let scope = "";
    let token = "";
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/accessToken")) return Response.json({ access_token: token, expires_in: 86400 });
      if (url.includes("/userinfo")) return Response.json({ sub: "ABCdef123", name: "Member" });
      if (url.includes("/organizationAcls")) return Response.json(pages.organizationAcls.body);
      const id = url.split("/").pop() as keyof typeof pages.organizations;
      return Response.json(pages.organizations[id].body);
    }) as typeof fetch;

    const platform = "linkedin";
    const redirectUri = "https://app/cb";
    for (const subAccounts of [pageFirst, !pageFirst]) {
      const start = await connect.startPublishOAuth(platform, redirectUri, AUTH, { subAccounts });
      const params = new URL(start.url).searchParams;
      const requested = params.get("scope")!.split(" ").sort().join(" ");
      if (!subAccounts && !pageFirst) expect(requested).toBe("openid profile w_member_social");
      // LinkedIn invalidates prior grants for this member when scopes change.
      if (requested !== scope) valid.clear();
      scope = requested;
      token = subAccounts ? "page-grant" : "member-grant";
      valid.add(token);
      const args = { platform, redirectUri, auth: AUTH, code: "C", state: params.get("state")!,
        cookieHeader: start.cookies.map(c => c.split(";")[0]).join("; ") };
      if (subAccounts) {
        const pick = await connect.beginSubAccountPick(args);
        const tokens = readPick(pick.cookies[0]!.split(";")[0]!, platform, AUTH)!;
        await connectPicked(platform, tokens, AUTH, ["page:90000002"]);
      } else {
        await connect.completePublishOAuth(args);
      }
    }
    const rows = await db.select().from(s.channels).where(eq(s.channels.workspace_id, WS));
    expect(rows.map(r => r.platform_id).sort()).toEqual(["90000002", "ABCdef123"]);
    for (const row of rows) {
      expect(valid.has(decryptTokens(row.token_encrypted!).access_token), row.platform_id).toBe(true);
    }
    expect(scope.split(" ")).toContain("w_organization_social");
  });
});

describe("Threads permissions", () => {
  const redirectUri = "https://app/cb";
  const BASE = "threads_basic,threads_content_publish";
  let scopes: string[] | null;
  async function connectThreads(opts: { comments?: boolean } = {}) {
    await licenseInstance("pro");
    const flow = await connect.startPublishOAuth("threads", redirectUri, AUTH, opts);
    const params = new URL(flow.url).searchParams;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/debug_token")) return scopes ? Response.json({ data: { is_valid: true, scopes } }) : new Response(null, { status: 500 });
      if (url.includes("/me?")) return Response.json({ id: "th-acc", username: "member" });
      return Response.json({ access_token: `AT-${Math.random()}`, expires_in: 86400 });
    }) as typeof fetch;
    await connect.completePublishOAuth({ platform: "threads", redirectUri, auth: AUTH, code: "C", state: params.get("state")!,
      cookieHeader: flow.cookies.map(c => c.split(";")[0]).join("; ") });
    const row = await db.query.channels.findFirst({ where: eq(s.channels.workspace_id, WS) });
    return { requested: params.get("scope"), metadata: row!.metadata as Record<string, unknown> | null };
  }

  it("asks for the same two permissions as before, and for replies only when asked", async () => {
    scopes = BASE.split(",");
    expect((await connectThreads()).requested).toBe(BASE);
    expect((await connectThreads({ comments: true })).requested).toBe(`${BASE},threads_manage_replies`);
    await expect(connect.startPublishOAuth("tiktok", redirectUri, AUTH, { comments: true })).rejects.toThrow("comment");
  });

  it("records what Threads granted and keeps the earlier record when it cannot be read", async () => {
    scopes = [...BASE.split(","), "threads_manage_replies"];
    expect((await connectThreads({ comments: true })).metadata).toMatchObject({ granted_scopes: scopes });
    const granted = scopes;
    scopes = null;
    expect((await connectThreads()).metadata).toMatchObject({ granted_scopes: granted });
  });

  it("leaves a token saved by a later connection without this connection's permissions", async () => {
    scopes = [...BASE.split(","), "threads_manage_replies"];
    const { encryptTokens } = await import("@/lib/crypto");
    const events = await import("@/lib/events");
    // Runs right after this connection saved its token: another one saves its own.
    vi.spyOn(events, "emitEventNow").mockImplementationOnce(async () => {
      await db.update(s.channels).set({ token_encrypted: encryptTokens({ access_token: "OTHER" }) }).where(eq(s.channels.workspace_id, WS));
    });
    expect((await connectThreads()).metadata?.granted_scopes).toBeUndefined();
  });

  it("connects without a record when the read fails the first time", async () => {
    scopes = null;
    expect((await connectThreads()).metadata?.granted_scopes).toBeUndefined();
  });
});

describe("OAuth connections (real handlers)", () => {
  const UPLOAD = "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly";
  const PATHS = [
    { name: "YouTube in Channels", platform: "youtube", start: "/api/oauth/youtube", scopes: ["https://www.googleapis.com/auth/youtube.force-ssl"] },
    { name: "YouTube publishing", platform: "youtube", start: "/api/oauth/connect/youtube", scopes: UPLOAD.split(" ") },
    { name: "Gmail", platform: "gmail", start: "/api/oauth/gmail", scopes: ["https://www.googleapis.com/auth/gmail.send"] },
  ] as const;
  type Path = (typeof PATHS)[number];
  let app: ReturnType<typeof import("@/server/app").buildApp>;
  let session: string;

  // ID token payload as in Google's "OpenID Connect" reference; the signature is not read.
  const idToken = (sub: string) => ["header", Buffer.from(JSON.stringify({
    iss: "https://accounts.google.com", azp: "g-id", aud: "g-id", sub, iat: 1353601026, exp: 1353604926,
  })).toString("base64url"), "signature"].join(".");

  beforeAll(async () => {
    if (!TEST_DB) return;
    Object.assign(process.env, { GOOGLE_CLIENT_ID: "g-id", GOOGLE_CLIENT_SECRET: "g-secret", YOUTUBE_CLIENT_ID: "yt-id", YOUTUBE_CLIENT_SECRET: "yt-secret" });
    app = (await import("@/server/app")).buildApp();
    await db.insert(s.users).values({ id: AUTH.userId, email: `${AUTH.userId}@test.local` }).onConflictDoNothing();
    session = `session=${await (await import("@/lib/auth")).signSession(AUTH.userId, WS)}`;
  });

  beforeEach(async () => {
    if (!TEST_DB) return;
    await db.insert(s.workspaceMembers).values({ workspace_id: WS, user_id: AUTH.userId, role: "owner" });
    await licenseInstance("pro");
  });

  afterAll(async () => {
    if (!TEST_DB) return;
    await (await import("@/lib/queue/client")).closeQueue();
  });

  it("keeps the registered TikTok callback during a move", async () => {
    if (!TEST_DB) return;
    mockTikTok();
    const path = "/api/oauth/connect/tiktok";
    const start = await app.request(path, { headers: { cookie: session } });
    const params = new URL(start.headers.get("location")!).searchParams;
    const cookie = [session, ...start.headers.getSetCookie().map(c => c.split(";")[0])].join("; ");
    const query = new URLSearchParams({ state: params.get("state")!, code: "C" });
    const result = await app.request(`${path}/callback?${query}`, { headers: { cookie } });
    const token = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes("/oauth/token"));
    const expected = "https://old.example/api/oauth/connect/tiktok/callback";
    expect(params.get("redirect_uri")).toBe(expected);
    expect(new URLSearchParams(String(token?.[1]?.body)).get("redirect_uri")).toBe(expected);
    expect(result.headers.get("location")).toBe("http://localhost:3000/channels?connected=tiktok&count=1");
  });

  type Google = {
    /** Held requests: the stub answers only after the test releases them. */
    holdRevoke?: Promise<void>; holdRefresh?: Promise<void>;
    refresh?: () => Response; revoke?: () => Response;
  };
  let calls: string[] = [];
  let revoked = false;

  function stubGoogle(token: { id_token?: string; scope?: string }, google: Google = {}) {
    calls = [];
    revoked = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/revoke") {
        calls.push("revoke");
        await google.holdRevoke;
        if (google.revoke) return google.revoke();
        revoked = true;
        return new Response("");
      }
      if (url.startsWith("https://oauth2.googleapis.com/token")) {
        if (new URLSearchParams(String(init?.body)).get("grant_type") !== "refresh_token") {
          return Response.json({ access_token: "AT", refresh_token: "RT", expires_in: 3599, token_type: "Bearer", ...token });
        }
        calls.push("refresh");
        await google.holdRefresh;
        if (revoked) return Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 });
        return google.refresh?.() ?? Response.json({ access_token: "AT2", expires_in: 3599, token_type: "Bearer" });
      }
      if (url.includes("/youtube/v3/channels")) return Response.json({ items: [{ id: "UCaccount", snippet: { title: "Channel" } }] });
      if (url.endsWith("/users/me/profile")) return Response.json({ emailAddress: "box@gmail.com" });
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;
  }

  /** Runs the whole consent round trip; `token` is what Google adds to its token response. */
  async function connectVia(path: Path, token: { id_token?: string; scope?: string } = {}, google?: Google) {
    stubGoogle(token, google);
    const result = await consentRoundTrip(path);
    globalThis.fetch = realFetch;
    return result;
  }

  /** The consent round trip against the stub already in place. */
  async function consentRoundTrip(path: Path) {
    const start = await app.request(path.start, { headers: { cookie: session } });
    const consent = new URL(start.headers.get("location")!);
    const state = consent.searchParams.get("state")!;
    const cookies = start.headers.getSetCookie().map((c) => c.split(";")[0]);
    const res = await app.request(`${path.start}/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { cookie: [session, ...cookies].join("; ") } });
    return { consent, location: res.headers.get("location")! };
  }

  const rows = () => db.query.channels.findMany({ where: eq(s.channels.workspace_id, WS) });

  it.each(PATHS)("$name saves the account id and refreshes it on every connection", async (path) => {
    if (!TEST_DB) return;
    const connected = `/channels?connected=${path.platform}&count=1`;
    const step = async (id_token: string | undefined, expected: string | null) => {
      const { consent, location } = await connectVia(path, { id_token });
      expect(location).toContain(connected);
      expect(consent.searchParams.get("scope")!.split(" ")).toEqual(expect.arrayContaining(["openid", ...path.scopes]));
      const [row, ...rest] = await rows();
      expect(rest).toEqual([]);
      expect(row!.google_account_id).toBe(expected);
      expect(decryptTokens(row!.token_encrypted)).not.toHaveProperty("id_token");
      expect(decryptTokens(row!.token_encrypted)).not.toHaveProperty("googleAccountId");
    };
    await step(undefined, null); // connected before the id was saved
    await step(idToken("10769150350006150715113082367"), "10769150350006150715113082367");
    await step(undefined, null);
    await step(idToken("account-2"), "account-2");
    await step("not-a-token", null);
  });

  it.each(PATHS.filter((p) => p.platform === "youtube"))("$name without the YouTube permission changes nothing and says why", async (path) => {
    if (!TEST_DB) return;
    const denied = { scope: "openid", id_token: idToken("account-2") };
    expect((await connectVia(path, denied)).location).toContain("/channels?error=yt_no_access");
    expect(await rows()).toEqual([]);

    await connectVia(path, { scope: ["openid", ...path.scopes].join(" "), id_token: idToken("account-1") });
    await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.workspace_id, WS));
    const before = await rows();
    expect(before).toHaveLength(1);
    expect((await connectVia(path, denied)).location).toContain("/channels?error=yt_no_access");
    expect(await rows()).toEqual(before);

    const page = await (await app.request("/channels?error=yt_no_access", { headers: { cookie: session } })).text();
    expect(page).toContain("Google did not give access to YouTube. Connect again and tick the YouTube permissions.");
  });

  describe("while a YouTube channel of the same account is removed", () => {
    const OTHER = "eeee0000-0000-0000-0000-00000000ee03";
    const account = idToken("account-1");
    const failed = "/channels?error=oauth_failed";

    beforeEach(async () => {
      if (!TEST_DB) return;
      await db.delete(s.workspaces).where(eq(s.workspaces.id, OTHER));
      await db.insert(s.workspaces).values({ id: OTHER, name: "Other", slug: `oa-${OTHER}` });
    });
    afterAll(async () => {
      if (!TEST_DB) return;
      await db.delete(s.workspaces).where(eq(s.workspaces.id, OTHER));
    });

    async function youtubeElsewhere(sub = "account-1") {
      const { encryptTokens } = await import("@/lib/crypto");
      const [row] = await db.insert(s.channels).values({
        workspace_id: OTHER, platform: "youtube", platform_id: "UCremoved", webhook_secret: "x", google_account_id: sub,
        token_encrypted: encryptTokens({ access_token: "old", refresh_token: "1//old" }),
      }).returning();
      return row!.id;
    }
    const remove = async (id: string) => (await import("@/lib/channels/service")).deleteChannel(OTHER, id);
    function gate() {
      let open!: () => void;
      const held = new Promise<void>((resolve) => { open = resolve; });
      return { held, open };
    }
    /** Resolves once a transaction of this database is queued behind an advisory lock. */
    const queued = () => vi.waitFor(async () => {
      const { rows: [row] } = await db.$client.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
      expect(row.n).toBe(1);
    }, { timeout: 5000 });
    const called = (name: string) => vi.waitFor(() => expect(calls).toContain(name), { timeout: 5000 });

    it.each(PATHS)("$name waits for the revocation and then connects nothing", async (path) => {
      if (!TEST_DB) return;
      const id = await youtubeElsewhere();
      const revocation = gate();
      stubGoogle({ id_token: account }, { holdRevoke: revocation.held });
      const removal = remove(id);
      await called("revoke");
      const connecting = consentRoundTrip(path);
      await queued();
      expect(await rows()).toEqual([]);
      revocation.open();
      await removal;
      expect((await connecting).location).toContain(failed);
      expect(await rows()).toEqual([]);
    });

    it.each(PATHS)("$name saved first keeps the access", async (path) => {
      if (!TEST_DB) return;
      const id = await youtubeElsewhere();
      const refresh = gate();
      stubGoogle({ id_token: account }, { holdRefresh: refresh.held });
      const connecting = consentRoundTrip(path);
      await called("refresh");
      const removal = remove(id);
      await queued();
      refresh.open();
      await removal;
      expect((await connecting).location).toContain(`connected=${path.platform}`);
      expect(calls).not.toContain("revoke");
      expect(await rows()).toEqual([expect.objectContaining({ status: "active" })]);
    });

    it.each(PATHS)("$name with access withdrawn before the save keeps the channel as it was", async (path) => {
      if (!TEST_DB) return;
      const gone = { refresh: () => Response.json({ error: "invalid_grant" }, { status: 400 }) };
      expect((await connectVia(path, { id_token: account }, gone)).location).toContain(failed);
      expect(await rows()).toEqual([]);
      await connectVia(path, { id_token: account });
      await db.update(s.channels).set({ status: "needs_reauth" }).where(eq(s.channels.workspace_id, WS));
      const before = await rows();
      expect(before).toHaveLength(1);
      expect((await connectVia(path, { id_token: account }, gone)).location).toContain(failed);
      expect(await rows()).toEqual(before);
    });

    it.each(PATHS)("$name saves the channel when the check gets no clear answer", async (path) => {
      if (!TEST_DB) return;
      for (const refresh of [() => new Response("", { status: 503 }), () => { throw new TypeError("fetch failed"); }]) {
        await db.delete(s.channels).where(eq(s.channels.workspace_id, WS));
        const { location } = await connectVia(path, { id_token: account }, { refresh });
        expect(calls).toContain("refresh");
        expect(location).toContain(`connected=${path.platform}`);
        const [row] = await rows();
        expect(row!.status).toBe("active");
        expect(decryptTokens(row!.token_encrypted)).toMatchObject({ access_token: "AT", refresh_token: "RT" });
      }
    });

    it.each([
      ["refuses", () => new Response("", { status: 400 })],
      ["does not answer", () => { throw new DOMException("timed out", "TimeoutError"); }],
    ] as const)("removes the channel and lets the next connection through when Google %s", async (_, revoke) => {
      if (!TEST_DB) return;
      const id = await youtubeElsewhere();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      stubGoogle({}, { revoke });
      await remove(id);
      expect((await db.query.channels.findFirst({ where: eq(s.channels.id, id) }))!.deleted_at).not.toBeNull();
      expect((await connectVia(PATHS[2], { id_token: account })).location).toContain("connected=gmail");
    });

    it("does not hold up a connection of another Google account", async () => {
      if (!TEST_DB) return;
      const id = await youtubeElsewhere("account-2");
      const revocation = gate();
      stubGoogle({ id_token: account }, { holdRevoke: revocation.held });
      const removal = remove(id);
      await called("revoke");
      expect((await consentRoundTrip(PATHS[2])).location).toContain("connected=gmail");
      revocation.open();
      await removal;
    });
  });

  it("YouTube in Channels treats an empty scope answer as no permission", async () => {
    if (!TEST_DB) return;
    expect((await connectVia(PATHS[0], { scope: "" })).location).toContain("/channels?error=yt_no_access");
    expect(await rows()).toEqual([]);
  });
});
