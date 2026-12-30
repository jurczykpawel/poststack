import { messagingTokenAllowsRecovery } from "@/lib/platforms/instagram-login";
import { viaZernio } from "./capabilities";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels } from "@/db/schema";
import { decryptTokens } from "@/lib/crypto";
import { inspectMetaToken, MetaTokenError } from "@/lib/platforms/meta-token";
import { markChannelNeedsReauth, markChannelHealthy } from "./health";
import { recordGrantedScopes } from "./granted-scopes";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { getProviderForPlatform } from "@/lib/providers";
import { TokenInvalidError } from "@/lib/providers/errors";
import { toTokenSet } from "@/lib/providers/token-codec";
import { errorText } from "@/lib/redact";

/** Health-checked platforms (debug_token-backed). Non-Meta channels (e.g. Telegram) are skipped. */
const META_PLATFORMS = ["facebook", "instagram"] as const;

function providerReauthReason(platform: string): string {
  return platform === "discord" ? "Reconnect Discord with a valid webhook"
    : `${getProviderForPlatform(platform).label} access token expired — reconnect required`;
}

export const isZernioChannel = (channel: { platform: string; metadata?: unknown }) =>
  channel.platform === "tiktok" && viaZernio(channel.metadata);

/** Return a reconnect reason, false for healthy, or null for inconclusive checks. */
export async function checkProviderHealth(channel: { id: string; workspace_id: string; platform: string; platform_id: string; token_encrypted: string; metadata?: unknown }): Promise<string | false | null> {
  try {
    const blob = decryptTokens(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id]);
    const provider = getProviderForPlatform(channel.platform);
    const info = await provider.healthCheck(toTokenSet(blob));
    if (channel.platform === "discord" && info.accountId !== channel.platform_id)
      return "This webhook now points to a different Discord channel. Connect a webhook for the correct channel.";
    const meta = channel.metadata as Record<string, unknown> | undefined;
    if (channel.platform === "linkedin" && meta?.subKind === "organization" && !meta.memberId) {
      await db.update(channels).set({ metadata: sql`${channels.metadata} || ${JSON.stringify({ memberId: info.accountId })}::jsonb` })
        .where(and(eq(channels.workspace_id, channel.workspace_id), eq(channels.platform, "linkedin"),
          eq(channels.platform_id, channel.platform_id), eq(channels.token_encrypted, channel.token_encrypted),
          isNull(channels.deleted_at), eq(channels.status, "active"), sql`${channels.metadata}->>'memberId' is null`));
    }
    const scopes = await provider.inspectScopes?.(toTokenSet(blob));
    await recordGrantedScopes(channel.id, scopes, channel.workspace_id, channel.token_encrypted).catch(() => {});
    return false;
  } catch (err) {
    if (!(err instanceof TokenInvalidError)) return null;
    // Zernio errors say what to do: reconnect there, or paste a new key.
    return isZernioChannel(channel) ? err.message : providerReauthReason(channel.platform);
  }
}

/**
 * Hourly health-check sweep: validate each Meta channel's stored token via debug_token and reconcile
 * the breaker in BOTH directions — trip a healthy channel to needs_reauth on a CONFIRMED bad token,
 * and self-heal a needs_reauth channel the moment debug_token re-confirms the SAME stored token is
 * valid. That recovery matters because a single TRANSIENT `is_valid:false` from Meta would otherwise
 * latch a perfectly healthy channel to needs_reauth forever (needs_reauth channels were excluded from
 * the sweep, and derived channels have no oauth refresh path to recover them). Mirrors the on-demand
 * runHealthCheck. A transient/inconclusive check (network error, Meta hiccup) leaves the channel as-is
 * — it neither trips a healthy one nor recovers a broken one, so an unattended loop never flaps. Each
 * channel is isolated so one failure can't abort the sweep.
 */
export async function sweepChannelHealth(): Promise<{ checked: number; flagged: number; recovered: number }> {
  const rows = await db.query.channels.findMany({
    where: and(inArray(channels.status, ["active", "needs_reauth"]), inArray(channels.platform, [...META_PLATFORMS])),
    columns: { platform_id: true, platform: true, id: true, workspace_id: true, status: true, token_encrypted: true },
  });

  let checked = 0;
  let flagged = 0;
  let recovered = 0;
  for (const channel of rows) {
    try {
      const { access_token: token, messaging_token } = decryptTokens(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id]);
      if (!token) continue;
      const info = await inspectMetaToken(token); // throws MetaTokenError on confirmed-bad; null = transient
      await recordGrantedScopes(channel.id, info?.scopes, channel.workspace_id, channel.token_encrypted).catch(() => {});
      checked++;
      // Recover ONLY on a positive confirmation (info truthy = valid AND belongs to this app). A null
      // (inconclusive) result never flips a needs_reauth channel back — that would flap on a Meta hiccup.
      if (info?.isValid && channel.status === "needs_reauth" && await messagingTokenAllowsRecovery(channel, messaging_token)) {
        await markChannelHealthy(channel.id, undefined, undefined, channel.token_encrypted).catch(() => {});
        recovered++;
      }
    } catch (err) {
      if (err instanceof MetaTokenError) {
        // Trip only a channel that is still healthy; one already needs_reauth stays put (no re-alert).
        if (channel.status === "active") {
          await markChannelNeedsReauth(channel.id, err.message, undefined, channel.token_encrypted).catch(() => {});
          flagged++;
        }
      } else {
        // A decrypt/other error is logged + skipped, not treated as a token failure.
        console.error(`[health-sweep] channel ${channel.id} skipped: ${sanitizeForLog(errorText(err))}`);
      }
    }
  }
  const activeChannels = await db.query.channels.findMany({
    where: and(isNull(channels.deleted_at), inArray(channels.status, ["active"]), inArray(channels.platform, ["threads", "linkedin", "discord", "tiktok"])),
    columns: { platform_id: true, platform: true, id: true, workspace_id: true, token_encrypted: true, metadata: true },
  });
  for (const channel of activeChannels.filter((c) => c.platform !== "tiktok" || isZernioChannel(c))) {
    checked++;
    const reason = await checkProviderHealth(channel);
    if (reason) {
      await markChannelNeedsReauth(channel.id, reason, undefined, channel.token_encrypted).catch(() => {});
      flagged++;
    }
  }
  return { checked, flagged, recovered };
}
