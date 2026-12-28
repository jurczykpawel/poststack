import { afterEach, describe, expect, it, vi } from "vitest";
import channel from "../__fixtures__/youtube/channel.json";
import uploads from "../__fixtures__/youtube/uploads.json";
import videos from "../__fixtures__/youtube/videos.json";
import type { InsightCredential } from "../types";
import { YouTubeApiError } from "@/lib/youtube/client";
import { youtubeInsightsConnector as connector } from "./transport";

const credential: InsightCredential = { transport: "youtube", token: "stored-token", accountKey: "UCchannel0", revision: "r1", budgetKey: "youtube:project" };
const query = { level: "account" as const, subjectKey: "UCchannel0", grain: "snapshot" as const, metrics: ["subscribers", "views"], from: "2026-12-25T00:00:00.000Z", to: "2026-12-26T00:00:00.000Z" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const stub = (...responses: Response[]) => {
  const http = vi.fn<typeof fetch>();
  for (const response of responses) http.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", http);
  return http;
};
const values = (observations: { subjectKey: string; metricKey: string; value: string | null }[]) => observations.map((o) => [o.subjectKey, o.metricKey, o.value]);
const failure = (reason: string, status = 403) => json({ error: { code: status, message: "refused", errors: [{ reason, domain: "youtube.quota" }] } }, status);
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("account", () => {
  it("reads lifetime totals as exact strings with one guarded request to a fixed host", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T20:00:00Z") });
    const http = stub(json(channel));
    const batch = await connector.fetch(credential, query);
    expect(values(batch.observations)).toEqual([["UCchannel0", "subscribers", "12300"], ["UCchannel0", "views", "90123456789012345678"]]);
    expect(batch.observations[0]).toMatchObject({ grain: "snapshot", period: "lifetime", snapshotDay: "2026-12-25", transport: "youtube", platform: "youtube" });
    expect(batch.postsCursor).toBe("UUchannel0:");
    const [url, init] = http.mock.calls[0];
    expect(String(url)).toBe("https://www.googleapis.com/youtube/v3/channels?part=statistics%2CcontentDetails&mine=true");
    expect(init).toMatchObject({ method: "GET", redirect: "error", headers: { Authorization: "Bearer stored-token" } });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
  it("uses the refreshed token", async () => {
    const http = stub(json(channel));
    await connector.fetch({ ...credential, fresh: async () => "fresh-token" }, query);
    expect(http.mock.calls[0][1]?.headers).toEqual({ Authorization: "Bearer fresh-token" });
  });
  it("has no subscriber value when the count is hidden", async () => {
    stub(json({ ...channel, items: [{ ...channel.items[0], statistics: { ...channel.items[0].statistics, hiddenSubscriberCount: true, subscriberCount: "0" } }] }));
    expect((await connector.fetch(credential, query)).observations.map((o) => o.metricKey)).toEqual(["views"]);
  });
  it.each([
    ["another channel", { items: [{ ...channel.items[0], id: "UCother" }] }],
    ["no channel", { items: [] }],
    ["no items", {}],
  ])("refuses a response with %s", async (_name, body) => {
    stub(json(body));
    await expect(connector.fetch(credential, query)).rejects.toMatchObject({ kind: "unknown" });
  });
  it("refuses an oversized body", async () => {
    stub(new Response("x".repeat(300 * 1024)));
    await expect(connector.fetch(credential, query)).rejects.toMatchObject({ kind: "unknown" });
  });
  it.each([
    [401, "authError", "invalid_token"], [403, "insufficientPermissions", "missing_permission"], [403, "quotaExceeded", "rate_limited"],
    [403, "dailyLimitExceeded", "rate_limited"], [403, "rateLimitExceeded", "rate_limited"], [403, "forbidden", "unknown"], [503, "backendError", "transient"],
  ])("classifies %i %s as %s", async (status, reason, kind) => {
    stub(failure(reason, status));
    await expect(connector.fetch(credential, query)).rejects.toMatchObject({ kind });
  });
  it.each(["quotaExceeded", "dailyLimitExceeded"])("waits for Pacific midnight after %s", async (reason) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T20:00:00Z") });
    stub(failure(reason));
    await expect(connector.fetch(credential, query)).rejects.toEqual({ kind: "rate_limited", retryAfterSeconds: 12 * 3600 });
  });
  it.each([
    [new YouTubeApiError(401, "No refresh token stored", true), "invalid_token"],
    [new YouTubeApiError(400, 'Google token refresh 400: {"error": "invalid_grant"}', true), "invalid_token"],
    [new YouTubeApiError(401, "Google token refresh 401"), "transient"],
    [new YouTubeApiError(503, "Google token refresh 503"), "transient"],
  ])("classifies a failed token refresh", async (error, kind) => {
    const http = stub();
    await expect(connector.fetch({ ...credential, fresh: async () => { throw error; } }, query)).rejects.toMatchObject({ kind });
    expect(http).not.toHaveBeenCalled();
  });
});

describe("videos", () => {
  const posts = connector.posts!;
  it("keeps public and unlisted videos with the counters that are present", async () => {
    const http = stub(json(uploads), json(videos));
    const page = await posts.fetch(credential, "UUchannel0:", true);
    expect(page.posts).toEqual([
      { subjectKey: "video-public", kind: "video", publishedAt: "2026-12-20T10:00:00Z", caption: "Public video", permalink: "https://www.youtube.com/watch?v=video-public" },
      { subjectKey: "video-unlisted", kind: "video", publishedAt: "2026-12-19T10:00:00.000Z", caption: "Unlisted video", permalink: "https://www.youtube.com/watch?v=video-unlisted" },
    ]);
    expect(values(page.observations)).toEqual([
      ["video-public", "views", "150"], ["video-public", "likes", "12"], ["video-public", "comments", "0"], ["video-unlisted", "views", "7"],
    ]);
    expect(page.cursor).toBe("UUchannel0:PAGE2");
    expect(posts.requests).toBe(2);
    expect(http.mock.calls.map((c) => String(c[0]))).toEqual([
      "https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=UUchannel0&maxResults=50",
      "https://www.googleapis.com/youtube/v3/videos?part=snippet%2Cstatus%2Cstatistics&id=video-public%2Cvideo-unlisted%2Cvideo-private%2Cvideo-removed",
    ]);
  });
  it("asks for the next page and ends without a token", async () => {
    const http = stub(json({ items: [uploads.items[0]] }), json({ items: [videos.items[0]] }));
    const page = await posts.fetch(credential, "UUchannel0:PAGE2", true);
    expect(String(http.mock.calls[0][0])).toContain("&pageToken=PAGE2");
    expect(page.cursor).toBeNull();
    expect(page.posts.map((p) => p.subjectKey)).toEqual(["video-public"]);
  });
  it.each([
    ["an empty list", () => json({ items: [] })],
    ["no uploads playlist yet", () => failure("playlistNotFound", 404)],
  ])("returns an empty page for %s without asking for videos", async (_name, response) => {
    const http = stub(response());
    expect(await posts.fetch(credential, "UUchannel0:", true)).toMatchObject({ posts: [], observations: [], cursor: null });
    expect(http).toHaveBeenCalledTimes(1);
  });
  it("refuses a video of another channel", async () => {
    stub(json(uploads), json({ items: [{ ...videos.items[0], snippet: { ...videos.items[0].snippet, channelId: "UCother" } }] }));
    await expect(posts.fetch(credential, "UUchannel0:", true)).rejects.toMatchObject({ kind: "unknown" });
  });
});
