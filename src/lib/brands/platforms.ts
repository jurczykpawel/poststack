/** Editorial platforms a brand can designate a channel for (and a post can target). */
export const EDITORIAL_PLATFORMS = [
  "instagram",
  "facebook",
  "tiktok",
  "youtube",
  "threads",
  "x",
  "linkedin",
  "discord",
  "telegram",
] as const;
export type EditorialPlatform = (typeof EDITORIAL_PLATFORMS)[number];

/** Names for messages shown to people. */
export const EDITORIAL_PLATFORM_LABELS: Record<EditorialPlatform, string> = {
  instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", youtube: "YouTube",
  threads: "Threads", x: "X", linkedin: "LinkedIn", discord: "Discord", telegram: "Telegram",
};
