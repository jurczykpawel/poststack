import { YouTubeApiError } from "@/lib/youtube/client";
import { providerDayStart, providerToday, shiftInsightDay } from "../calendar";
import { guardedGet } from "../http";
import { parseInsightJson } from "../instagram/json";
import { object } from "../instagram/parser";
import type { InsightAccess, InsightBatch, InsightCredential, InsightFailure, InsightPostPage, InsightQuery, InsightsConnector } from "../types";
import { youtubeCatalog, youtubePostCatalog } from "./catalog";
import { parseYouTubeChannel, parseYouTubeUploads, parseYouTubeVideos } from "./parser";

const BASE = "https://www.googleapis.com/youtube/v3/";
const NO_USAGE: InsightBatch["usage"] = { percent: null, regainAfterSeconds: null };
const unknown = (): InsightFailure => ({ kind: "unknown", retryAfterSeconds: null });

/** The daily quota of the Google project resets at midnight Pacific time. */
function secondsToQuotaReset(now = new Date()): number {
  const zone = "America/Los_Angeles";
  return Math.ceil((Date.parse(providerDayStart(shiftInsightDay(providerToday(zone, now), 1), zone)) - now.getTime()) / 1000);
}

function classify(status: number, reason: unknown): InsightFailure {
  if (status === 401) return { kind: "invalid_token", retryAfterSeconds: null };
  if (reason === "quotaExceeded" || reason === "dailyLimitExceeded") return { kind: "rate_limited", retryAfterSeconds: secondsToQuotaReset() };
  if (status === 429 || reason === "rateLimitExceeded" || reason === "userRateLimitExceeded") return { kind: "rate_limited", retryAfterSeconds: null };
  if (status >= 500) return { kind: "transient", retryAfterSeconds: null };
  if (reason === "insufficientPermissions") return { kind: "missing_permission", retryAfterSeconds: null };
  return unknown();
}

/** The stored access token, or a refreshed one; a rejected refresh needs a new sign-in. */
async function accessToken(credential: InsightCredential): Promise<string> {
  try {
    return await (credential.fresh?.() ?? credential.token);
  } catch (error) {
    const status = error instanceof YouTubeApiError ? error.status : 0;
    const revoked = status === 401 || (status === 400 && /"invalid_grant"/.test((error as Error).message));
    throw { kind: revoked ? "invalid_token" : "transient", retryAfterSeconds: null } satisfies InsightFailure;
  }
}

/** Null for a playlist YouTube does not have, which is a channel without uploads. */
async function get<T>(token: string, resource: string, params: Record<string, string>, parse: (body: Record<string, unknown>) => T): Promise<T | null> {
  const url = new URL(resource, BASE);
  url.search = new URLSearchParams(params).toString();
  return guardedGet(url, token, async (response, read) => {
    // 50 videos with full descriptions in escaped non-Latin text.
    const maxBytes = resource === "videos" ? 2 * 1024 * 1024 : 256 * 1024;
    const text = await read(maxBytes);
    if (response.ok) return parse(object(parseInsightJson(text, maxBytes)));
    let reason: unknown;
    try { reason = (object(object(parseInsightJson(text, maxBytes)).error).errors as { reason?: unknown }[])[0]?.reason; }
    catch { /* The status alone classifies an unreadable body. */ }
    if (reason === "playlistNotFound") return null;
    throw classify(response.status, reason);
  });
}

async function fetchChannel(credential: InsightCredential, query: InsightQuery): Promise<InsightBatch> {
  if (query.level !== "account" || query.subjectKey !== credential.accountKey) throw unknown();
  const token = await accessToken(credential);
  const channel = await get(token, "channels", { part: "statistics,contentDetails", mine: "true" }, (body) => parseYouTubeChannel(body, credential.accountKey, new Date()));
  if (!channel) throw unknown();
  return { observations: channel.observations, postsCursor: `${channel.uploads}:`, usage: NO_USAGE };
}

/** One page of the uploads playlist and the details of its videos; the cursor is `playlist:pageToken`. */
async function fetchVideos(credential: InsightCredential, cursor: string | null): Promise<InsightPostPage> {
  const [playlistId, pageToken] = (cursor ?? "").split(":");
  if (!playlistId) throw unknown();
  const token = await accessToken(credential);
  const page = await get(token, "playlistItems", { part: "contentDetails", playlistId, maxResults: "50", ...(pageToken ? { pageToken } : {}) }, parseYouTubeUploads);
  const videos = page?.ids.length
    ? await get(token, "videos", { part: "snippet,status,statistics", id: page.ids.join(",") }, (body) => parseYouTubeVideos(body, credential.accountKey, new Date()))
    : null;
  return { posts: videos?.posts ?? [], observations: videos?.observations ?? [], cursor: page?.pageToken ? `${playlistId}:${page.pageToken}` : null, usage: NO_USAGE };
}

export const youtubeInsightsConnector: InsightsConnector = {
  source: "youtube",
  currentReadOnly: true,
  // Shown to the user only: either of the two connection scopes reads these, so Google's answer decides.
  requiredPermissions: () => ["https://www.googleapis.com/auth/youtube.readonly"],
  catalog: () => youtubeCatalog,
  fetch: fetchChannel,
  posts: { catalog: () => youtubePostCatalog, fetch: fetchVideos, requests: 2, sparse: true },
  async access(credential): Promise<InsightAccess> {
    const access: InsightAccess = { state: "unknown", transport: credential.transport, credentialRevision: credential.revision, requiredPermissions: [...youtubeInsightsConnector.requiredPermissions!(credential.transport)], missingPermissions: [], checkedAt: new Date().toISOString() };
    try {
      await fetchChannel(credential, { level: "account", subjectKey: credential.accountKey, from: "", to: "", metrics: [], grain: "snapshot" });
      return { ...access, state: "ready" };
    } catch (error) {
      const { kind } = error as InsightFailure;
      if (kind === "transient" || kind === "rate_limited") throw error;
      return { ...access, state: kind === "invalid_token" ? "needs_reauth" : kind === "missing_permission" ? "missing_permission" : "unknown" };
    }
  },
  async consentTransport(ref) {
    const { resolveInsightCredential } = await import("../credentials");
    return (await resolveInsightCredential(ref, null))?.transport ?? null;
  },
};
