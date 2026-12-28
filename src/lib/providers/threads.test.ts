import { describe, it, expect, afterEach, vi } from "vitest";
import { threadsProvider } from "./threads";
import { isProvider, listProviders } from "./index";
import { PermissionError, RateLimitedError, TokenInvalidError, TransientError } from "./errors";
import docs from "../../../tests/fixtures/provider-docs/publish-responses.json";

vi.mock("./oauth-credentials", () => ({ oauthCredentials: async () => ({ clientId: "app", clientSecret: "shh" }) }));
afterEach(() => vi.unstubAllGlobals());
const tokens = { accessToken: "AT" };

describe("threads provider", () => {
  it("is registered + refreshable + text capability", () => {
    expect(isProvider("threads")).toBe(true);
    expect(threadsProvider.requiresTokenRefresh()).toBe(true);
    expect(threadsProvider.capabilities().map((c) => c.format)).toContain("text");
  });

  it("refreshToken refreshes the long-lived token in place (GET)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ access_token: "fresh", expires_in: 5184000 }), { status: 200 })));
    const t = await threadsProvider.refreshToken(tokens);
    expect(t.accessToken).toBe("fresh");
  });

  it("exchangeLongLived swaps a short-lived token via th_exchange_token", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ access_token: "long", token_type: "bearer", expires_in: 5183944 }), { status: 200 }));
    vi.stubGlobal("fetch", fetcher);
    const t = await threadsProvider.exchangeLongLived!({ accessToken: "short" });
    expect(t.accessToken).toBe("long");
    expect(Date.parse(t.expiresAt!) - Date.now()).toBeGreaterThan(59 * 86400_000);
    const url = new URL(String((fetcher.mock.calls[0] as unknown[])[0]));
    expect(url.origin + url.pathname).toBe("https://graph.threads.net/access_token");
    expect(url.searchParams.get("grant_type")).toBe("th_exchange_token");
    expect(url.searchParams.get("access_token")).toBe("short");
    expect(url.searchParams.get("client_secret")).toBeTruthy();
  });

  it("exchangeLongLived failure is classified, not swallowed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: 190, message: "bad" } }), { status: 400 })));
    await expect(threadsProvider.exchangeLongLived!({ accessToken: "short" })).rejects.toBeInstanceOf(TokenInvalidError);
  });

  it("healthCheck returns the user id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "th_1" }), { status: 200 })));
    expect((await threadsProvider.healthCheck(tokens)).accountId).toBe("th_1");
  });

  it("healthCheck expired session (code 190, HTTP 400) -> TokenInvalidError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: 190, message: "Session has expired" } }), { status: 400 })));
    await expect(threadsProvider.healthCheck(tokens)).rejects.toBeInstanceOf(TokenInvalidError);
  });

  it("healthCheck 401 -> TokenInvalidError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "x" } }), { status: 401 })));
    await expect(threadsProvider.healthCheck(tokens)).rejects.toBeInstanceOf(TokenInvalidError);
  });

  it("publish persists a workflow before creating a text container", async () => {
    const h = await threadsProvider.publish({ tokens, accountId: "th_1", request: { format: "text", media: [], caption: "hi" }, mediaUrls: [] });
    expect(h.processing).toBe(true);
    expect(JSON.parse(h.providerHandle)).toMatchObject({ accountId: "th_1", format: "text" });
  });

  it("all publish providers are registered", () => {
    expect(listProviders().map((p) => p.id).sort()).toEqual(
      ["discord", "linkedin", "meta", "telegram", "threads", "tiktok", "x", "youtube"],
    );
  });
});

describe("threads comment on an own post", () => {
  const th = docs.threads;
  type Step = { status: number; body: unknown } | Error;
  const answer = (step: Step) => { if (step instanceof Error) throw step; return Response.json(step.body, { status: step.status }); };
  const abort = () => new DOMException("This operation was aborted", "AbortError");
  function stub({ create = th.createContainer, status = th.containerFinished, publish = th.publish }: { create?: Step; status?: Step; publish?: Step } = {}) {
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
      answer(String(url).includes("threads_publish") ? publish : init?.method === "POST" ? create : status));
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  }
  const published = (fetcher: ReturnType<typeof stub>) => fetcher.mock.calls.filter(([url]) => String(url).includes("threads_publish"));
  const send = () => threadsProvider.commentOnPost!(tokens, "18000000000000001", "Link in the comments");
  async function failure() {
    vi.useFakeTimers();
    try {
      const result = send().then(() => { throw new Error("expected a failure"); }, (e: unknown) => e as Error);
      await vi.runAllTimersAsync();
      return await result;
    } finally { vi.useRealTimers(); }
  }

  it("creates a reply container, waits until it is ready and publishes it once", async () => {
    const fetcher = stub();
    expect(await send()).toEqual({ platformMessageId: th.publish.body.id });
    const [create, status, publish] = fetcher.mock.calls;
    expect(String(create![0])).toBe("https://graph.threads.net/v1.0/me/threads");
    expect(Object.fromEntries(create![1]!.body as URLSearchParams)).toEqual({ media_type: "TEXT", text: "Link in the comments", reply_to_id: "18000000000000001" });
    expect(String(status![0])).toContain(`/${th.createContainer.body.id}?fields=status`);
    expect(String(publish![0])).toBe("https://graph.threads.net/v1.0/me/threads_publish");
    expect(Object.fromEntries(publish![1]!.body as URLSearchParams)).toEqual({ creation_id: th.createContainer.body.id });
    expect(published(fetcher)).toHaveLength(1);
  });

  it.each([
    ["a lost connection on create", { create: new TypeError("fetch failed") }],
    ["an abort on create", { create: abort() }],
    ["a 500 on create", { create: { status: 500, body: {} } }],
    ["an answer without a container id", { create: { status: 200, body: {} } }],
    ["a 500 on the status read", { status: { status: 500, body: {} } }],
    ["an abort while waiting", { status: abort() }],
    ["a status answer that cannot be read", { status: { status: 200, body: {} } }],
    ["processing that takes too long", { status: th.containerInProgress }],
  ])("may start again after %s, as nothing was published", async (_name, steps) => {
    const fetcher = stub(steps);
    const error = await failure();
    expect(error).toBeInstanceOf(TransientError);
    expect((error as TransientError).phase).toBe("pre_commit");
    expect(published(fetcher)).toHaveLength(0);
  });

  it.each([
    ["a lost connection", new TypeError("fetch failed")],
    ["an abort", abort()],
    ["a timeout", new DOMException("The operation timed out.", "TimeoutError")],
    ["a 500", { status: 500, body: {} }],
    ["a 503", { status: 503, body: {} }],
    ["an answer without an id", { status: 200, body: {} }],
  ])("is uncertain after %s on publish", async (_name, publish) => {
    const fetcher = stub({ publish });
    const error = await failure();
    expect(error).toBeInstanceOf(TransientError);
    expect((error as TransientError).phase).toBe("commit_uncertain");
    expect(published(fetcher)).toHaveLength(1);
  });

  it.each(["create", "publish"])("says when to wait, reconnect or allow comments (%s)", async (step) => {
    for (const [answered, type] of [
      [{ status: 429, body: {} }, RateLimitedError], [th.rateLimited, RateLimitedError],
      [{ status: 401, body: {} }, TokenInvalidError], [th.tokenExpired, TokenInvalidError],
      [th.noPermission, PermissionError], [th.permissionsError, PermissionError],
    ] as const) {
      stub({ [step]: answered });
      const error = await failure();
      expect(error).toBeInstanceOf(type);
      if (type === PermissionError) expect(error.message).toContain("Allow comments on Threads");
    }
  });

  it("reads the granted scopes with the app token", async () => {
    const fetcher = vi.fn(async () => Response.json(th.debugToken.body));
    vi.stubGlobal("fetch", fetcher);
    expect(await threadsProvider.inspectScopes!(tokens)).toEqual(th.debugToken.body.data.scopes);
    const url = new URL(String((fetcher.mock.calls[0] as unknown[])[0]));
    expect(url.origin + url.pathname).toBe("https://graph.threads.net/v1.0/debug_token");
    expect(url.searchParams.get("input_token")).toBe("AT");
    expect(url.searchParams.get("access_token")).toBe("TH|app|shh");
  });

  it.each([
    ["an error", async () => Response.json(th.tokenExpired.body, { status: 400 })],
    ["a lost connection", async () => { throw new TypeError("fetch failed"); }],
    ["a token that is not valid", async () => Response.json({ data: { is_valid: false, scopes: [] } })],
  ])("reads no scopes on %s", async (_name, response) => {
    vi.stubGlobal("fetch", vi.fn(response));
    expect(await threadsProvider.inspectScopes!(tokens)).toBeUndefined();
  });
});
