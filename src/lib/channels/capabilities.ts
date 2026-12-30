import type { Platform } from "@/db/schema";
import { isPublishablePlatform, getProviderForPlatform, providerIdForPlatform } from "@/lib/providers";
import { getProvider as getInboundProvider, getSupportedPlatforms } from "@/lib/platforms/registry";
import { getInsightsConnector } from "@/lib/insights/catalog";

/**
 * CHANNELS-ARCHITECTURE (Task 6) — the one unifying idea: a channel is an account with a set of
 * CAPABILITIES, NOT a "publish channel" vs a "reply channel". Capabilities are COMPUTED from
 * `platform × connection_mode × provider × checked access state` (a display copy may
 * be cached in `channels.metadata.capabilities`). The engine asks `can(channel, "publish")` /
 * `can(channel, "dm")` and never branches on platform — adding a platform or a capability never
 * forks the model.
 */
export const CAPABILITIES = [
  "publish",
  "video_carousel",
  "comment_reply",
  "dm",
  "poll_comments",
  "receive_webhooks",
  "enumerate_subaccounts",
  "insights",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export interface ChannelCapabilityCtx {
  platform: string;
  video_carousel?: string;
  connection_mode?: "oauth" | "manual_token" | "derived";
  /** Telegram: publishing needs a validated "publish to" target. */
  publish_target?: string | null;
  /** Granted token scopes, when available. */
  metadata?: unknown;
}

// Resolved lazily (not at module load) so importing this file has no side effect and partial mocks
// of the registry in unrelated tests don't have to provide getSupportedPlatforms.
const inboundPlatforms = (): Set<string> => new Set<string>(getSupportedPlatforms());

/**
 * Resolve the capability set for a channel. Folds the PUBLISH provider (one per platform, FB/IG→meta)
 * together with the INBOUND provider (it owns its own inbound capabilities), plus the managed-
 * connection seam: a non-derived credential on a source-capable provider can enumerate sub-accounts;
 * a minted (`derived`) child descends from its source and never enumerates further.
 */
export function channelCapabilities(ctx: ChannelCapabilityCtx): Capability[] {
  const caps = new Set<Capability>();
  if (getInsightsConnector(ctx.platform as Platform)) caps.add("insights");
  if (ctx.platform === "facebook" && ctx.video_carousel === "available") caps.add("video_carousel");

  if (isPublishablePlatform(ctx.platform)) {
    if (!missingPublishScopes(ctx).length && (ctx.platform !== "telegram" || ctx.publish_target)) caps.add("publish");
    const provider = getProviderForPlatform(ctx.platform);
    if (provider.supportsSources?.() && ctx.connection_mode !== "derived") {
      caps.add("enumerate_subaccounts");
    }
  }

  if (inboundPlatforms().has(ctx.platform)) {
    for (const c of getInboundProvider(ctx.platform as Platform).inboundCapabilities()) caps.add(c);
  }

  // Only TikTok through Zernio brings comments; a channel connected with TikTok itself publishes only.
  if (ctx.platform === "tiktok" && viaZernio(ctx.metadata)) {
    caps.add("comment_reply");
    caps.add("receive_webhooks");
  }

  return [...caps];
}

/** The engine's only question about a channel: what can it do? */
export function can(ctx: ChannelCapabilityCtx, capability: Capability): boolean {
  return channelCapabilities(ctx).includes(capability);
}

/** True when no platform branch is needed: the platform is unknown to both registries. */
export function isKnownPlatform(platform: string): boolean {
  return isPublishablePlatform(platform) || inboundPlatforms().has(platform) || providerIdForPlatform(platform) !== platform;
}

export const viaZernio = (metadata: unknown): boolean => (metadata as { via?: string } | null | undefined)?.via === "zernio";

/** The scopes recorded for a channel; undefined = never read. */
export function grantedScopes(metadata: unknown): string[] | undefined {
  const scopes = (metadata as { granted_scopes?: unknown } | null | undefined)?.granted_scopes;
  return Array.isArray(scopes) && scopes.length ? scopes as string[] : undefined;
}

export function missingPublishScopes(ctx: ChannelCapabilityCtx): string[] {
  const required = ctx.platform === "facebook" ? "pages_manage_posts" : ctx.platform === "instagram" ? "instagram_content_publish" : null;
  const scopes = grantedScopes(ctx.metadata);
  return required && scopes && !scopes.includes(required) ? [required] : [];
}
