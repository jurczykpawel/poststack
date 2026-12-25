import type { InsightObservation, InsightPost, InsightPostPage } from "../types";
import { canonicalDecimal } from "./json";
import { object, timestamp } from "./parser";
import { instagramPostCatalog } from "./catalog";

/** Counters on the post itself, used when the response carries no insights. */
const basicFields: Record<string, string> = { likes: "like_count", comments: "comments_count" };

function kind(media: Record<string, unknown>): InsightPost["kind"] {
  if (media.media_product_type === "REELS") return "reel";
  return media.media_type === "CAROUSEL_ALBUM" ? "carousel" : media.media_type === "IMAGE" ? "image" : media.media_type === "VIDEO" ? "video" : "unknown";
}

function metricValue(media: Record<string, unknown>, key: string): unknown {
  if (media.insights === undefined) return basicFields[key] ? media[basicFields[key]] : undefined;
  const data = object(media.insights).data;
  if (!Array.isArray(data) || data.length > 100) throw new Error("Invalid insights data");
  const entry = data.map(object).find((m) => m.name === key);
  if (!entry) return undefined;
  if (entry.period !== "lifetime" || !Array.isArray(entry.values)) throw new Error("Invalid post insights series");
  return entry.values.length ? object(entry.values[0]).value : undefined;
}

/** A missing value yields no observation, so it never replaces an earlier one. */
export function parseInstagramPosts(body: unknown, read: { transport: string; apiVersion: string; now: Date }): Omit<InsightPostPage, "usage"> {
  const { data, paging } = object(body);
  if (!Array.isArray(data) || data.length > 100) throw new Error("Invalid post list");
  const day = read.now.toISOString().slice(0, 10);
  const windowStart = `${day}T00:00:00.000Z`;
  const windowEnd = new Date(Date.parse(windowStart) + 86400000).toISOString();
  const posts: InsightPost[] = [];
  const observations: InsightObservation[] = [];
  for (const media of data.map(object)) {
    const id = media.id;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid post id");
    const { caption, permalink } = media;
    posts.push({
      subjectKey: id, kind: kind(media), publishedAt: timestamp(media.timestamp),
      // Whole characters only; the database text type has no NUL.
      caption: typeof caption === "string" ? Array.from(caption.replaceAll("\0", "")).slice(0, 280).join("") : null,
      permalink: typeof permalink === "string" && permalink.startsWith("https://") && permalink.length <= 2048 ? permalink : null,
    });
    for (const metric of instagramPostCatalog) {
      const value = metricValue(media, metric.key);
      if (value === undefined) continue;
      observations.push({
        platform: "instagram", metricKey: metric.key, level: "post", subjectKey: id, grain: "snapshot", period: "lifetime", metricType: "media_lifetime",
        windowStart, windowEnd, snapshotDay: day, fetchedAt: read.now.toISOString(), providerDay: null, boundaryBasis: "read_day_utc",
        value: canonicalDecimal(value), state: "available", dimensions: {}, queryParams: {}, transport: read.transport, apiVersion: read.apiVersion,
        definitionVersion: metric.definitionVersion, coverageBasis: metric.coverageBasis,
      });
    }
  }
  // Only the presence of a next address is read; it is never requested.
  const page = paging === undefined ? {} : object(paging);
  const after = page.next ? object(page.cursors).after : null;
  return { posts, observations, cursor: typeof after === "string" && after.length <= 2048 ? after : null };
}
