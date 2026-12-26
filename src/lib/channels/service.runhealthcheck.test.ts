import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

// A10: runHealthCheck must NOT validate an IG-Login-only channel's empty FB access_token. Such a
// channel has access_token "" and a messaging_token; its FB-token health is meaningless (and
// inspectMetaToken("") only returns null by luck). Its inbound health is owned by the messaging-token
// refresh worker. So: SKIP inspectMetaToken, markChannelHealthy, run the reconcile auto-config, and
// return "active". FB-only / dual channels (real access_token) keep validating via inspectMetaToken.

const findMany = vi.fn();
const findFirst = vi.fn();
vi.mock("@/lib/db", () => ({
  db: { query: { channels: { findMany, findFirst: (arg: unknown) => findFirst(arg) } } },
}));

const inspectMetaToken = vi.fn(async (_tok: string): Promise<{ isValid: boolean } | null> => null);
class MetaTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaTokenError";
  }
}
vi.mock("@/lib/platforms/meta-token", () => ({
  inspectMetaToken: (tok: string) => inspectMetaToken(tok),
  MetaTokenError,
}));

const markChannelHealthy = vi.fn(async (_id: string) => {});
const markChannelNeedsReauth = vi.fn(async (_id: string, _reason: string): Promise<void | false> => {});
vi.mock("@/lib/channels/health", () => ({
  markChannelHealthy: (id: string) => markChannelHealthy(id),
  markChannelNeedsReauth: (id: string, reason: string) => markChannelNeedsReauth(id, reason),
}));

const reconcileChannelSubscription = vi.fn(async () => true);
vi.mock("@/lib/channels/subscription-status", () => ({
  reconcileChannelSubscription: () => reconcileChannelSubscription(),
  isSubscribablePlatform: (p: string) => p === "facebook" || p === "instagram",
}));

let runHealthCheck: typeof import("./service").runHealthCheck;
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;

beforeAll(async () => {
  process.env.DATABASE_URL = "postgres://x:x@localhost:5432/x";
  process.env.ENCRYPTION_KEY = "test-encryption-key-at-least-32-characters-long";
  process.env.JWT_SECRET ??= "test-secret-at-least-32-characters-long";
  process.env.APP_URL ??= "http://localhost:3000";
  process.env.META_APP_ID ??= "ci-app-id";
  process.env.META_APP_SECRET ??= "ci-app-secret";
  process.env.META_WEBHOOK_VERIFY_TOKEN ??= "ci-verify";
  process.env.CRON_SECRET ??= "test-cron-secret-at-least-32-characters-long";
  ({ encryptTokens } = await import("@/lib/crypto"));
  ({ runHealthCheck } = await import("./service"));
});

beforeEach(() => {
  findFirst.mockReset();
  inspectMetaToken.mockReset().mockResolvedValue(null);
  markChannelHealthy.mockClear();
  markChannelNeedsReauth.mockClear();
  reconcileChannelSubscription.mockClear();
});

describe("runHealthCheck (A10 — skip empty FB token for IG-Login-only)", () => {
  it("IG-Login-only (empty access_token + messaging_token) → no inspectMetaToken, healthy + reconcile, returns active", async () => {
    findFirst.mockResolvedValue({
      id: "ch_ig",
      platform: "instagram",
      status: "active",
      token_encrypted: encryptTokens({ access_token: "", messaging_token: "IGQW" }), // no page_id
    });
    const res = await runHealthCheck("ws_1", "ch_ig");
    expect(res).toBe("active");
    expect(inspectMetaToken).not.toHaveBeenCalled();
    expect(markChannelHealthy).toHaveBeenCalledWith("ch_ig");
    expect(reconcileChannelSubscription).toHaveBeenCalled();
    expect(markChannelNeedsReauth).not.toHaveBeenCalled();
  });

  it("FB-backed channel (real access_token) → STILL validates via inspectMetaToken", async () => {
    findFirst.mockResolvedValue({
      id: "ch_fb",
      platform: "facebook",
      status: "active",
      token_encrypted: encryptTokens({ access_token: "REAL_TOKEN" }),
    });
    const res = await runHealthCheck("ws_1", "ch_fb");
    expect(res).toBe("active");
    expect(inspectMetaToken).toHaveBeenCalledWith("REAL_TOKEN");
    expect(markChannelHealthy).toHaveBeenCalledWith("ch_fb");
  });

  it("dual channel (FB token + messaging_token) → validates via inspectMetaToken (not treated as IG-Login-only)", async () => {
    findFirst.mockResolvedValue({
      id: "ch_dual",
      platform: "instagram",
      status: "active",
      token_encrypted: encryptTokens({ access_token: "FB", page_id: "PG", messaging_token: "IGQW" }),
    });
    const res = await runHealthCheck("ws_1", "ch_dual");
    expect(res).toBe("active");
    expect(inspectMetaToken).toHaveBeenCalledWith("FB");
  });
});

describe("runHealthCheck — Threads and LinkedIn", () => {
  const row = () => ({ id: "ch_th", platform: "threads", status: "active", token_encrypted: encryptTokens({ access_token: "TH" }) });

  it.each(["paused", "disabled"])("preserves a %s channel", async (status) => {
    for (const platform of ["linkedin", "threads"]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
      findFirst.mockResolvedValueOnce({ ...row(), platform, status });
      try {
        expect(await runHealthCheck("ws_1", "ch_th")).toBe(status);
        expect(markChannelNeedsReauth).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it("reports the current channel status when a check is superseded", async () => {
    findFirst.mockResolvedValueOnce({ ...row(), platform: "facebook" }).mockResolvedValueOnce({ ...row(), status: "paused" });
    inspectMetaToken.mockRejectedValueOnce(new MetaTokenError("expired"));
    markChannelNeedsReauth.mockResolvedValueOnce(false);
    expect(await runHealthCheck("ws_1", "ch_th")).toBe("paused");
  });

  it("marks a LinkedIn channel for reconnection on 401", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
    findFirst.mockResolvedValueOnce({ ...row(), platform: "linkedin" });
    try {
      expect(await runHealthCheck("ws_1", "ch_th")).toBe("needs_reauth");
      expect(markChannelNeedsReauth).toHaveBeenCalledWith("ch_th", expect.stringContaining("LinkedIn"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("expired Threads token (code 190) → needs_reauth", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: 190, message: "Session has expired" } }, { status: 400 })));
    findFirst.mockResolvedValueOnce(row());
    expect(await runHealthCheck("ws_1", "ch_th")).toBe("needs_reauth");
    expect(markChannelNeedsReauth).toHaveBeenCalled();
    expect(markChannelHealthy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("live Threads token stays healthy; a transient failure does not flip the channel", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "th_1", username: "u" })));
    findFirst.mockResolvedValueOnce(row());
    expect(await runHealthCheck("ws_1", "ch_th")).toBe("active");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 502 })));
    findFirst.mockResolvedValue(row());
    expect(await runHealthCheck("ws_1", "ch_th")).toBe("active");
    expect(markChannelNeedsReauth).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

it.each(["youtube", "gmail", "tiktok", "facebook", "instagram"])("keeps %s offline without token confirmation", async (platform) => {
  findFirst.mockResolvedValue({
    id: "ch", platform, status: "needs_reauth",
    token_encrypted: encryptTokens(platform === "instagram" ? { access_token: "", messaging_token: "IG" } : { access_token: "token" }),
  });
  expect(await runHealthCheck("ws", "ch")).toBe("needs_reauth");
  expect(markChannelHealthy).not.toHaveBeenCalled();
});

describe("runHealthCheck — Discord", () => {
  it.each([200, 404, 429, 503, 0])("checks a webhook on another channel (HTTP %i)", async status => {
    findFirst.mockResolvedValue({ id: "dc", platform: "discord", platform_id: "123", status: "active",
      token_encrypted: encryptTokens({ access_token: "223704706495545344/test" }) });
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (!status) throw new TypeError("offline");
      // Discord's Example Incoming Webhook (relevant fields).
      return status === 200 ? Response.json({ id: "223704706495545344", channel_id: "199737254929760256", name: "test webhook" })
        : new Response(null, { status });
    }));
    try {
      const reason = status === 200 ? "This webhook now points to a different Discord channel. Connect a webhook for the correct channel."
        : status === 404 ? "Reconnect Discord with a valid webhook" : null;
      expect(await runHealthCheck("ws_1", "dc")).toBe(reason ? "needs_reauth" : "active");
      if (reason) expect(markChannelNeedsReauth).toHaveBeenCalledWith("dc", reason);
      else expect(markChannelNeedsReauth).not.toHaveBeenCalled();
      expect(markChannelHealthy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe.each(["manual", "sweep"])("%s messaging token recovery", mode => {
  it.each([
    ["instagram", "IGQW", 400, false],
    ["instagram", "IGQW", 503, false],
    ["instagram", "IGQW", 200, true],
    ["instagram", "", 0, true],
    ["facebook", "IGQW", 0, true],
  ] as const)("%s token '%s' HTTP %i", async (platform, messaging_token, status, recovered) => {
    const row = { id: "ch", platform, status: "needs_reauth",
      token_encrypted: encryptTokens({ access_token: "page", messaging_token }) };
    findFirst.mockResolvedValue(row);
    markChannelHealthy.mockReset().mockImplementationOnce(async () => { row.status = "active"; });
    findMany.mockReset().mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
    inspectMetaToken.mockResolvedValue({ isValid: true });
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      status === 200 ? Response.json({ user_id: "123" }) : new Response(null, { status: status || 500 }));
    try {
      if (mode === "manual") {
        expect(await runHealthCheck("ws", row.id)).toBe(recovered ? "active" : "needs_reauth");
      } else {
        const { sweepChannelHealth } = await import("./health-sweep");
        expect((await sweepChannelHealth()).recovered).toBe(Number(recovered));
      }
      expect(markChannelHealthy).toHaveBeenCalledTimes(Number(recovered));
      expect(markChannelNeedsReauth).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(status ? 1 : 0);
    } finally {
      request.mockRestore();
    }
  });
});
