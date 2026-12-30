import type { Capability } from "@/lib/channels/capabilities";
import { toTokenSet } from "@/lib/providers/token-codec";
import { zernioReply } from "@/lib/providers/zernio";
import { SocialProvider, type ConnectedAccount, type SentMessage, type TokenData } from "./base";

/** Longest reply TikTok takes under a comment. */
export const TIKTOK_COMMENT_MAX = 150;
export const TIKTOK_COMMENT_TOO_LONG = `TikTok comment replies can have up to ${TIKTOK_COMMENT_MAX} characters.`;

export const TIKTOK_PUBLIC_ONLY = 'TikTok has no private messages: choose a text reply sent as "Public comment only".';

/** TikTok has no DMs, so a rule runs there only when its author chose a public reply. */
export const repliesPublicly = (responseType: string, config: Record<string, unknown>): boolean =>
  !["sequence", "follow_gate"].includes(responseType) && (config.reply_mode === "comment" || config.reply_mode === "both");

/** Whether any text a comment rule could post publicly is over TikTok's limit (the DM text stands in when there is no comment text). */
export function tiktokRuleReplyTooLong(config: Record<string, unknown>): boolean {
  const own = [config.comment_reply_text, ...(Array.isArray(config.comment_reply_texts) ? config.comment_reply_texts : [])].filter((t): t is string => typeof t === "string" && !!t);
  return (own.length ? own : [config.text]).some((t) => typeof t === "string" && t.length > TIKTOK_COMMENT_MAX);
}

/**
 * TikTok comments, for channels connected through Zernio. A channel's capabilities depend on how it
 * was connected (see channelCapabilities), so this platform grants none by itself.
 */
export class TikTokProvider extends SocialProvider {
  readonly platform = "tiktok" as const;
  readonly displayName = "TikTok";
  readonly appConfigEnvVar = "";

  async generateAuthUrl(): Promise<string> { throw new Error("TikTok connects through its own flow"); }
  async authenticate(): Promise<ConnectedAccount[]> { throw new Error("TikTok connects through its own flow"); }
  async refreshToken(tokens: TokenData): Promise<TokenData> { return tokens; }
  async sendMessage(): Promise<SentMessage> { throw new Error("TikTok has no direct messages — only public comment replies"); }
  requiresTokenRefresh(): boolean { return false; }
  override inboundCapabilities(): Capability[] { return []; }

  override async sendComment(tokens: TokenData, commentId: string, message: string, idempotencyKey?: string) {
    return zernioReply(toTokenSet(tokens), commentId, message, idempotencyKey);
  }
}
