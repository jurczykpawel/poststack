import { describe, it, expect, afterEach, vi } from "vitest";
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "8.8.8.8", family: 4 }] }));
vi.mock("@/lib/net/safe-fetch", async (original) => {
  const actual = await original<typeof import("@/lib/net/safe-fetch")>();
  return { ...actual, safeFetch: async (url: string, init: RequestInit, opts: Parameters<typeof actual.safeFetch>[2]) => {
    await actual.assertSafeUrl(url, opts);
    return fetch(url, init);
  } };
});
import { linkedinProvider } from "./linkedin";
import { isProvider } from "./index";
import { PermanentError, PermissionError, RateLimitedError, TokenInvalidError, TransientError } from "./errors";
import docs from "../../../tests/fixtures/provider-docs/publish-responses.json";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const tokens = { accessToken: "AT", refreshToken: "RT" };

describe("linkedin provider", () => {
  it("is registered + refreshable + article capability", () => {
    expect(isProvider("linkedin")).toBe(true);
    expect(linkedinProvider.requiresTokenRefresh()).toBe(true);
    expect(linkedinProvider.capabilities().map((c) => c.format)).toContain("article");
  });

  it("refreshToken exchanges via LinkedIn token endpoint", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ access_token: "n", expires_in: 5184000 }), { status: 200 })));
    expect((await linkedinProvider.refreshToken(tokens)).accessToken).toBe("n");
  });

  it("healthCheck returns sub", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ sub: "li_1", name: "Me" }), { status: 200 })));
    expect((await linkedinProvider.healthCheck(tokens)).accountId).toBe("li_1");
  });

  it("healthCheck 401 -> TokenInvalidError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "x" }), { status: 401 })));
    await expect(linkedinProvider.healthCheck(tokens)).rejects.toBeInstanceOf(TokenInvalidError);
  });
});

type Call = { url: string; method: string; body: string };

/** Posts, Images and Videos API stub; `over` replaces single answers. */
function stubRest(over: (url: string, method: string) => Response | undefined = () => undefined): Call[] {
  const calls: Call[] = [];
  let images = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : "" });
    const forced = over(url, method);
    if (forced) return forced;
    if (url.endsWith("/rest/images?action=initializeUpload")) { images++; return Response.json({ value: { image: `urn:li:image:I${images}`, uploadUrl: `https://www.linkedin.com/dms-uploads/I${images}` } }); }
    if (url.endsWith("/rest/videos?action=initializeUpload")) return Response.json({ value: { video: "urn:li:video:V1", uploadToken: "", uploadInstructions: [{ firstByte: 0, lastByte: 2, uploadUrl: "https://www.linkedin.com/dms-uploads/V1" }] } });
    if (url.endsWith("finalizeUpload")) return new Response(null);
    if (url.includes("dms-uploads")) return new Response(null, { status: 201, headers: { etag: '"p1"' } });
    if (url.includes("/rest/videos/")) return Response.json(docs.linkedin.video.body);
    if (url.endsWith("/rest/posts")) return new Response(null, docs.linkedin.restPost);
    if (method === "HEAD") return new Response(null, { headers: { "content-length": "3" } });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-length": "3" } });
  }));
  return calls;
}

function publish(format: string, { caption = "hi", count = 0, page = false } = {}) {
  return linkedinProvider.publish({
    tokens, accountId: "li_1", channelMetadata: page ? { subKind: "organization" } : {},
    request: { format, caption, title: "A (title) #1", media: Array.from({ length: count }, () => ({ mediaId: "m" })), options: { articleUrl: "https://example.com/a" } },
    mediaUrls: Array.from({ length: count }, (_, i) => `https://cdn.example/${i}`),
    mediaKinds: Array.from({ length: count }, () => (format === "video" ? "video" : "image")),
  });
}

const posts = (calls: Call[]) => calls.filter((c) => c.url === "https://api.linkedin.com/rest/posts").map((c) => JSON.parse(c.body));
const envelope = (author: string, commentary: string) => ({
  author, commentary, visibility: "PUBLIC", lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
  distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
});
const MEMBER = "urn:li:person:li_1";

describe("linkedin Posts and Images API", () => {
  it("sends a text post to rest/posts and returns x-restli-id", async () => {
    const calls = stubRest();
    expect((await publish("text")).providerHandle).toBe(docs.linkedin.restPost.headers["x-restli-id"]);
    expect(calls).toHaveLength(1);
    expect(posts(calls)).toEqual([envelope(MEMBER, "hi")]);
  });

  it.each([
    { count: 1, page: false, content: { media: { id: "urn:li:image:I1" } } },
    { count: 9, page: false, content: { multiImage: { images: Array.from({ length: 9 }, (_, i) => ({ id: `urn:li:image:I${i + 1}` })) } } },
    { count: 1, page: true, content: { media: { id: "urn:li:image:I1" } } },
  ])("uploads $count image(s) before one post (page: $page)", async ({ count, page, content }) => {
    const calls = stubRest();
    const author = page ? "urn:li:organization:li_1" : MEMBER;
    await publish("image", { count, page });
    expect(posts(calls)).toEqual([{ ...envelope(author, "hi"), content }]);
    const inits = calls.filter((c) => c.url.includes("/rest/images?")).map((c) => JSON.parse(c.body));
    expect(inits).toEqual(Array.from({ length: count }, () => ({ initializeUploadRequest: { owner: author } })));
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(count);
    expect(calls.at(-1)!.url).toBe("https://api.linkedin.com/rest/posts");
  });

  const typed = "Test (a) [b] {c} a_b *d* ~e @f <g> h|i C:\\x #ai #żółw # 1";
  const little = "Test \\(a\\) \\[b\\] \\{c\\} a\\_b \\*d\\* \\~e \\@f \\<g\\> h\\|i C:\\\\x #ai #żółw \\# 1";

  it.each([["text", 0], ["image", 1], ["video", 1], ["article", 1]] as const)("shows a %s description as typed and keeps hashtags", async (format, count) => {
    const calls = stubRest();
    await publish(format, { caption: typed, count });
    expect(posts(calls)[0].commentary).toBe(little);
    if (format === "article") expect(posts(calls)[0].content.article).toMatchObject({ title: "A (title) #1", description: typed });
  });

  it.each([
    ["#2027 #Łódź2", "#2027 #Łódź2"],
    ["## #, C# end#", "\\#\\# \\#, C\\# end\\#"],
    ["#web_dev", "{hashtag|\\#|web\\_dev}"],
  ])("formats %s", async (caption, expected) => {
    const calls = stubRest();
    await publish("text", { caption });
    expect(posts(calls)[0].commentary).toBe(expected);
  });

  it.each(["text", "image", "video", "article"])("treats an accepted %s post without x-restli-id as uncertain and sends it once", async (format) => {
    const calls = stubRest((u) => u.endsWith("/rest/posts") ? new Response(null, { status: 201 }) : undefined);
    const error = await publish(format, { count: format === "text" ? 0 : 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransientError);
    expect((error as TransientError).phase).toBe("commit_uncertain");
    expect(posts(calls)).toHaveLength(1);
  });

  it.each([
    [429, "initializeUpload", RateLimitedError], [500, "initializeUpload", TransientError],
    [429, "dms-uploads", RateLimitedError], [503, "dms-uploads", TransientError],
  ] as const)("retries %i at %s without creating a post", async (status, step, type) => {
    const calls = stubRest((u) => u.includes(step) ? Response.json({ message: "no" }, { status }) : undefined);
    const error = await publish("image", { count: 1 }).catch((e: unknown) => e) as TransientError;
    expect(error).toBeInstanceOf(type);
    expect(error.phase).toBe("pre_commit");
    expect(posts(calls)).toHaveLength(0);
  });

  it("an image format with no mediaUrls is a permanent error", async () => {
    stubRest();
    await expect(publish("image")).rejects.toThrow(/needs media/);
  });
});

describe("linkedin several files", () => {
  it("uploads nothing when one of them turns out to be a video", async () => {
    const calls = stubRest();
    await expect(linkedinProvider.publish({
      tokens, accountId: "li_1", channelMetadata: {},
      request: { format: "image", media: [{ mediaId: "a" }, { mediaId: "b" }] },
      mediaUrls: ["https://cdn.example/a", "https://cdn.example/b"], mediaKinds: ["image", "video"],
    })).rejects.toThrow("Several files in one post must all be photos (up to 9).");
    expect(calls).toHaveLength(0);
  });
});

describe("linkedin video processing", () => {
  const status = (value: string) => Response.json({ ...docs.linkedin.video.body, status: value });
  const isStatus = (url: string) => url === "https://api.linkedin.com/rest/videos/urn%3Ali%3Avideo%3AV1";
  const fast = () => { vi.stubEnv("LINKEDIN_PUBLISH_POLL_DELAY_MS", "0"); vi.stubEnv("LINKEDIN_PUBLISH_POLL_ATTEMPTS", "3"); };

  it("waits until the video is AVAILABLE before creating the post", async () => {
    fast();
    let checks = 0;
    const calls = stubRest((u) => isStatus(u) && ++checks < 3 ? status("PROCESSING") : undefined);
    await publish("video", { count: 1 });
    expect(calls.filter((c) => isStatus(c.url))).toHaveLength(3);
    expect(posts(calls)).toEqual([{ ...envelope(MEMBER, "hi"), content: { media: { id: "urn:li:video:V1" } } }]);
    expect(calls.at(-1)!.url).toBe("https://api.linkedin.com/rest/posts");
  });

  it("PROCESSING_FAILED is permanent, in words for the customer", async () => {
    fast();
    const calls = stubRest((u) => isStatus(u) ? status("PROCESSING_FAILED") : undefined);
    const error = await publish("video", { count: 1 }).catch((e: unknown) => e) as Error;
    expect(error).toBeInstanceOf(PermanentError);
    expect(error.message).toBe("LinkedIn could not process this video. Check the file format and size, then upload it again.");
    expect(posts(calls)).toHaveLength(0);
  });

  it.each([
    ["still processing", () => status("PROCESSING")],
    ["unreachable", () => { throw new TypeError("fetch failed"); }],
  ])("a status that stays %s is retried later, before any post", async (_name, answer) => {
    fast();
    const calls = stubRest((u) => isStatus(u) ? answer() : undefined);
    const error = await publish("video", { count: 1 }).catch((e: unknown) => e) as TransientError;
    expect(error).toBeInstanceOf(TransientError);
    expect(error.phase).toBe("pre_commit");
    expect(calls.filter((c) => isStatus(c.url))).toHaveLength(3);
    expect(posts(calls)).toHaveLength(0);
  });

  it.each([429, 503])("keeps checking after a %i on the status, without a second upload", async (code) => {
    fast();
    let checks = 0;
    const calls = stubRest((u) => isStatus(u) && ++checks === 1 ? Response.json({ message: "later" }, { status: code }) : undefined);
    await publish("video", { count: 1 });
    expect(calls.filter((c) => isStatus(c.url))).toHaveLength(2);
    expect(calls.filter((c) => c.url.endsWith("/rest/videos?action=initializeUpload"))).toHaveLength(1);
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(posts(calls)).toHaveLength(1);
  });

  it.each([400, 401, 403, 404])("publishes right away when reading the status answers %i", async (code) => {
    fast();
    const calls = stubRest((u) => isStatus(u) ? Response.json({ message: "forbidden" }, { status: code }) : undefined);
    await publish("video", { count: 1 });
    expect(calls.filter((c) => isStatus(c.url))).toHaveLength(1);
    expect(posts(calls)).toHaveLength(1);
  });
});

describe("linkedin lost connection", () => {
  const drop = () => { throw new TypeError("fetch failed"); };

  it.each(["initializeUpload", "dms-uploads"])("is safe to run again when it drops at %s", async (step) => {
    const calls = stubRest((url) => url.includes(step) ? drop() : undefined);
    const error = await publish("image", { count: 1 }).catch((e: unknown) => e) as TransientError;
    expect(error).toBeInstanceOf(TransientError);
    expect(error.phase).toBe("pre_commit");
    expect(posts(calls)).toHaveLength(0);
  });

  it.each([
    ["reading the file size", (_url: string, method: string) => method === "HEAD"],
    ["initialization", (url: string) => url.includes("initializeUpload")],
    ["reading a part of the file", (url: string, method: string) => url.startsWith("https://cdn.example") && method === "GET"],
    ["sending a part", (url: string) => url.includes("dms-uploads")],
    ["finalization", (url: string) => url.includes("finalizeUpload")],
  ])("a video is safe to run again when it drops at %s", async (_name, at) => {
    const calls = stubRest((url, method) => at(url, method) ? drop() : undefined);
    const error = await publish("video", { count: 1 }).catch((e: unknown) => e) as TransientError;
    expect(error).toBeInstanceOf(TransientError);
    expect(error.phase).toBe("pre_commit");
    expect(posts(calls)).toHaveLength(0);
  });

  it("a video stays uncertain once the post request has started", async () => {
    stubRest((url) => url.endsWith("/rest/posts") ? drop() : undefined);
    await expect(publish("video", { count: 1 })).rejects.toBeInstanceOf(TypeError);
  });

  it("keeps a refusal answered with a null body", async () => {
    const calls = stubRest((url) => url.includes("initializeUpload") ? new Response("null", { status: 403 }) : undefined);
    await expect(publish("image", { count: 1 })).rejects.toBeInstanceOf(PermissionError);
    expect(posts(calls)).toHaveLength(0);
  });

  it("stays uncertain once the post request has started", async () => {
    stubRest((url) => url.endsWith("/rest/posts") ? drop() : undefined);
    const error = await publish("text").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
  });

  it("returns the address of the new post", async () => {
    stubRest();
    const id = docs.linkedin.restPost.headers["x-restli-id"];
    expect((await publish("text")).url).toBe(`https://www.linkedin.com/feed/update/${id}/`);
  });
});

describe("linkedin PDF document", () => {
  const urn = docs.linkedin.documentUpload.body.value.document;
  const upload = docs.linkedin.documentUpload.body.value.uploadUrl;
  const isStatus = (url: string) => url === `https://api.linkedin.com/rest/documents/${encodeURIComponent(urn)}`;
  const status = (value: string) => Response.json({ ...docs.linkedin.document.body, status: value });
  const fast = () => { vi.stubEnv("LINKEDIN_PUBLISH_POLL_DELAY_MS", "0"); vi.stubEnv("LINKEDIN_PUBLISH_POLL_ATTEMPTS", "3"); };
  const stubDocs = (over: (url: string) => Response | undefined = () => undefined) => stubRest((url) =>
    over(url) ?? (url.endsWith("/rest/documents?action=initializeUpload") ? Response.json(docs.linkedin.documentUpload.body)
      : isStatus(url) ? status("AVAILABLE") : undefined));
  const send = (request: Partial<Parameters<typeof linkedinProvider.publish>[0]["request"]> = {}, { page = false, kinds = ["document"] } = {}) =>
    linkedinProvider.publish({
      tokens, accountId: "li_1", channelMetadata: page ? { subKind: "organization" } : {},
      request: { format: "document", caption: "hi", title: "Guide", media: kinds.map(() => ({ mediaId: "m" })), ...request },
      mediaUrls: kinds.map((_, i) => `https://cdn.example/${i}.pdf`), mediaKinds: kinds,
    });

  it.each([[false, MEMBER], [true, "urn:li:organization:li_1"]])("uploads, waits and posts it (page: %s)", async (page, author) => {
    const calls = stubDocs();
    expect((await send({}, { page })).providerHandle).toBe(docs.linkedin.restPost.headers["x-restli-id"]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://api.linkedin.com/rest/documents?action=initializeUpload",
      "GET https://cdn.example/0.pdf", `PUT ${upload}`,
      `GET https://api.linkedin.com/rest/documents/${encodeURIComponent(urn)}`,
      "POST https://api.linkedin.com/rest/posts",
    ]);
    expect(JSON.parse(calls[0]!.body)).toEqual({ initializeUploadRequest: { owner: author } });
    expect(posts(calls)).toEqual([{ ...envelope(author, "hi"), content: { media: { id: urn, title: "Guide" } } }]);
  });

  it("reads a file larger than the image limit", async () => {
    const size = 17 * 1024 * 1024;
    const calls = stubDocs((url) => url.endsWith("0.pdf") ? new Response(new Uint8Array(size)) : undefined);
    await send();
    expect(posts(calls)).toHaveLength(1);
  });

  it("refuses to send the file to a host outside LinkedIn", async () => {
    const calls = stubDocs((url) => url.endsWith("initializeUpload") ? Response.json({ value: { document: urn, uploadUrl: "https://evil.example/u" } }) : undefined);
    await expect(send()).rejects.toBeInstanceOf(PermanentError);
    expect(calls).toHaveLength(1);
  });

  it("PROCESSING_FAILED is permanent and names the limits", async () => {
    fast();
    const calls = stubDocs((url) => isStatus(url) ? status("PROCESSING_FAILED") : undefined);
    const error = await send().catch((e: unknown) => e) as Error;
    expect(error).toBeInstanceOf(PermanentError);
    expect(error.message).toBe("LinkedIn could not process this document. Check the file (a PDF up to 100 MB and 300 pages), then upload it again.");
    expect(posts(calls)).toHaveLength(0);
  });

  it.each(["WAITING_UPLOAD", "PROCESSING"])("a status that stays %s is retried later, before any post", async (value) => {
    fast();
    const calls = stubDocs((url) => isStatus(url) ? status(value) : undefined);
    const error = await send().catch((e: unknown) => e) as TransientError;
    expect(error).toBeInstanceOf(TransientError);
    expect(error.phase).toBe("pre_commit");
    expect(error.message).toBe("LinkedIn is still processing the document");
    expect(calls.filter((c) => isStatus(c.url))).toHaveLength(3);
    expect(posts(calls)).toHaveLength(0);
  });

  it.each([400, 401, 403, 404])("publishes right away when reading the status answers %i", async (code) => {
    fast();
    const calls = stubDocs((url) => isStatus(url) ? Response.json({ message: "forbidden" }, { status: code }) : undefined);
    await send();
    expect(calls.filter((c) => isStatus(c.url))).toHaveLength(1);
    expect(posts(calls)).toHaveLength(1);
  });

  it.each([
    ["two files", {}, ["document", "document"], /allows <= 1 media/],
    ["no file", {}, [], /needs >= 1 media/],
    ["an image", {}, ["image"], /supports document media only/],
    ["no title", { title: undefined }, ["document"], /title is required/],
    ["a long text", { caption: "a".repeat(3001) }, ["document"], /caption exceeds 3000 chars/],
  ])("refuses %s before calling LinkedIn", async (_name, request, kinds, message) => {
    const calls = stubDocs();
    await expect(send(request, { kinds })).rejects.toThrow(message);
    expect(calls).toHaveLength(0);
  });
});
