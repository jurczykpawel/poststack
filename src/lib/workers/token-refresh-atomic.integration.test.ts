import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { eq } from "drizzle-orm";

// Mock the queue boundary so we can inject a drain-enqueue failure; the DB + crypto are real.
const addJobTx = vi.fn(async () => {});
vi.mock("@/lib/queue/client", () => ({
  addJobTx,
  addJob: vi.fn(async () => {}),
  closeQueue: vi.fn(async () => {}),
}));

// Stub the provider so refreshToken is deterministic (no live Meta call).
const refreshToken = vi.fn(async () => ({ access_token: "new", expires_at: Math.floor(Date.now() / 1000) + 5_000_000 }));
vi.mock("@/lib/platforms/registry", async (original) => {
  const real = await original<typeof import("@/lib/platforms/registry")>();
  return { getProvider: (platform: "facebook" | "instagram" | "youtube" | "gmail") => platform !== "facebook" && platform !== "instagram" ? real.getProvider(platform) : ({
    requiresTokenRefresh: () => true,
    refreshToken,
    refreshBufferSeconds: () => 0,
  }),
};
});

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let crypto: typeof import("@/lib/crypto");
let processTokenRefresh: typeof import("./token-refresh-worker").processTokenRefresh;

const WS = "eeeeeeee-0000-0000-0000-0000000000b1";
const CH = "eeeeeeee-0000-0000-0000-0000000000b2";

const helpers = { logger: { info: () => {}, error: () => {} } } as unknown as Parameters<typeof import("./token-refresh-worker").processTokenRefresh>[1];

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.GOOGLE_CLIENT_ID = "gid";
  process.env.GOOGLE_CLIENT_SECRET = "gsec";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  crypto = await import("@/lib/crypto");
  ({ processTokenRefresh } = await import("./token-refresh-worker"));
});

beforeEach(async () => {
  if (!TEST_DB) return;
  addJobTx.mockReset();
  addJobTx.mockResolvedValue(undefined);
  refreshToken.mockClear();
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "TR", slug: `tr-${WS}` });
  await db.insert(s.channels).values({
    id: CH, workspace_id: WS, platform: "facebook", platform_id: "PG-TR",
    token_encrypted: crypto.encryptTokens({ access_token: "old", expires_at: Math.floor(Date.now() / 1000) + 10 }),
    webhook_secret: "s", status: "needs_reauth", connection_mode: "oauth", needs_reauth_at: new Date(0),
  });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
});

const storedToken = async () => {
  const c = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { token_encrypted: true, status: true } });
  return { access_token: crypto.decryptTokens(c!.token_encrypted).access_token, status: c!.status };
};

// the refreshed-token write and the markChannelHealthy status flip + drain enqueue must
// commit together. Otherwise a crash/failure between them leaves the new token persisted but the
// channel stuck needs_reauth with no drain — held messages strand behind a "recovered" token.
describe("token refresh is atomic with the health flip", () => {
  it("saves the page token without draining when Instagram rejects messaging", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({
      platform: "instagram", needs_reauth_reason: "messaging_token_expired",
      token_encrypted: crypto.encryptTokens({ access_token: "old", messaging_token: "IGQW" }),
    }).where(eq(s.channels.id, CH));
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 400 }));
    try {
      await processTokenRefresh({ channelId: CH }, helpers);
      expect(await storedToken()).toEqual({ access_token: "new", status: "needs_reauth" });
      expect(await db.query.channels.findFirst({ where: eq(s.channels.id, CH) })).toMatchObject({
        needs_reauth_at: new Date(0), needs_reauth_reason: "messaging_token_expired",
      });
      expect(addJobTx).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      request.mockRestore();
    }
  });

  it.each([true, false])("keeps a channel disabled during refresh (denied=%s)", async (denied) => {
    if (!TEST_DB) return;
    const { TokenInvalidError } = await import("@/lib/platforms/errors");
    const alerts = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert").mockResolvedValue(undefined);
    try {
      refreshToken.mockImplementationOnce(async () => {
        await db.update(s.channels).set({ status: "disabled" }).where(eq(s.channels.id, CH));
        if (denied) throw new TokenInvalidError("expired");
        return { access_token: "new", expires_at: 2000000000 };
      });
      await processTokenRefresh({ channelId: CH }, helpers);
      expect(await storedToken()).toEqual({ access_token: denied ? "old" : "new", status: "disabled" });
      expect(addJobTx).not.toHaveBeenCalled();
      expect(alerts).not.toHaveBeenCalled();
    } finally {
      alerts.mockRestore();
    }
  });

  it.each([true, false])("preserves a new login during refresh (denied=%s)", async (denied) => {
    if (!TEST_DB) return;
    const { TokenInvalidError } = await import("@/lib/platforms/errors");
    refreshToken.mockImplementationOnce(async () => {
      await db.update(s.channels).set({ status: "active", token_encrypted: crypto.encryptTokens({ access_token: "login" }) }).where(eq(s.channels.id, CH));
      if (denied) throw new TokenInvalidError("expired");
      return { access_token: "late", expires_at: 2000000000 };
    });
    await processTokenRefresh({ channelId: CH }, helpers);
    expect(await storedToken()).toEqual({ access_token: "login", status: "active" });
    expect(addJobTx).not.toHaveBeenCalled();
  });

  it("rolls the new token back when the recovery drain enqueue fails", async () => {
    if (!TEST_DB) return;
    addJobTx.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(processTokenRefresh({ channelId: CH }, helpers)).rejects.toThrow();

    // Neither the token write NOR the status flip landed — both rolled back together.
    expect(await storedToken()).toEqual({ access_token: "old", status: "needs_reauth" });
  });

  it("persists the new token and flips to active + drains on success", async () => {
    if (!TEST_DB) return;
    await processTokenRefresh({ channelId: CH }, helpers);
    expect(await storedToken()).toEqual({ access_token: "new", status: "active" });
    const dated = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { needs_reauth_at: true } });
    expect(dated!.needs_reauth_at).toBeNull();
    // The surfaced token_expires_at must track the refreshed token (refreshToken returned now+5_000_000s),
    // not stay frozen at the connect-time value (now+10s) — otherwise the UI/scan see a stale expiry.
    const c = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { token_expires_at: true } });
    expect(c!.token_expires_at).toBeTruthy();
    expect(c!.token_expires_at!.getTime()).toBeGreaterThan(Date.now() + 1_000_000_000);
    expect(addJobTx).toHaveBeenLastCalledWith(
      expect.anything(), "drain-channel", { channelId: CH }, expect.objectContaining({ jobKey: `drain-channel:${CH}` }),
    );
  });
});

// a stored token that can't be decrypted (corruption / a rotated ENCRYPTION_KEY
// without re-encrypt) must flag the channel needs_reauth and stop, exactly like a token the
// provider rejects — not throw out of the worker and dead-letter the refresh job with no signal.
describe("token refresh on an undecryptable token", () => {
  it("flags needs_reauth and does not refresh when the stored token cannot be decrypted", async () => {
    if (!TEST_DB) return;
    // Overwrite with ciphertext that won't authenticate under the active key (corrupt body).
    const corrupt = crypto.encryptTokens({ access_token: "old" }).split(":");
    corrupt[2] = "deadbeef";
    await db.update(s.channels).set({ token_encrypted: corrupt.join(":"), status: "active" }).where(eq(s.channels.id, CH));

    await processTokenRefresh({ channelId: CH }, helpers);

    expect(refreshToken).not.toHaveBeenCalled(); // never reached the provider
    const c = await db.query.channels.findFirst({ where: eq(s.channels.id, CH), columns: { status: true } });
    expect(c?.status).toBe("needs_reauth");
  });
});

describe.each(["youtube", "gmail"] as const)("%s Google refresh", (platform) => {
  it.each([
    [400, "invalid_grant"], [400, "missing"], [400, "invalid_client"],
    [401, "invalid_grant"], [403, "invalid_grant"], [429, "quota"], [503, "unavailable"], [0, "offline"],
    [400, "paused"], [400, "deleted"],
  ] as const)("handles %i %s", async (status, error) => {
    const alerts = vi.spyOn(await import("@/lib/notifications/alert"), "dispatchAlert").mockResolvedValue(undefined);
    const info = vi.fn();
    const request = vi.fn(async () => {
      if (!status) throw new Error("offline");
      return Response.json({ error: ["paused", "deleted"].includes(error) ? "invalid_grant" : error, error_description: "private-body private-token" }, { status });
    });
    vi.stubGlobal("fetch", request);
    try {
      const initial = error === "paused" ? "paused" : "active";
      await db.update(s.channels).set({
        platform, status: initial, needs_reauth_at: null, deleted_at: error === "deleted" ? new Date() : null,
        token_encrypted: crypto.encryptTokens({ access_token: "old", refresh_token: error === "missing" ? undefined : "private-token" }),
      }).where(eq(s.channels.id, CH));
      const run = () => processTokenRefresh({ channelId: CH }, { logger: { info, error: info } } as unknown as typeof helpers);
      const dead = status === 400 && ["invalid_grant", "missing"].includes(error);
      if (dead) {
        await run();
        await run();
      } else if (error === "paused" || error === "deleted") {
        await run();
      } else {
        await expect(run()).rejects.toThrow(/^(?!.*private-)/);
        expect(request).toHaveBeenCalledOnce();
      }
      const row = await db.query.channels.findFirst({ where: eq(s.channels.id, CH) });
      expect(row?.status).toBe(dead ? "needs_reauth" : initial);
      expect(alerts).toHaveBeenCalledTimes(dead ? 1 : 0);
      if (dead) expect(row?.last_error).toContain("reconnect required");
      expect(JSON.stringify([row?.last_error, info.mock.calls, alerts.mock.calls])).not.toContain("private-");
    } finally {
      vi.unstubAllGlobals();
      alerts.mockRestore();
    }
  });
});

it("renews the stored token when only the direct YouTube app accepts the token", async () => {
  if (!TEST_DB) return;
  vi.stubEnv("YOUTUBE_CLIENT_ID", "direct").stubEnv("YOUTUBE_CLIENT_SECRET", "secret");
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ access_token: "fresh", expires_in: 3600 }));
  vi.stubGlobal("fetch", request);
  try {
    await db.update(s.channels).set({
      platform: "youtube", status: "active",
      token_encrypted: crypto.encryptTokens({ access_token: "old", refresh_token: "rt", expires_at: 1 }),
    }).where(eq(s.channels.id, CH));
    await processTokenRefresh({ channelId: CH }, helpers);
    expect(await storedToken()).toEqual({ access_token: "fresh", status: "active" });
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
