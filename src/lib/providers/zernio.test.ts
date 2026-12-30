import { afterEach, describe, expect, it, vi } from "vitest";
import docs from "../../../tests/fixtures/provider-docs/zernio.json";
import { tiktokProvider } from "./tiktok";
import { connectZernio, zernioCreatorInfo, zernioReply } from "./zernio";
import { MessagingPolicyError, RateLimitError, TokenInvalidError as SendTokenInvalidError } from "@/lib/platforms/errors";
import { PermanentError, TokenInvalidError, TransientError, UnconfirmedPublishError } from "./errors";
import { fromTokenSet, toTokenSet } from "./token-codec";

const KEY = "zk_secret_example_key", ACCOUNT = docs.account.id;
const tokens = { accessToken: KEY, zernioAccountId: ACCOUNT };
const video = "https://elsewhere.example/video.mp4";
const direct = { publishMode: "direct", privacyLevel: "PUBLIC_TO_EVERYONE", disableComment: false, disableDuet: true, disableStitch: true };
const args = (request: object = {}, extra: object = {}) => ({ tokens, accountId: ACCOUNT, publishKey: "delivery-1",
  request: { format: "video" as const, media: [], caption: "Hello #one", options: direct, ...request }, mediaUrls: [video], mediaKinds: ["video"], mediaDurationsSec: [30], ...extra });

interface Sent { mediaItems: unknown; platforms: { platformOptions: Record<string, unknown> }[] }
let calls: { url: string; init: RequestInit; body?: Sent }[] = [];
function server(post: (url: string) => Response | Promise<Response> = () => Response.json(docs.created, { status: 202 })) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes("/publishing-limits")) return Response.json(docs.limits);
    return post(url);
  }));
}
const posted = () => calls.find((c) => c.init.method === "POST")!;
const reply = (body: unknown, status: number, headers?: Record<string, string>) => () => Response.json(body, { status, headers });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("publishing through Zernio", () => {
  it("sends one public video to one account, with the delivery's idempotency key", async () => {
    server();
    await expect(tiktokProvider.publish(args({ options: { ...direct, coverTimestampMs: 1500, brandContentToggle: true, brandOrganicToggle: true } })))
      .resolves.toEqual({ providerHandle: docs.created.id, processing: true });
    expect(posted().url).toBe("https://api.zernio.com/v2/posts");
    expect(posted().init.redirect).toBe("error");
    expect(posted().init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(posted().init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(new Headers(posted().init.headers).get("idempotency-key")).toBe("delivery-1");
    expect(posted().body).toEqual({ externalId: "delivery-1", content: "Hello #one", publishNow: true, mediaItems: [{ type: "video", url: video }], platforms: [{ platform: "tiktok", accountId: ACCOUNT, platformOptions: {
      privacyLevel: "PUBLIC_TO_EVERYONE", allowComment: true, allowDuet: false, allowStitch: false, videoCoverTimestampMs: 1500,
      commercialContentType: "brand_content", isBrandOrganicPost: true,
    } }] });
  });
  it("passes the AI disclosure only when it was set", async () => {
    server();
    await tiktokProvider.publish(args({ options: { ...direct, aiDisclosed: true } }));
    expect(posted().body!.platforms[0].platformOptions.videoMadeWithAi).toBe(true);
  });
  it("sends the inbox mode as a draft", async () => {
    server();
    await tiktokProvider.publish(args({ options: { publishMode: "inbox" } }));
    expect(posted().body!.platforms[0].platformOptions).toEqual({ draft: true });
    expect(calls).toHaveLength(1);
  });
  it("maps a photo carousel's title and description without a verified URL prefix", async () => {
    vi.stubEnv("TIKTOK_PULL_URL_PREFIX", "");
    server();
    const urls = ["https://elsewhere.example/a.jpg", "https://elsewhere.example/b.jpg"];
    await tiktokProvider.publish(args({ format: "carousel", title: "Title", caption: "Long description" }, { mediaUrls: urls, mediaKinds: ["image", "image"] }));
    expect(calls[0]!.url).toContain("mediaType=photo");
    expect(posted().body).toMatchObject({ content: "Title", mediaItems: urls.map((url) => ({ type: "image", url })) });
    expect(posted().body!.platforms[0].platformOptions).toEqual({ privacyLevel: "PUBLIC_TO_EVERYONE", allowComment: true, description: "Long description" });
  });
  it("refuses an AI-disclosed direct photo before sending it", async () => {
    server();
    await expect(tiktokProvider.publish(args({ format: "image", options: { ...direct, aiDisclosed: true } }, { mediaKinds: ["image"] }))).rejects.toThrow(/AI.*photo/i);
    expect(calls.filter((c) => c.init.method === "POST")).toHaveLength(0);
  });

  it.each([["network", () => Promise.reject(new Error("socket closed"))], ["5xx", reply({}, 503)], ["an id-less 2xx", reply({}, 202)],
    ["first request still running", reply(docs.inFlight, 409, { "retry-after": "7" })]] as const)("leaves the post unconfirmed after %s", async (_name, answer) => {
    server(answer);
    await expect(tiktokProvider.publish(args())).rejects.toMatchObject({ kind: "transient", phase: "commit_uncertain" });
  });
  it.each([["duplicate", 409, /already scheduled/], ["restricted", 422, /failed its last publishes/]] as const)("fails a %s post with Zernio's reason", async (name, status, message) => {
    server(reply(docs[name], status));
    const failure = await tiktokProvider.publish(args()).catch((e) => e);
    expect(failure).toBeInstanceOf(PermanentError);
    expect(failure.message).toMatch(message);
  });
  it("leaves a post unconfirmed when the key was already used with other content", async () => {
    server(reply(docs.reused, 422));
    await expect(tiktokProvider.publish(args())).rejects.toMatchObject({ kind: "transient", phase: "commit_uncertain" });
  });
  it("asks for a new key without repeating the old one", async () => {
    server(reply({ error: { ...docs.badKey.error, message: `Invalid API key ${KEY}` } }, 401));
    const failure = await tiktokProvider.publish(args()).catch((e) => e);
    expect(failure).toBeInstanceOf(TokenInvalidError);
    expect(failure.message).toMatch(/new.*key/i);
    expect(failure.message).not.toContain(KEY);
  });
});

describe("Zernio post state", () => {
  const read = () => tiktokProvider.publishStatus!(tokens, { providerHandle: docs.created.id });
  it.each(["created", "pending", "deferred"] as const)("keeps a %s post in progress", async (name) => {
    server(reply(docs[name], 200));
    await expect(read()).resolves.toEqual({ state: "accepted" });
  });
  it("returns the TikTok id and link", async () => {
    server(reply(docs.published, 200));
    await expect(read()).resolves.toEqual({ state: "published", postId: "7400000000000000001", url: docs.published.platforms[0]!.platformPostUrl });
    expect(calls[0]!.url).toBe(`https://api.zernio.com/v2/posts/${docs.created.id}?include=platformOptions`);
  });
  it("waits a few minutes for a missing link, then finishes without it", async () => {
    const at = (publishedAt: string) => reply({ ...docs.publishedNoLink, platforms: [{ ...docs.publishedNoLink.platforms[0], publishedAt }] }, 200);
    server(at(new Date().toISOString()));
    await expect(read()).resolves.toEqual({ state: "accepted" });
    server(reply({ ...docs.publishedNoLink, platforms: [{ ...docs.publishedNoLink.platforms[0], publishedAt: new Date().toISOString(), platformPostId: "v_pub_url~v2-1.7400000000000000001" }] }, 200)); // an id can come first
    await expect(read()).resolves.toEqual({ state: "accepted" });
    server(at(new Date(Date.now() - 3600_000).toISOString()));
    await expect(read()).resolves.toEqual({ state: "published" });
    server(reply({ ...docs.publishedNoLink, platforms: [{ ...docs.publishedNoLink.platforms[0], publishedAt: new Date().toISOString(), platformOptions: { draft: true } }] }, 200));
    await expect(read()).resolves.toEqual({ state: "published" });
  });
  it("reports why a post failed", async () => {
    server(reply(docs.failed, 200));
    await expect(read()).resolves.toEqual({ state: "failed", error: "TikTok: Video is too short" });
  });
  it("never reports another account's result as this one's", async () => {
    server(reply({ ...docs.published, platforms: docs.published.platforms.map((p) => ({ ...p, accountId: "someone-else" })) }, 200));
    await expect(read()).rejects.toThrow(/check TikTok/);
    server(reply({ ...docs.published, platforms: undefined, status: "publishing" }, 200));
    await expect(read()).resolves.toEqual({ state: "accepted" });
  });
  it("gives up on a missing post only some minutes after it was sent", async () => {
    server(reply({ error: { code: "post_not_found", message: "Post not found" } }, 404));
    const at = (minutes: number) => tiktokProvider.publishStatus!(tokens, { providerHandle: docs.created.id, sentAt: Date.now() - minutes * 60_000 });
    await expect(at(9)).rejects.toBeInstanceOf(PermanentError);
    await expect(at(11)).rejects.toBeInstanceOf(UnconfirmedPublishError);
  });
  it("treats an unreadable state as temporary", async () => {
    server(reply({}, 500));
    await expect(read()).rejects.toBeInstanceOf(TransientError);
  });
});

describe("Zernio account", () => {
  it("lists every connected TikTok account across pages", async () => {
    server((url) => Response.json(url.includes("cursor=page2") ? docs.accountsPage2 : docs.accountsPage1));
    const accounts = await connectZernio(KEY);
    expect(accounts.map((a) => a.platformId)).toEqual([ACCOUNT, "66b2e19d8c3f5a7e9d0b1c02"]);
    expect(accounts[0]).toMatchObject({ username: "creator01", tokens: { access_token: KEY, zernio_account_id: ACCOUNT },
      metadata: { via: "zernio", zernioProfileId: docs.account.profileId, tiktokUserId: docs.account.platformUserId } });
    expect(JSON.stringify(accounts.map((a) => a.metadata))).not.toContain(KEY);
  });
  it.each([[docs.badKey, 401, /API key/], [{ data: [], pagination: { nextCursor: null } }, 200, /https:\/\/zernio\.com/]] as const)("explains why nothing was connected", async (body, status, message) => {
    server(reply(body, status));
    await expect(connectZernio(KEY)).rejects.toThrow(message);
  });
  it("needs a new connection only when Zernio says so", async () => {
    const check = () => tiktokProvider.healthCheck(tokens);
    server(reply(docs.account, 200));
    await expect(check()).resolves.toMatchObject({ accountId: ACCOUNT });
    for (const body of [{ ...docs.account, needsReconnection: true }, { ...docs.account, isActive: false }]) {
      server(reply(body, 200));
      await expect(check()).rejects.toThrow(/Reconnect TikTok in Zernio/);
    }
    server(reply(docs.badKey, 401));
    await expect(check()).rejects.toBeInstanceOf(TokenInvalidError);
    server(reply({}, 502));
    await expect(check()).rejects.toBeInstanceOf(TransientError);
  });
  it("offers only public video, and refuses when Zernio says the account cannot post", async () => {
    server();
    await expect(zernioCreatorInfo(KEY, ACCOUNT)).resolves.toEqual({ status: "available", creator_info: { via_zernio: true, creator_nickname: "Creator", creator_avatar_url: "",
      privacy_level_options: ["PUBLIC_TO_EVERYONE"], comment_disabled: false, duet_disabled: true, stitch_disabled: true, max_video_post_duration_sec: 600 } });
    await expect(zernioCreatorInfo(KEY, ACCOUNT, true)).resolves.toMatchObject({ creator_info: { privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"] } });
    for (const [body, status] of [[{ ...docs.limits, canPostMore: false }, 200], [docs.rateLimited, 429]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));
      await expect(zernioCreatorInfo(KEY, ACCOUNT)).resolves.toMatchObject({ status: "cannot_post_now" });
    }
  });
  it("keeps the Zernio account id with the key, and never refreshes it", async () => {
    const stored = fromTokenSet(tokens);
    expect(toTokenSet(stored)).toMatchObject(tokens);
    server();
    await expect(tiktokProvider.refreshToken(tokens)).resolves.toEqual(tokens);
    expect(calls).toHaveLength(0);
  });
});

describe("replying to a comment through Zernio", () => {
  const send = () => zernioReply(tokens, `${ACCOUNT}:1:2`, "Hi", "delivery-9");
  it.each([
    ["waits out a rate or monthly limit", 429, RateLimitError],
    ["asks to reconnect on a rejected key", 401, SendTokenInvalidError],
    ["gives the reason for a refusal and does not retry", 403, MessagingPolicyError],
  ])("%s", async (_, status, type) => {
    server(reply({ error: { message: "Because" } }, status, { "retry-after": "30" }));
    await expect(send()).rejects.toBeInstanceOf(type);
  });
  it("retries a lost answer with the same key", async () => {
    server(reply({}, 502));
    await expect(send()).rejects.toThrow("did not confirm");
    await expect(send()).rejects.toThrow("did not confirm");
    expect(new Set(calls.map((c) => new Headers(c.init.headers).get("idempotency-key"))).size).toBe(1);
  });
});

