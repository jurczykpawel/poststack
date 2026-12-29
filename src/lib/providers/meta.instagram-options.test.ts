import { afterEach, describe, expect, it, vi } from "vitest";
import { metaProvider } from "./meta";
import { PermanentError } from "./errors";

afterEach(() => vi.unstubAllGlobals());
const tokens = { accessToken: "T" };

/** Records every Graph POST; containers finish at once. */
function graph() {
  const posts: { path: string; body: Record<string, string> }[] = [];
  let n = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method !== "POST") return Response.json(url.searchParams.get("fields") === "permalink" ? {} : { status_code: "FINISHED" });
    posts.push({ path: url.pathname.split("/").slice(-2).join("/"), body: Object.fromEntries(init.body as URLSearchParams) });
    return Response.json({ id: `id${++n}` });
  }));
  return posts;
}

const options = { collaborators: ["brand.two", "brand_three"], altTexts: ["A red bike", null], trialReel: "manual" };
const publish = (format: string, kinds: string[], opts?: Record<string, unknown>) => metaProvider.publish({
  tokens, accountId: "IG",
  request: { format, media: kinds.map((_, i) => ({ mediaId: `m${i}` })), caption: "hi", ...(opts ? { options: opts } : {}) },
  mediaUrls: kinds.map((kind, i) => `https://cdn/${i}.${kind === "video" ? "mp4" : "png"}`),
  mediaKinds: kinds,
});

describe("Instagram post options in Meta requests", () => {
  it("sends collaborators and alt text with an image", async () => {
    const posts = graph();
    await publish("feed_post", ["image"], { collaborators: options.collaborators, altTexts: ["A red bike"] });
    expect(posts[0]).toEqual({ path: "IG/media", body: {
      image_url: "https://cdn/0.png", caption: "hi", collaborators: '["brand.two","brand_three"]', alt_text: "A red bike", access_token: "T",
    } });
  });

  it.each([["manual", "MANUAL"], ["performance", "SS_PERFORMANCE"]])("sends a %s trial reel", async (trialReel, strategy) => {
    const posts = graph();
    await publish("reel", ["video"], { trialReel, altTexts: ["ignored for video"] });
    expect(posts[0]!.body).toEqual({ media_type: "REELS", video_url: "https://cdn/0.mp4", caption: "hi", trial_params: `{"graduation_strategy":"${strategy}"}`, access_token: "T" });
  });

  it("sends collaborators with a reel", async () => {
    const posts = graph();
    await publish("reel", ["video"], { collaborators: ["brand.two"] });
    expect(posts[0]!.body.collaborators).toBe('["brand.two"]');
  });

  it("puts collaborators on the carousel parent and alt text on its image items", async () => {
    const posts = graph();
    await publish("carousel", ["image", "video", "image"], { collaborators: ["brand.two"], altTexts: [null, "not for video", "Third"] });
    expect(posts.map(p => p.body)).toEqual([
      { is_carousel_item: "true", image_url: "https://cdn/0.png", access_token: "T" },
      { is_carousel_item: "true", media_type: "VIDEO", video_url: "https://cdn/1.mp4", access_token: "T" },
      { is_carousel_item: "true", image_url: "https://cdn/2.png", alt_text: "Third", access_token: "T" },
      { media_type: "CAROUSEL", children: "id1,id2,id3", caption: "hi", collaborators: '["brand.two"]', access_token: "T" },
      { creation_id: "id4", access_token: "T" },
    ]);
  });

  it.each([["feed_post", ["image"]], ["reel", ["video"]], ["carousel", ["image", "image"]]])("without options the %s request is unchanged", async (format, kinds) => {
    const posts = graph();
    await publish(format, kinds, { collaborators: [], altTexts: [] });
    const without = posts.splice(0);
    await publish(format, kinds);
    expect(without.map(p => Object.keys(p.body))).toEqual(posts.map(p => Object.keys(p.body)));
    expect(posts.flatMap(p => Object.keys(p.body)).filter(k => ["collaborators", "alt_text", "trial_params"].includes(k))).toEqual([]);
  });

  it("never sends them to a Facebook Page", async () => {
    const posts = graph();
    await metaProvider.publish({ tokens, accountId: "PAGE", channelMetadata: { subKind: "facebook_page" }, mediaUrls: ["https://cdn/0.png"],
      request: { format: "feed_post", media: [{ mediaId: "m" }], options: { ...options, mediaKind: "image" } } });
    expect(Object.keys(posts[0]!.body)).toEqual(["url", "published", "access_token"]);
  });

  // Bodies as Meta answered a container request on 2026-12-29.
  it.each([
    [110, 2207018, "The following user(s) cannot be accessed: abc", "reel"],
    [10, 2207081, "Your account does not meet the trial reel follower requirement.", "reel"],
    [110, 2207018, "The following user(s) cannot be accessed: abc", "carousel"],
  ])("code %i subcode %i fails for good with Meta's sentence", async (code, subcode, message, format) => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ status_code: "FINISHED" });
      if (format === "carousel" && ++n < 3) return Response.json({ id: `id${n}` });
      return Response.json({ error: { message: "Invalid parameter", type: "OAuthException", code, error_subcode: subcode, error_user_title: "Error", error_user_msg: message } }, { status: 400 });
    }));
    const error = await publish(format, format === "reel" ? ["video"] : ["image", "image"], options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error).toMatchObject({ constructor: PermanentError, message: `Instagram: ${message}` });
  });
});
