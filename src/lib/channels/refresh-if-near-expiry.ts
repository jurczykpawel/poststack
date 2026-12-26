import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels } from "@/db/schema";
import { encryptTokens } from "@/lib/crypto";
import { TokenInvalidError } from "@/lib/platforms/errors";
import type { SocialProvider, TokenData } from "@/lib/platforms/base";

/**
 * On-demand OAuth refresh: if `tokens` is within the provider's refresh buffer of expiry, refresh and
 * persist the new token + surfaced `token_expires_at`, returning the fresh tokens. Best-effort — on a
 * refresh failure the existing tokens are returned so the caller can still try (the scheduled scan
 * retries later). Used by every code path that hits a platform API directly (send + email poll) so a
 * short-lived token (e.g. Gmail's 1h) never reaches the API dead.
 */
export async function refreshIfNearExpiry(
  channelId: string,
  provider: SocialProvider,
  tokens: TokenData,
): Promise<{ tokens: TokenData; refreshed: boolean; tokenEncrypted?: string }> {
  if (!provider.requiresTokenRefresh() || typeof tokens.expires_at !== "number") return { tokens, refreshed: false };
  if (Date.now() / 1000 < tokens.expires_at - provider.refreshBufferSeconds()) return { tokens, refreshed: false };
  try {
    const fresh = await provider.refreshToken(tokens);
    const tokenEncrypted = encryptTokens(fresh);
    await db
      .update(channels)
      .set({
        needs_reauth_at: null,
        token_encrypted: tokenEncrypted,
        token_expires_at:
          typeof fresh.expires_at === "number" && fresh.expires_at > 0 ? new Date(fresh.expires_at * 1000) : null,
      })
      .where(and(eq(channels.id, channelId), isNull(channels.deleted_at)));
    return { tokens: fresh, refreshed: true, tokenEncrypted };
  } catch (err) {
    if (provider.platform === "gmail" && err instanceof TokenInvalidError) throw err;
    return { tokens, refreshed: false };
  }
}
