import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels } from "@/db/schema";
import { decryptTokens, encryptTokens } from "@/lib/crypto";
import { TokenInvalidError } from "@/lib/platforms/errors";
import type { SocialProvider, TokenData } from "@/lib/platforms/base";

type Snapshot = { id: string; workspace_id: string; token_encrypted: string; platform?: string; platform_id?: string };

/**
 * On-demand OAuth refresh: if `tokens` is within the provider's refresh buffer of expiry, refresh and
 * persist the new token + surfaced `token_expires_at`, returning the fresh tokens. Best-effort — on a
 * refresh failure the existing tokens are returned so the caller can still try (the scheduled scan
 * retries later). Used by every code path that hits a platform API directly (send + email poll) so a
 * short-lived token (e.g. Gmail's 1h) never reaches the API dead.
 */
export async function refreshIfNearExpiry(
  channel: Snapshot,
  provider: SocialProvider,
  tokens: TokenData,
): Promise<{ tokens: TokenData; refreshed: boolean; tokenEncrypted?: string }> {
  if (!provider.requiresTokenRefresh() || typeof tokens.expires_at !== "number") return { tokens, refreshed: false };
  if (Date.now() / 1000 < tokens.expires_at - provider.refreshBufferSeconds()) return { tokens, refreshed: false };
  try {
    return await refreshStoredTokens(channel, () => provider.refreshToken(tokens));
  } catch (err) {
    if (provider.platform === "gmail" && err instanceof TokenInvalidError) throw err;
    return { tokens, refreshed: false };
  }
}

export async function refreshStoredTokens(channel: Snapshot, refresh: () => Promise<TokenData>) {
  const original = channel.token_encrypted;
  const live = and(eq(channels.workspace_id, channel.workspace_id), eq(channels.id, channel.id), isNull(channels.deleted_at));
  async function replacement() {
    const row = await db.query.channels.findFirst({ where: live, columns: { token_encrypted: true } });
    if (!row || row.token_encrypted === original) return;
    const context = channel.platform && channel.platform_id
      ? [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id] as const : undefined;
    return { tokens: decryptTokens(row.token_encrypted, context), tokenEncrypted: row.token_encrypted, refreshed: false };
  }
  try {
    const fresh = await refresh();
    const tokenEncrypted = encryptTokens(fresh);
    const [saved] = await db
      .update(channels)
      .set({
        needs_reauth_at: null,
        token_encrypted: tokenEncrypted,
        token_expires_at:
          typeof fresh.expires_at === "number" && fresh.expires_at > 0 ? new Date(fresh.expires_at * 1000) : null,
      })
      .where(and(live, eq(channels.token_encrypted, original))).returning({ id: channels.id });
    if (!saved) {
      const current = await replacement();
      if (current) return current;
    }
    return { tokens: fresh, refreshed: true, tokenEncrypted };
  } catch (err) {
    const current = await replacement();
    if (current) return current;
    throw err;
  }
}
