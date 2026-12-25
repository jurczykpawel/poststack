import { canonicalDecimal } from "../instagram/json";
import { object, timestamp } from "../instagram/parser";
import type { InsightMetric, InsightObservation, InsightPost } from "../types";
import { youtubeCatalog, youtubePostCatalog } from "./catalog";

const ID = /^[a-zA-Z0-9_-]{1,128}$/;
/** YouTube Data API version, part of every resource address. */
export const YOUTUBE_API_VERSION = "v3";

function items(body: unknown): Record<string, unknown>[] {
  const list = object(body).items ?? [];
  if (!Array.isArray(list) || list.length > 50) throw new Error("Invalid YouTube list");
  return list.map(object);
}

function id(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) throw new Error("Invalid YouTube id");
  return value;
}

/** One lifetime snapshot per present value; an absent one stores nothing and keeps the earlier one. */
function snapshots(catalog: readonly InsightMetric[], subjectKey: string, values: Record<string, unknown>, now: Date): InsightObservation[] {
  const day = now.toISOString().slice(0, 10);
  const windowStart = `${day}T00:00:00.000Z`;
  return catalog.filter((metric) => values[metric.key] !== undefined).map((metric) => ({
    platform: "youtube", metricKey: metric.key, level: metric.level, subjectKey, grain: "snapshot", period: "lifetime",
    metricType: metric.level === "post" ? "media_lifetime" : "profile_field",
    windowStart, windowEnd: new Date(Date.parse(windowStart) + 86400000).toISOString(), snapshotDay: day, fetchedAt: now.toISOString(),
    providerDay: null, boundaryBasis: "read_day_utc", value: canonicalDecimal(values[metric.key]), state: "available",
    dimensions: {}, queryParams: {}, transport: "youtube", apiVersion: YOUTUBE_API_VERSION,
    definitionVersion: metric.definitionVersion, coverageBasis: metric.coverageBasis,
  }));
}

export function parseYouTubeChannel(body: unknown, channelId: string, now: Date): { observations: InsightObservation[]; uploads: string } {
  const channel = items(body)[0];
  if (channel?.id !== channelId) throw new Error("Unexpected YouTube channel");
  const statistics = object(channel.statistics);
  return {
    observations: snapshots(youtubeCatalog, channelId, { subscribers: statistics.hiddenSubscriberCount ? undefined : statistics.subscriberCount, views: statistics.viewCount }, now),
    uploads: id(object(object(channel.contentDetails).relatedPlaylists).uploads),
  };
}

export function parseYouTubeUploads(body: unknown): { ids: string[]; pageToken: string | null } {
  const next = object(body).nextPageToken;
  return { ids: items(body).map((item) => id(object(item.contentDetails).videoId)), pageToken: typeof next === "string" && ID.test(next) ? next : null };
}

/** Public and unlisted videos only; a requested id may be absent because the video was removed. */
export function parseYouTubeVideos(body: unknown, channelId: string, now: Date): { posts: InsightPost[]; observations: InsightObservation[] } {
  const posts: InsightPost[] = [];
  const observations: InsightObservation[] = [];
  for (const video of items(body)) {
    const privacy = object(video.status).privacyStatus;
    if (privacy !== "public" && privacy !== "unlisted") continue;
    const snippet = object(video.snippet);
    if (snippet.channelId !== channelId) throw new Error("Unexpected YouTube channel");
    const subjectKey = id(video.id);
    const publishedAt = String(snippet.publishedAt);
    timestamp(publishedAt.replace(/\.\d+(?=Z$)/, ""));
    posts.push({
      // The API does not say which videos are Shorts.
      subjectKey, kind: "video", publishedAt,
      caption: typeof snippet.title === "string" ? Array.from(snippet.title.replaceAll("\0", "")).slice(0, 280).join("") : null,
      permalink: `https://www.youtube.com/watch?v=${subjectKey}`,
    });
    const statistics = video.statistics === undefined ? {} : object(video.statistics);
    observations.push(...snapshots(youtubePostCatalog, subjectKey, { views: statistics.viewCount, likes: statistics.likeCount, comments: statistics.commentCount }, now));
  }
  return { posts, observations };
}
