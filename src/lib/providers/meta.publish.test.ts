import { describe, it, expect, afterEach, vi } from "vitest";
// Cover/media fetches now route through the SSRF guard (safeFetch → DNS resolve). Stub DNS to a
// public IP so these unit tests don't hit the network for fake hostnames.
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "8.8.8.8", family: 4 }] }));

// Media fetches now connect over the net core's node:http(s) pinned connector (NOT global fetch).
// Keep the REAL public-only SSRF policy (assertSafeUrl: DNS resolve + classify + pin) and route only
// the transport to the global fetch stub these tests already install — mock transport, keep policy.
vi.mock("@/lib/net/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/net/safe-fetch")>();
  return {
    ...actual,
    safeFetch: async (url: string, init: RequestInit, opts: Parameters<typeof actual.safeFetch>[2]) => {
      await actual.assertSafeUrl(url, opts); // real policy: refuse non-public BEFORE any transport
      return fetch(url, { ...init, redirect: "error" }); // transport via the test's global fetch stub
    },
  };
});

import { metaProvider } from "./meta";
import reelRec from "./__fixtures__/recorded/facebook-reel-published.json";
import photoRec from "./__fixtures__/recorded/facebook-photo-published.json";
import videoRec from "./__fixtures__/recorded/facebook-video-post-handle.json";
import storyRec from "./__fixtures__/recorded/facebook-story.json";
import igRec from "./__fixtures__/recorded/instagram-containers.json";
import prodRec from "./__fixtures__/recorded/prod-stored-handles.json";
import { PermanentError, PermissionError, TokenInvalidError } from "./errors";
import { GRAPH_API_BASE, IG_GRAPH_BASE } from "@/lib/platforms/constants";

afterEach(() => vi.unstubAllGlobals());
const tokens = { accessToken: "T" };

// PROVFIX1: response bodies Meta returned on 2026-11-04 (see __fixtures__/recorded/README.md).
const body = (b: unknown) => JSON.stringify(b);
const igPosts = igRec.exchanges.filter((e) => e.method === "POST");
const REC = {
  igContainer: body(igPosts[1]!.body),
  igContainerId: (igPosts[1]!.body as { id: string }).id,
  igFinished: body(igRec.exchanges.find((e) => (e.body as { status_code?: string }).status_code === "FINISHED")!.body),
  igMedia: body({ id: prodRec.handles.find((h) => h.platform === "instagram")!.handle }), // stored on PROD from media_publish
  igMediaId: prodRec.handles.find((h) => h.platform === "instagram")!.handle,
  fbPhoto: body(photoRec.exchanges[0]!.body),
  fbVideo: body(videoRec.exchanges[0]!.body),
  fbVideoId: (videoRec.exchanges[0]!.body as { id: string }).id,
  fbVideoPostId: body(videoRec.postIdLookup.body),
  fbReelStart: reelRec.exchanges[0]!.body as { video_id: string; upload_url: string },
  fbReelUpload: body(reelRec.exchanges[1]!.body),
  fbReelFinish: body(reelRec.exchanges[2]!.body),
  fbStoryPhoto: body(storyRec.exchanges[0]!.body),
  fbStoryPhotoId: (storyRec.exchanges[0]!.body as { id: string }).id,
  fbStory: body(storyRec.exchanges[1]!.body),
};
const postOf = (b: string) => (JSON.parse(b) as { post_id: string }).post_id;

describe("meta.publish", () => {
  it("IG feed image sends image_url (not a bare url) to the media container", async () => {
    let createBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/media_publish"))
          return new Response(REC.igMedia, { status: 200 });
        if (url.includes("?fields=status_code"))
          return new Response(REC.igFinished, { status: 200 });
        createBody = String(init?.body ?? ""); // container-create POST
        return new Response(REC.igContainer, { status: 200 });
      }),
    );
    await metaProvider.publish({
      tokens,
      accountId: "IGACCT",
      request: { format: "feed_post", media: [{ mediaId: "m" }], caption: "hi" },
      mediaUrls: ["https://cdn/photo.png"],
    });
    const params = new URLSearchParams(createBody);
    expect(params.get("image_url")).toBe("https://cdn/photo.png");
    expect(params.has("url")).toBe(false); // regression: bare `url` → Meta #100 image_url required
    expect(params.has("media_type")).toBe(false); // images are not REELS
  });

  it("publishes a reel: container -> status FINISHED -> publish", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes("/media_publish"))
          return new Response(REC.igMedia, { status: 200 });
        if (url.includes("?fields=status_code"))
          return new Response(REC.igFinished, { status: 200 });
        return new Response(REC.igContainer, { status: 200 });
      }),
    );
    const handle = await metaProvider.publish({
      tokens,
      accountId: "ACCT",
      request: { format: "reel", media: [{ mediaId: "m" }], caption: "hi" },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect(handle.providerHandle).toBe(REC.igMediaId);
    expect(calls.some((u) => u.includes("/ACCT/media"))).toBe(true);
  });

  it("passes cover_url to the reel container when options.coverUrl is set", async () => {
    let createBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/media_publish"))
          return new Response(REC.igMedia, { status: 200 });
        if (url.includes("?fields=status_code"))
          return new Response(REC.igFinished, { status: 200 });
        createBody = String(init?.body ?? ""); // the container-create POST
        return new Response(REC.igContainer, { status: 200 });
      }),
    );
    await metaProvider.publish({
      tokens,
      accountId: "ACCT",
      request: {
        format: "reel",
        media: [{ mediaId: "m" }],
        caption: "hi",
        options: { coverUrl: "https://cdn/cover.png" },
      },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect(createBody).toContain("cover_url=");
    expect(decodeURIComponent(createBody)).toContain("https://cdn/cover.png");
  });

  it("Facebook page video: posts to /{page}/videos via file_url + published flag (METAPUB1)", async () => {
    let url = "";
    let body = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("fields=post_id")) return new Response(REC.fbVideoPostId, { status: 200 });
        url = String(input);
        body = String(init?.body ?? "");
        return new Response(REC.fbVideo, { status: 200 });
      }),
    );
    const h = await metaProvider.publish({
      tokens,
      accountId: "PAGE123",
      request: {
        format: "feed_post",
        media: [{ mediaId: "m" }],
        caption: "hello fb",
        options: { target: "facebook", published: false },
      },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect(h.providerHandle).toBe(`PAGE123_${postOf(REC.fbVideoPostId)}`); // the video's Page post (webhook post_id)
    expect(url).toContain("/PAGE123/videos");
    const decoded = decodeURIComponent(body);
    expect(decoded).toContain("file_url=https://cdn/x.mp4");
    expect(decoded).toContain("published=false");
    expect(body).toContain("description=hello+fb"); // URLSearchParams encodes space as +
  });

  it("FB Reel: 3-step video_reels (start -> file_url upload -> finish) routed by subKind", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        calls.push(u);
        if (u.includes("/video_reels") && u.includes("upload_phase=start"))
          return new Response(body(REC.fbReelStart), { status: 200 });
        if (u === REC.fbReelStart.upload_url) return new Response(REC.fbReelUpload, { status: 200 });
        if (u.includes("/video_reels") && u.includes("upload_phase=finish"))
          return new Response(REC.fbReelFinish, { status: 200 });
        return new Response("{}", { status: 200 });
      }),
    );
    const h = await metaProvider.publish({
      tokens,
      accountId: "PAGE",
      request: { format: "reel", media: [{ mediaId: "m" }], caption: "c" },
      mediaUrls: ["https://cdn/x.mp4"],
      channelMetadata: { subKind: "facebook_page" },
    });
    expect(h.providerHandle).toBe(`PAGE_${postOf(REC.fbReelFinish)}`); // bare Reel post id gets the page prefix
    expect(calls.some((u) => u.includes("upload_phase=start"))).toBe(true);
    expect(calls.some((u) => u.includes("upload_phase=finish"))).toBe(true);
  });

  it("refuses to send the token to an upload_url on a non-Meta host [PSA50]", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        calls.push(u);
        if (u.includes("/video_reels") && u.includes("upload_phase=start"))
          // recorded start response with a hostile upload_url swapped in (the attack under test)
          return new Response(body({ ...REC.fbReelStart, upload_url: "http://169.254.169.254/exfil" }), { status: 200 });
        return new Response("{}", { status: 200 });
      }),
    );
    await expect(
      metaProvider.publish({
        tokens,
        accountId: "PAGE",
        request: { format: "reel", media: [{ mediaId: "m" }], caption: "c" },
        mediaUrls: ["https://cdn/x.mp4"],
        channelMetadata: { subKind: "facebook_page" },
      }),
    ).rejects.toThrow();
    expect(calls.some((u) => u.includes("169.254.169.254"))).toBe(false); // the token was never sent there
  });

  it("FB photo: feed_post + mediaKind=image posts to /{page}/photos", async () => {
    let url = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        url = String(input);
        return new Response(REC.fbPhoto, { status: 200 });
      }),
    );
    const h = await metaProvider.publish({
      tokens,
      accountId: "PAGE",
      request: { format: "feed_post", media: [{ mediaId: "m" }], caption: "c", options: { mediaKind: "image" } },
      mediaUrls: ["https://cdn/x.jpg"],
      channelMetadata: { subKind: "facebook_page" },
    });
    expect(h.providerHandle).toBe(postOf(REC.fbPhoto)); // Graph returns the full <page>_<post>
    expect(url).toContain("/PAGE/photos");
  });

  it("FB video sets a custom thumbnail when options.coverUrl is set", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        calls.push(u);
        if (u.includes("/PAGE/videos")) return new Response(REC.fbVideo, { status: 200 });
        if (u.includes("fields=post_id")) return new Response(REC.fbVideoPostId, { status: 200 });
        if (u === "https://cdn/cover.png") return new Response(new Uint8Array([1]), { status: 200 });
        if (u.includes(`/${REC.fbVideoId}/thumbnails`)) return new Response(JSON.stringify({ success: true }), { status: 200 });
        return new Response("{}", { status: 200 });
      }),
    );
    const h = await metaProvider.publish({
      tokens,
      accountId: "PAGE",
      request: { format: "feed_post", media: [{ mediaId: "m" }], caption: "c", options: { target: "facebook", coverUrl: "https://cdn/cover.png" } },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect(h.providerHandle).toBe(`PAGE_${postOf(REC.fbVideoPostId)}`);
    expect(calls.some((u) => u.includes(`/${REC.fbVideoId}/thumbnails`))).toBe(true); // the thumbnail belongs to the video
  });

  it("subKind=instagram routes to the IG container flow (not Facebook)", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        calls.push(u);
        if (u.includes("/media_publish")) return new Response(REC.igMedia, { status: 200 });
        if (u.includes("?fields=status_code")) return new Response(REC.igFinished, { status: 200 });
        return new Response(REC.igContainer, { status: 200 });
      }),
    );
    const h = await metaProvider.publish({
      tokens,
      accountId: "IGID",
      request: { format: "reel", media: [{ mediaId: "m" }], caption: "c" },
      mediaUrls: ["https://cdn/x.mp4"],
      channelMetadata: { subKind: "instagram" },
    });
    expect(h.providerHandle).toBe(REC.igMediaId);
    expect(calls.some((u) => u.includes("/IGID/media") || u.includes("/media_publish"))).toBe(true);
    expect(calls.every((u) => !u.includes("/video_reels"))).toBe(true);
  });

  it("IG media container sets is_ai_generated when options.aiDisclosed is a boolean [AIDISC1]", async () => {
    let createBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/media_publish"))
          return new Response(REC.igMedia, { status: 200 });
        if (url.includes("?fields=status_code"))
          return new Response(REC.igFinished, { status: 200 });
        createBody = String(init?.body ?? "");
        return new Response(REC.igContainer, { status: 200 });
      }),
    );
    await metaProvider.publish({
      tokens,
      accountId: "IGACCT",
      request: { format: "feed_post", media: [{ mediaId: "m" }], caption: "hi", options: { aiDisclosed: true } },
      mediaUrls: ["https://cdn/photo.png"],
    });
    const params = new URLSearchParams(createBody);
    expect(params.get("is_ai_generated")).toBe("true");
  });

  it("IG media container omits is_ai_generated when options.aiDisclosed is not a boolean", async () => {
    let createBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/media_publish"))
          return new Response(REC.igMedia, { status: 200 });
        if (url.includes("?fields=status_code"))
          return new Response(REC.igFinished, { status: 200 });
        createBody = String(init?.body ?? "");
        return new Response(REC.igContainer, { status: 200 });
      }),
    );
    await metaProvider.publish({
      tokens,
      accountId: "IGACCT",
      request: { format: "feed_post", media: [{ mediaId: "m" }], caption: "hi" },
      mediaUrls: ["https://cdn/photo.png"],
    });
    const params = new URLSearchParams(createBody);
    expect(params.has("is_ai_generated")).toBe(false);
  });

  it("Facebook Page publish never sends is_ai_generated — Meta has no such field on the Page path [AIDISC1]", async () => {
    let body = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("fields=post_id")) return new Response(REC.fbVideoPostId, { status: 200 });
        body = String(init?.body ?? "");
        return new Response(REC.fbVideo, { status: 200 });
      }),
    );
    await metaProvider.publish({
      tokens,
      accountId: "PAGE123",
      request: {
        format: "feed_post",
        media: [{ mediaId: "m" }],
        caption: "hello fb",
        options: { target: "facebook", aiDisclosed: true },
      },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect(decodeURIComponent(body)).not.toContain("is_ai_generated");
  });

  it("throws PermanentError for an unsupported format", async () => {
    await expect(
      metaProvider.publish({
        tokens,
        accountId: "A",
        request: { format: "unsupported", media: [] },
        mediaUrls: [],
      }),
    ).rejects.toBeInstanceOf(PermanentError);
  });
});

// Response shape of POST /{page-id}/feed as documented in Meta's Page Feed reference: {"id": "<post-id>"}.
describe("meta.publish — Facebook text post", () => {
  const stubFeed = (body: unknown, status = 200) => {
    const calls: { url: string; params: URLSearchParams }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), params: new URLSearchParams(String(init?.body ?? "")) });
      return new Response(JSON.stringify(body), { status });
    }));
    return calls;
  };
  const publishText = (caption: string, options?: Record<string, unknown>) => metaProvider.publish({
    tokens, accountId: "PAGE", channelMetadata: { subKind: "facebook_page" },
    request: { format: "text", media: [], caption, options }, mediaUrls: [],
  });

  it("posts text only to /{page}/feed", async () => {
    const calls = stubFeed({ id: "PAGE_1" });
    await expect(publishText("Hello")).resolves.toEqual({ providerHandle: "PAGE_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${GRAPH_API_BASE}/PAGE/feed`);
    expect(Object.fromEntries(calls[0]!.params)).toEqual({ message: "Hello", published: "true", access_token: "T" });
  });

  it.each([
    ["Read https://example.com/a?b=1.", "https://example.com/a?b=1"],
    ["(more: http://example.com/x)!", "http://example.com/x"],
    ["See https://en.wikipedia.org/wiki/Set_(maths), then https://example.com/2", "https://en.wikipedia.org/wiki/Set_(maths)"],
    ["„https://example.com/cytat”…", "https://example.com/cytat"],
  ])("sends the first address of %s as link and keeps the whole message", async (caption, link) => {
    const calls = stubFeed({ id: "PAGE_2" });
    await publishText(caption);
    expect(calls[0]!.params.get("link")).toBe(link);
    expect(calls[0]!.params.get("message")).toBe(caption);
  });

  it("sends no link when the text only starts an address", async () => {
    const calls = stubFeed({ id: "PAGE_4" });
    await publishText("Our pages start with https://...");
    expect(calls[0]!.params.has("link")).toBe(false);
  });

  it("keeps an unpublished text post unpublished", async () => {
    const calls = stubFeed({ id: "PAGE_3" });
    await publishText("Hello", { published: false });
    expect(calls[0]!.params.get("published")).toBe("false");
  });

  it("reports a refusal from Meta as permanent", async () => {
    stubFeed({ error: { code: 100, message: "Invalid parameter" } }, 400);
    await expect(publishText("Hello")).rejects.toBeInstanceOf(PermanentError);
    await expect(publishText("Hello")).rejects.toThrow(/Invalid parameter/);
  });

  it("sends once and reports an answer without a post id as unconfirmed", async () => {
    const calls = stubFeed({});
    await expect(publishText("Hello")).rejects.toMatchObject({ kind: "transient", phase: "commit_uncertain" });
    expect(calls).toHaveLength(1);
  });
});

describe("meta.publishStory (STORY1)", () => {
  it("IG: STORIES container -> status FINISHED -> media_publish", async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, body: String(init?.body ?? "") });
        if (url.includes("/media_publish")) return new Response(REC.igMedia, { status: 200 });
        if (url.includes("?fields=status_code")) return new Response(REC.igFinished, { status: 200 });
        return new Response(REC.igContainer, { status: 200 });
      }),
    );
    const h = await metaProvider.publishStory!({
      tokens,
      accountId: "IGID",
      mediaUrl: "https://cdn/card.jpg",
      channelMetadata: { subKind: "instagram" },
    });
    expect(h.providerHandle).toBe(REC.igMediaId);
    const create = calls.find((c) => c.url.includes("/IGID/media") && !c.url.includes("media_publish"));
    expect(create?.body).toContain("media_type=STORIES");
    expect(create?.body).toContain("image_url=");
    expect(calls.every((c) => !c.url.includes("/photo_stories"))).toBe(true);
  });

  it("FB: unpublished photo -> photo_stories", async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, body: String(init?.body ?? "") });
        if (url.includes("/photo_stories")) return new Response(REC.fbStory, { status: 200 });
        return new Response(REC.fbStoryPhoto, { status: 200 });
      }),
    );
    const h = await metaProvider.publishStory!({
      tokens,
      accountId: "PAGE",
      mediaUrl: "https://cdn/card.jpg",
      channelMetadata: { subKind: "facebook_page" },
    });
    expect(h.providerHandle).toBe(postOf(REC.fbStory));
    const photo = calls.find((c) => c.url.includes("/PAGE/photos"));
    expect(photo?.body).toContain("published=false");
    const story = calls.find((c) => c.url.includes("/photo_stories"));
    expect(story?.body).toContain(`photo_id=${REC.fbStoryPhotoId}`);
  });

  it.each([
    ["instagram", "image", "/IGID/media", true], ["instagram", "image", "?fields=status_code", true], ["instagram", "image", "/media_publish", false],
    ["facebook_page", "image", "/photos", true], ["facebook_page", "image", "/photo_stories", false],
    ["facebook_page", "video", "upload_phase=start", true], ["facebook_page", "video", "upload_phase=finish", false],
  ] as const)("marks a dropped connection on %s %s at %s as not yet published: %s", async (subKind, mediaKind, failAt, beforePublish) => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(failAt) && !(failAt === "/IGID/media" && url.includes("media_publish"))) throw Object.assign(new TypeError("socket closed"), { code: "ECONNRESET" });
      if (url.includes("upload_phase=start")) return Response.json({ video_id: "1", upload_url: "https://rupload.facebook.com/x" });
      if (url.includes("?fields=status")) return Response.json({ status_code: "FINISHED", status: { video_status: "ready", uploading_phase: { status: "complete" }, processing_phase: { status: "complete" } } });
      return Response.json({ id: "1", success: true });
    }));
    const error = await metaProvider.publishStory!({ tokens, accountId: "IGID", mediaUrl: "https://cdn/x", mediaKind, channelMetadata: { subKind } }).catch((e) => e);
    const { isAmbiguousSendError } = await import("@/lib/platforms/errors");
    expect(error).toMatchObject({ code: "ECONNRESET" });
    expect(isAmbiguousSendError(error)).toBe(!beforePublish);
  });

  it("IG: surfaces a container ERROR as a permanent failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("?fields=status_code")) return new Response(JSON.stringify({ status_code: "ERROR" }), { status: 200 });
        return new Response(REC.igContainer, { status: 200 });
      }),
    );
    await expect(
      metaProvider.publishStory!({ tokens, accountId: "IGID", mediaUrl: "https://cdn/card.jpg", channelMetadata: { subKind: "instagram" } }),
    ).rejects.toBeInstanceOf(PermanentError);
  });
});

// IGFU1: a channel connected ONLY via Instagram Business Login carries an IG-Login token
// (messagingToken) and an EMPTY Facebook page token — publishing must route to graph.instagram.com
// (IG_GRAPH_BASE) with that token. A channel that still has a Facebook page token publishes on
// graph.facebook.com exactly as before (byte-for-byte unchanged).
describe("meta.publish — IG-Login single-login routing (IGFU1)", () => {
  const igTokens = { accessToken: "", messagingToken: "IGQW_pub" };

  function captureFetch() {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, body: String(init?.body ?? "") });
        if (url.includes("/media_publish")) return new Response(REC.igMedia, { status: 200 });
        if (url.includes("?fields=status_code")) return new Response(REC.igFinished, { status: 200 });
        return new Response(REC.igContainer, { status: 200 });
      }),
    );
    return calls;
  }

  it("IG-Login-only reel: container + media_publish hit graph.instagram.com with the IG-Login token", async () => {
    const calls = captureFetch();
    const handle = await metaProvider.publish({
      tokens: igTokens,
      accountId: "IGID",
      request: { format: "reel", media: [{ mediaId: "m" }], caption: "hi" },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect(handle.providerHandle).toBe(REC.igMediaId);
    // every publish-flow edge must be on the IG host (with the configured IG version), never on graph.facebook.com
    expect(calls.every((c) => c.url.startsWith(IG_GRAPH_BASE))).toBe(true);
    expect(calls.some((c) => c.url === `${IG_GRAPH_BASE}/IGID/media`)).toBe(true);
    expect(calls.some((c) => c.url === `${IG_GRAPH_BASE}/IGID/media_publish`)).toBe(true);
    expect(calls.some((c) => c.url.includes("graph.facebook.com"))).toBe(false);
    // the IG-Login messaging token (not the empty FB token) carries the calls
    const create = calls.find((c) => c.url === `${IG_GRAPH_BASE}/IGID/media`)!;
    expect(decodeURIComponent(create.body)).toContain("access_token=IGQW_pub");
    const publish = calls.find((c) => c.url === `${IG_GRAPH_BASE}/IGID/media_publish`)!;
    expect(decodeURIComponent(publish.body)).toContain("access_token=IGQW_pub");
  });

  it("IG-Login-only feed_post (image): container on graph.instagram.com with the IG-Login token", async () => {
    const calls = captureFetch();
    await metaProvider.publish({
      tokens: igTokens,
      accountId: "IGID",
      request: { format: "feed_post", media: [{ mediaId: "m" }], caption: "hi" },
      mediaUrls: ["https://cdn/x.jpg"],
    });
    expect(calls.some((c) => c.url === `${IG_GRAPH_BASE}/IGID/media`)).toBe(true);
    expect(calls.some((c) => c.url === `${IG_GRAPH_BASE}/IGID/media_publish`)).toBe(true);
    expect(calls.some((c) => c.url.includes("graph.facebook.com"))).toBe(false);
  });

  it("IG-Login-only story: STORIES container + media_publish hit graph.instagram.com", async () => {
    const calls = captureFetch();
    const h = await metaProvider.publishStory!({
      tokens: igTokens,
      accountId: "IGID",
      mediaUrl: "https://cdn/card.jpg",
      channelMetadata: { subKind: "instagram" },
    });
    expect(h.providerHandle).toBe(REC.igMediaId);
    expect(calls.every((c) => c.url.startsWith(IG_GRAPH_BASE))).toBe(true);
    expect(calls.some((c) => c.url === `${IG_GRAPH_BASE}/IGID/media`)).toBe(true);
    expect(calls.some((c) => c.url === `${IG_GRAPH_BASE}/IGID/media_publish`)).toBe(true);
    const create = calls.find((c) => c.url === `${IG_GRAPH_BASE}/IGID/media`)!;
    expect(decodeURIComponent(create.body)).toContain("media_type=STORIES");
    expect(decodeURIComponent(create.body)).toContain("access_token=IGQW_pub");
  });

  it("FB-token IG channel still publishes on graph.facebook.com unchanged (even with a messaging token present)", async () => {
    const calls = captureFetch();
    await metaProvider.publish({
      // a channel that was FB-login-connected AND later augmented with an IG-Login messaging token:
      // the FB page token is present, so publishing MUST stay on graph.facebook.com with it.
      tokens: { accessToken: "FBPAGE", messagingToken: "IGQW_pub" },
      accountId: "IGID",
      request: { format: "reel", media: [{ mediaId: "m" }], caption: "hi" },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect(calls.every((c) => c.url.startsWith(GRAPH_API_BASE))).toBe(true);
    expect(calls.some((c) => c.url.includes("graph.instagram.com"))).toBe(false);
    const create = calls.find((c) => c.url === `${GRAPH_API_BASE}/IGID/media`)!;
    expect(decodeURIComponent(create.body)).toContain("access_token=FBPAGE");
  });
});

// A success that names no result: the post may already be live.
const UNREADABLE = [["an empty body", ""], ["cut-off JSON", '{"id":"17'], ["JSON without an id", "{}"], ["null", "null"]] as const;
const FB = { subKind: "facebook_page" };
const post = (format: string, mediaKind?: string, channelMetadata: Record<string, unknown> = FB) => () => metaProvider.publish({
  tokens, accountId: "ACCT", channelMetadata, mediaUrls: format === "text" ? [] : ["https://cdn/x"],
  request: { format, media: format === "text" ? [] : [{ mediaId: "m" }], caption: "hi", options: mediaKind ? { mediaKind } : {} },
});
const story = (mediaKind: "image" | "video", subKind: string) => () => metaProvider.publishStory!({
  tokens, accountId: "ACCT", mediaUrl: "https://cdn/x", mediaKind, channelMetadata: { subKind },
});
/** Publishing step: its name, the run, and the address of the request after which the post can be visible. */
const STEPS: [string, "Facebook" | "Instagram", () => Promise<unknown>, string][] = [
  ["Page text post", "Facebook", post("text"), "/feed"],
  ["Page photo", "Facebook", post("feed_post", "image"), "/photos"],
  ["Page video", "Facebook", post("feed_post", "video"), "/videos"],
  ["Page video Story finish", "Facebook", story("video", "facebook_page"), "upload_phase=finish"],
  ["Page photo Story", "Facebook", story("image", "facebook_page"), "/photo_stories"],
  ["Instagram feed", "Instagram", post("feed_post", undefined, { subKind: "instagram" }), "/media_publish"],
  ["Instagram reel", "Instagram", post("reel", undefined, { subKind: "instagram" }), "/media_publish"],
  ["Instagram Story", "Instagram", story("image", "instagram"), "/media_publish"],
];

function answerLastStep(last: string, reply: string, status = 200, headers?: Record<string, string>) {
  vi.stubEnv("META_PUBLISH_POLL_DELAY_MS", "0");
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes(last)) return new Response(reply, { status, headers });
    if (url.includes("upload_phase=start")) return Response.json(REC.fbReelStart);
    if (url === REC.fbReelStart.upload_url) return new Response(REC.fbReelUpload);
    if (url.includes("?fields=status_code")) return new Response(REC.igFinished);
    if (url.includes("?fields=status")) return Response.json({ status: { uploading_phase: { status: "complete" } } });
    if (url.endsWith("/photos")) return new Response(REC.fbStoryPhoto);
    return new Response(REC.igContainer);
  }));
}

describe("meta.publish — answer to the publishing step", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(STEPS.flatMap(([step, network, run, last]) => UNREADABLE.map(([what, reply]) => [step, what, network, run, last, reply] as const)))(
    "%s: a 200 with %s is unconfirmed", async (_step, _what, network, run, last, reply) => {
      answerLastStep(last, reply);
      await expect(run()).rejects.toMatchObject({ kind: "transient", phase: "commit_uncertain", message: `${network} did not confirm the post (200).` });
    });

  it.each(STEPS)("%s: a 503 asking to wait does not prove that nothing was published", async (_step, network, run, last) => {
    answerLastStep(last, "", 503, { "retry-after": "60" });
    await expect(run()).rejects.toMatchObject({ kind: "transient", phase: "commit_uncertain", message: `${network} did not confirm the post (503).` });
  });

  it.each(STEPS.flatMap(([step, , run, last]) => ([[190, TokenInvalidError], [10, PermissionError], [100, PermanentError]] as const)
    .map(([code, kind]) => [step, code, run, last, kind] as const)))(
    "%s: a 200 refusing with code %s keeps its class", async (_step, code, run, last, kind) => {
      answerLastStep(last, body({ error: { code, message: "refused" } }));
      await expect(run()).rejects.toBeInstanceOf(kind);
    });

  it.each(STEPS.filter(([, , , last]) => last === "/photo_stories" || last === "upload_phase=finish"))(
    "%s: success false is a refusal", async (_step, _network, run, last) => {
      answerLastStep(last, body({ success: false }));
      await expect(run()).rejects.toBeInstanceOf(PermanentError);
    });

  it("Page reel finish with an unreadable 200 stays published under the video id", async () => {
    answerLastStep("upload_phase=finish", "");
    await expect(post("reel")()).resolves.toEqual({ providerHandle: REC.fbReelStart.video_id });
  });

  it.each([["Page reel start", post("reel"), "upload_phase=start"], ["Instagram container", post("feed_post", undefined, {}), "/media"]] as const)(
    "%s: nothing is visible yet, so an unreadable 200 is a plain failure", async (_step, run, last) => {
      answerLastStep(last, "");
      await expect(run()).rejects.toBeInstanceOf(PermanentError);
    });
});
