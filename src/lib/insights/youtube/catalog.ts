import { defineMetricCatalog } from "../metric-catalog";
import type { InsightLevel } from "../types";

const lifetime = (level: InsightLevel, definitionVersion: string, labels: Record<string, string>) => defineMetricCatalog(Object.entries(labels).map(([key, label], index) => ({
  key, label, level, unit: "count" as const, period: "lifetime" as const, grain: "snapshot" as const,
  aggregation: "latest_snapshot" as const, additive: false, definitionVersion,
  coverageBasis: "lifetime total at the time of the read", cardOrder: level === "account" ? index + 1 : null, chartable: false,
})));

/** YouTube rounds the subscriber count down to three significant figures. */
export const youtubeCatalog = lifetime("account", "youtube-channel-v1", { subscribers: "Subscribers", views: "Views" });
export const youtubePostCatalog = lifetime("post", "youtube-video-v1", { views: "Views", likes: "Likes", comments: "Comments" });
