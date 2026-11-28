/** Editorial platforms a brand can designate a channel for (and a post can target). */
export const EDITORIAL_PLATFORMS = [
  "instagram",
  "facebook",
  "tiktok",
  "youtube",
  "threads",
  "x",
  "linkedin",
  "telegram",
] as const;
export type EditorialPlatform = (typeof EDITORIAL_PLATFORMS)[number];
