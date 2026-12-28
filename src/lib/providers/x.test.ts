import { describe, it, expect, afterEach, vi } from "vitest";
import { xProvider } from "./x";
import { isProvider } from "./index";
import { PaymentRequiredError, PermissionError, RateLimitedError, TokenInvalidError, TransientError } from "./errors";
import docs from "../../../tests/fixtures/provider-docs/publish-responses.json";

afterEach(() => vi.unstubAllGlobals());
const tokens = { accessToken: "AT", refreshToken: "RT" };

describe("x provider", () => {
  it("is registered + refreshable + text capability", () => {
    expect(isProvider("x")).toBe(true);
    expect(xProvider.requiresTokenRefresh()).toBe(true);
    expect(xProvider.capabilities().map((c) => c.format)).toContain("text");
  });

  it("refreshToken rotates the refresh token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ access_token: "n", refresh_token: "rot", expires_in: 7200 }), { status: 200 })));
    const t = await xProvider.refreshToken(tokens);
    expect(t.refreshToken).toBe("rot");
  });

  it("refresh authenticates the confidential client with Basic authorization", async () => {
    vi.stubEnv("X_CLIENT_ID", "client");
    vi.stubEnv("X_CLIENT_SECRET", "secret");
    const fetch = vi.fn(async () => Response.json({ access_token: "NEW", refresh_token: "ROTATED", expires_in: 7200 }));
    vi.stubGlobal("fetch", fetch);
    try {
      await xProvider.refreshToken(tokens);
      const [url, request] = fetch.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://api.twitter.com/2/oauth2/token");
      expect(new Headers(request.headers).get("authorization")).toBe(`Basic ${Buffer.from("client:secret").toString("base64")}`);
      const body = new URLSearchParams(String(request.body));
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("RT");
      expect(body.has("client_secret")).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it("healthCheck returns the user id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { id: "u1", username: "me" } }), { status: 200 })));
    const info = await xProvider.healthCheck(tokens);
    expect(info.accountId).toBe("u1");
    expect(info.displayName).toBe("me");
  });

  it("healthCheck 401 -> TokenInvalidError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail: "x" }), { status: 401 })));
    await expect(xProvider.healthCheck(tokens)).rejects.toBeInstanceOf(TokenInvalidError);
  });

  it("healthCheck rejects a non-string account id [PSA55]", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { id: { nested: true } } }), { status: 200 })));
    await expect(xProvider.healthCheck(tokens)).rejects.toThrow(); // not coerced into accountId
  });

  it("comments on a post with one reply to it", async () => {
    const fetch = vi.fn(async () => Response.json(docs.x.createReply.body, { status: docs.x.createReply.status }));
    vi.stubGlobal("fetch", fetch);
    expect(await xProvider.commentOnPost!(tokens, "1445880548472328192", "Link in the comments"))
      .toEqual({ platformMessageId: docs.x.createReply.body.data.id });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, request] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.twitter.com/2/tweets");
    expect(request.method).toBe("POST");
    expect(JSON.parse(String(request.body))).toEqual({ text: "Link in the comments", reply: { in_reply_to_tweet_id: "1445880548472328192" } });
  });

  it.each([[429, RateLimitedError], [401, TokenInvalidError], [402, PaymentRequiredError], [403, PermissionError]])(
    "keeps the refusal of a comment answered %i with a null body", async (status, kind) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status })));
      await expect(xProvider.commentOnPost!(tokens, "1", "hi")).rejects.toBeInstanceOf(kind);
    });

  it.each([["{}", 201], ["null", 201], ["null", 503]])("leaves a post answered %s with %i unconfirmed", async (body, status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
    const error = await xProvider.publish({ tokens, accountId: "u1", request: { format: "text", media: [], caption: "hi" }, mediaUrls: [] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransientError);
    expect((error as TransientError).phase).toBe("commit_uncertain");
  });

  it("keeps the refusal of a post answered with a null body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 401 })));
    await expect(xProvider.publish({ tokens, accountId: "u1", request: { format: "text", media: [], caption: "hi" }, mediaUrls: [] })).rejects.toBeInstanceOf(TokenInvalidError);
  });

  it("publish a text post returns the tweet id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(docs.x.createPost.body, { status: docs.x.createPost.status })));
    const h = await xProvider.publish({ tokens, accountId: "u1", request: { format: "text", media: [], caption: "hi" }, mediaUrls: [] });
    expect(h.providerHandle).toBe(docs.x.createPost.body.data.id);
  });

  it("rejects a non-string id instead of coercing it into the handle [PSA51]", async () => {
    // A hostile/malformed response with id as an OBJECT used to pass the `!id` guard.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { id: { nested: true } } }), { status: 200 })));
    await expect(
      xProvider.publish({ tokens, accountId: "u1", request: { format: "text", media: [], caption: "hi" }, mediaUrls: [] }),
    ).rejects.toThrow(); // classified error, not "[object Object]" stored as the handle
  });

  it("publish text post includes made_with_ai when options.aiDisclosed is a boolean [AIDISC1]", async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = JSON.parse(String(init?.body ?? "{}"));
        return Response.json(docs.x.createPost.body, { status: docs.x.createPost.status });
      }),
    );
    await xProvider.publish({
      tokens,
      accountId: "u1",
      request: { format: "text", media: [], caption: "hi", options: { aiDisclosed: true } },
      mediaUrls: [],
    });
    expect(body.made_with_ai).toBe(true);
  });

  it("publish text post omits made_with_ai when options.aiDisclosed is not a boolean", async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = JSON.parse(String(init?.body ?? "{}"));
        return Response.json(docs.x.createPost.body, { status: docs.x.createPost.status });
      }),
    );
    await xProvider.publish({
      tokens,
      accountId: "u1",
      request: { format: "text", media: [], caption: "hi" },
      mediaUrls: [],
    });
    expect("made_with_ai" in body).toBe(false);
  });

  // LIPUB1: chunked media upload isn't implemented — a media post must FAIL LOUDLY, never silently drop
  // the image/video and post text only (which is what the old code path did once a media format reached it).
  it.each(["image", "video"])("a %s post fails loudly (media upload not implemented) — never a silent text-only tweet", async (format) => {
    const fetchSpy = vi.fn(async () => Response.json(docs.x.createPost.body, { status: docs.x.createPost.status }));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(
      xProvider.publish({ tokens, accountId: "u1", request: { format, media: [{ mediaId: "m" }], caption: "c" }, mediaUrls: ["https://cdn/x"] }),
    ).rejects.toThrow(/not implemented/);
    expect(fetchSpy).not.toHaveBeenCalled(); // never hit the tweets endpoint
  });
});
