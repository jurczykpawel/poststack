import { defineMetricCatalog } from "../metric-catalog";

/** Exact response examples and inactive recipe reasons live in the fixture manifest. */
export const instagramRecipes = Object.freeze([
  Object.freeze({ key: "reach", metricType: "total_value" as const, grain: "range" as const, provenance: "recorded" as const }),
  Object.freeze({ key: "reach", metricType: "time_series" as const, grain: "day" as const, provenance: "documentation" as const }),
]);

export const instagramCatalog = defineMetricCatalog([{
  key: "reach", label: "Reach", level: "account", unit: "count", period: "day", grain: "day",
  aggregation: "unique_range", additive: false, definitionVersion: "instagram-reach-v1",
  coverageBasis: "provider_end_time; first interval boundary unconfirmed", cardOrder: 2, chartable: true,
}]);

export const instagramPostCatalog = defineMetricCatalog(Object.entries({
  views: "Views", reach: "Reach", likes: "Likes", comments: "Comments", saved: "Saves", shares: "Shares", total_interactions: "Interactions",
}).map(([key, label]) => ({
  key, label, level: "post" as const, unit: "count" as const, period: "lifetime" as const, grain: "snapshot" as const,
  aggregation: "latest_snapshot" as const, additive: false, definitionVersion: "instagram-media-v1",
  coverageBasis: "lifetime total at the time of the read", cardOrder: null, chartable: false,
})));
