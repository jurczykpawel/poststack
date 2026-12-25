import { RateLimitedError } from "./errors";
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
      const response = await fetch(url, { ...init, redirect: "error" });
      if (url.includes("cdn") && !url.includes("cover") && response.ok) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (init?.method === "HEAD") return new Response(null, { headers: { "content-length": String(bytes.length) } });
        const range = new Headers(init?.headers).get("range");
        if (range) return new Response(bytes, { status: 206, headers: { "content-range": `bytes ${range.slice(6)}/${bytes.length}`, "content-length": String(bytes.length) } });
      }
      return response;
    },
  };
});

import { youtubeProvider } from "./youtube";
import { youtubeFormat } from "./youtube-format";
import ytRec from "./__fixtures__/recorded/youtube-upload-unlisted.json";
// PROVFIX1: the videos.insert resource YouTube returned on 2026-11-04 (resumable upload, final PUT).
const YT_VIDEO = JSON.stringify(ytRec.exchanges.find((e) => e.method === "PUT")!.body);
const YT_ID = ytRec.providerHandle;
import { isProvider } from "./index";
import { TokenInvalidError } from "./errors";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const tokens = { accessToken: "AT", refreshToken: "RT" };

describe("youtube provider", () => {
  it("is registered + refreshable", () => {
    expect(isProvider("youtube")).toBe(true);
    expect(youtubeProvider.requiresTokenRefresh()).toBe(true);
    expect(youtubeProvider.capabilities().map((c) => c.format)).toContain("short");
  });

  it("refreshToken exchanges via Google token endpoint", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "cid");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "secret");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ access_token: "new", expires_in: 3600 }), { status: 200 })),
    );
    const t = await youtubeProvider.refreshToken(tokens);
    expect(t.accessToken).toBe("new");
    expect(t.refreshToken).toBe("RT");
  });

  it("healthCheck returns the channel id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ items: [{ id: "UC123" }] }), { status: 200 })),
    );
    expect((await youtubeProvider.healthCheck(tokens)).accountId).toBe("UC123");
  });

  it("healthCheck throws TokenInvalidError on 401", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "x" } }), { status: 401 })));
    await expect(youtubeProvider.healthCheck(tokens)).rejects.toBeInstanceOf(TokenInvalidError);
  });

  it("healthCheck returns the channel avatar from snippet thumbnails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ items: [{ id: "UC1", snippet: { title: "T", thumbnails: { default: { url: "https://yt.test/a.jpg" } } } }] }), { status: 200 }),
      ),
    );
    expect((await youtubeProvider.healthCheck(tokens)).avatarUrl).toBe("https://yt.test/a.jpg");
  });

  it("healthCheck returns the channel handle from snippet.customUrl", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ items: [{ id: "UC1", snippet: { title: "T", customUrl: "@techskills" } }] }), { status: 200 }),
      ),
    );
    expect((await youtubeProvider.healthCheck(tokens)).handle).toBe("@techskills");
  });

  it("healthCheck gives an actionable error when the Google account has no YouTube channel", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 401, message: "Unauthorized", errors: [{ reason: "youtubeSignupRequired" }] } }), { status: 401 }),
      ),
    );
    await expect(youtubeProvider.healthCheck(tokens)).rejects.toThrowError(/no YouTube channel/i);
  });

  it("healthCheck authenticates with the Bearer header, not a ?access_token= query param (Google removed it → 401)", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ items: [{ id: "UC1" }] }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    await youtubeProvider.healthCheck(tokens);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(String(url)).not.toContain("access_token=");
    expect((init?.headers as Record<string, string>)?.authorization).toBe("Bearer AT");
  });

  it("publish does a resumable upload: download bytes -> init (Location) -> PUT -> video id", async () => {
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({ url, method });
        if (url === "https://cdn/x.mp4") {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }); // the video bytes
        }
        if (url.includes("/upload/youtube/v3/videos")) {
          // resumable init → return the session URI in Location
          return new Response("{}", { status: 200, headers: { location: "https://upload.googleapis.com/sess1" } });
        }
        if (url === "https://upload.googleapis.com/sess1") {
          return new Response(YT_VIDEO, { status: 200 }); // PUT result
        }
        return new Response("{}", { status: 200 });
      }),
    );
    const h = await youtubeProvider.publish({
      tokens,
      accountId: "UC",
      request: { format: "short", media: [{ mediaId: "m" }], title: "T", options: { privacyStatus: "unlisted" } },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect(h.providerHandle).toBe(YT_ID);
    expect(calls.some((c) => c.url.includes("/upload/youtube/v3/videos") && c.method === "POST")).toBe(true);
    expect(calls.some((c) => c.url === "https://upload.googleapis.com/sess1" && c.method === "PUT")).toBe(true);
  });

  // YTMETA1. Receiver contract = YouTube's videos.insert: `part` must name every resource part that
  // is sent, localizations need snippet.defaultLanguage, notifySubscribers is a query parameter.
  async function initOf(options: Record<string, unknown>) {
    type Sent = { snippet: Record<string, unknown>; status: Record<string, unknown>; recordingDetails?: unknown; localizations?: unknown };
    let init: { url: string; body: Sent } | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, req?: RequestInit) => {
      const url = String(input);
      if (url === "https://cdn/x.mp4") return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      if (url.includes("/upload/youtube/v3/videos")) {
        init = { url, body: JSON.parse(String(req?.body)) };
        return new Response("{}", { status: 200, headers: { location: "https://upload.googleapis.com/sess1" } });
      }
      if (url === "https://upload.googleapis.com/sess1") return new Response(YT_VIDEO, { status: 200 });
      return new Response("{}", { status: 200 });
    }));
    const run = youtubeProvider.publish({ tokens, accountId: "UC", request: { format: "video", media: [{ mediaId: "m" }], title: "T", options }, mediaUrls: ["https://cdn/x.mp4"] });
    return { run, init: () => init! };
  }

  it("sends license, embeddable, stats visibility, language, recording date and localizations in the parts YouTube expects [YTMETA1]", async () => {
    const { run, init } = await initOf({
      license: "creativeCommon", embeddable: false, publicStatsViewable: false, defaultLanguage: "pl",
      recordingDate: "2026-10-01T10:00:00.000Z", localizations: { en: { title: "Hello", description: "World" } },
    });
    await run;
    const { url, body } = init();
    const parts = new URL(url).searchParams.get("part")!.split(",").sort();
    expect(parts).toEqual(["localizations", "recordingDetails", "snippet", "status"]);
    expect(body.status).toMatchObject({ license: "creativeCommon", embeddable: false, publicStatsViewable: false });
    expect(body.snippet.defaultLanguage).toBe("pl");
    expect(body.recordingDetails).toEqual({ recordingDate: "2026-10-01T10:00:00.000Z" });
    expect(body.localizations).toEqual({ en: { title: "Hello", description: "World" } });
    expect(new URL(url).searchParams.has("notifySubscribers")).toBe(false);
  });

  it("keeps the part list and body unchanged when no YTMETA1 option is set", async () => {
    const { run, init } = await initOf({});
    await run;
    expect(new URL(init().url).searchParams.get("part")).toBe("snippet,status");
    expect(Object.keys(init().body).sort()).toEqual(["snippet", "status"]);
  });

  it("passes notifySubscribers=false as a query parameter, not in the body [YTMETA1]", async () => {
    const { run, init } = await initOf({ notifySubscribers: false });
    await run;
    expect(new URL(init().url).searchParams.get("notifySubscribers")).toBe("false");
    expect(JSON.stringify(init().body)).not.toContain("notifySubscribers");
  });

  it("refuses localizations without a default language before calling YouTube [YTMETA1]", async () => {
    const { run } = await initOf({ localizations: { en: { title: "Hello" } } });
    await expect(run).rejects.toThrow(/defaultLanguage/);
  });

  it("refuses to upload to a resumable Location on a non-Google host [PSA50]", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === "https://cdn/x.mp4") return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        if (url.includes("/upload/youtube/v3/videos"))
          return new Response("{}", { status: 200, headers: { location: "http://169.254.169.254/exfil" } });
        return new Response("{}", { status: 200 });
      }),
    );
    await expect(
      youtubeProvider.publish({
        tokens,
        accountId: "UC",
        request: { format: "short", media: [{ mediaId: "m" }], title: "T" },
        mediaUrls: ["https://cdn/x.mp4"],
      }),
    ).rejects.toThrow();
    expect(calls.some((u) => u.includes("169.254.169.254"))).toBe(false);
  });

  it("fails cleanly when the video download exceeds the size cap (no full-buffer OOM) [PSA52]", async () => {
    process.env.PROVIDER_DOWNLOAD_MAX_BYTES = "1"; // any real body exceeds it
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === "https://cdn/x.mp4") return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        return new Response("{}", { status: 200 });
      }),
    );
    try {
      await expect(
        youtubeProvider.publish({
          tokens,
          accountId: "UC",
          request: { format: "short", media: [{ mediaId: "m" }], title: "T" },
          mediaUrls: ["https://cdn/x.mp4"],
        }),
      ).rejects.toThrow();
      expect(calls.some((u) => u.includes("/upload/youtube/v3/videos"))).toBe(false); // never reached the upload
    } finally {
      delete process.env.PROVIDER_DOWNLOAD_MAX_BYTES;
    }
  });

  it("sets a custom thumbnail when options.coverUrl is provided", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url === "https://cdn/x.mp4") return new Response(new Uint8Array([1, 2]), { status: 200 });
        if (url.includes("/upload/youtube/v3/videos"))
          return new Response("{}", { status: 200, headers: { location: "https://upload.googleapis.com/sess" } });
        if (url === "https://upload.googleapis.com/sess") return new Response(YT_VIDEO, { status: 200 });
        if (url === "https://cdn/cover.png")
          return new Response(new Uint8Array([9]), { status: 200, headers: { "content-type": "image/png" } });
        if (url.includes("/upload/youtube/v3/thumbnails/set"))
          return new Response(JSON.stringify({ items: [{}] }), { status: 200 });
        return new Response("{}", { status: 200 });
      }),
    );
    const h = await youtubeProvider.publish({
      tokens,
      accountId: "UC",
      request: {
        format: "short",
        media: [{ mediaId: "m" }],
        title: "T",
        options: { coverUrl: "https://cdn/cover.png" },
      },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect(h.providerHandle).toBe(YT_ID);
    expect(calls.some((u) => u.includes(`/upload/youtube/v3/thumbnails/set?videoId=${YT_ID}`))).toBe(true);
  });

  it("sets status.containsSyntheticMedia from options.aiDisclosed when it is a boolean [AIDISC1]", async () => {
    let initBody: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://cdn/x.mp4") return new Response(new Uint8Array([1, 2]), { status: 200 });
        if (url.includes("/upload/youtube/v3/videos")) {
          initBody = JSON.parse(String(init?.body ?? "{}"));
          return new Response("{}", { status: 200, headers: { location: "https://upload.googleapis.com/sess" } });
        }
        if (url === "https://upload.googleapis.com/sess") return new Response(YT_VIDEO, { status: 200 });
        return new Response("{}", { status: 200 });
      }),
    );
    await youtubeProvider.publish({
      tokens,
      accountId: "UC",
      request: { format: "short", media: [{ mediaId: "m" }], title: "T", options: { aiDisclosed: true } },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect((initBody.status as { containsSyntheticMedia?: boolean }).containsSyntheticMedia).toBe(true);
  });

  it("omits containsSyntheticMedia entirely when options.aiDisclosed is not a boolean", async () => {
    let initBody: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://cdn/x.mp4") return new Response(new Uint8Array([1, 2]), { status: 200 });
        if (url.includes("/upload/youtube/v3/videos")) {
          initBody = JSON.parse(String(init?.body ?? "{}"));
          return new Response("{}", { status: 200, headers: { location: "https://upload.googleapis.com/sess" } });
        }
        if (url === "https://upload.googleapis.com/sess") return new Response(YT_VIDEO, { status: 200 });
        return new Response("{}", { status: 200 });
      }),
    );
    await youtubeProvider.publish({
      tokens,
      accountId: "UC",
      request: { format: "short", media: [{ mediaId: "m" }], title: "T" },
      mediaUrls: ["https://cdn/x.mp4"],
    });
    expect("containsSyntheticMedia" in (initBody.status as object)).toBe(false);
  });

  it("publish surfaces an init error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://cdn/x.mp4") return new Response(new Uint8Array([1]), { status: 200 });
        return new Response(JSON.stringify({ error: { message: "quota", errors: [{ reason: "quotaExceeded" }] } }), { status: 403 });
      }),
    );
    await expect(
      youtubeProvider.publish({
        tokens,
        accountId: "UC",
        request: { format: "short", media: [{ mediaId: "m" }], title: "T" },
        mediaUrls: ["https://cdn/x.mp4"],
      }),
    ).rejects.toBeInstanceOf(RateLimitedError);
  });
});

describe("youtubeFormat", () => {
  const rule = "YouTube Shorts must be square or vertical and up to 3 minutes long; choose video instead";
  const request = (format: string, auto = false) => ({ format, media: [{ mediaId: "m" }], options: auto ? { youtubeFormatMode: "auto" } : {} });
  const film = (durationSec: number | null, width: number | null, height: number | null) => [{ durationSec, width, height }];

  it.each([
    [60, 1080, 1920, "short"],
    [61, 1080, 1920, "short"],
    [180, 1080, 1920, "short"],
    [180.1, 1080, 1920, "video"],
    [181, 1080, 1920, "video"],
    [180, 1080, 1080, "short"],
    [180, 1080, 1350, "short"],
    [180, 1081, 1080, "video"],
    [45, 1920, 1080, "video"],
    [null, 1080, 1920, "video"],
    [45, null, null, "video"],
  ])("%s seconds %sx%s: auto picks %s, explicit short agrees", (duration, width, height, expected) => {
    const media = film(duration, width, height);
    expect(youtubeFormat(request("video", true), media)).toBe(expected);
    if (expected === "short") expect(youtubeFormat(request("short"), media)).toBe("short");
    else expect(() => youtubeFormat(request("short"), media)).toThrow(rule);
  });

  it("keeps an explicit video", () => {
    expect(youtubeFormat(request("video"), film(45, 1080, 1920))).toBe("video");
  });
});
