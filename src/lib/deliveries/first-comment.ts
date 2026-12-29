import type { Platform } from "@/db/schema";
import type { PublishRequest } from "@/lib/providers/types";
import { getProvider, getSupportedPlatforms } from "@/lib/platforms/registry";
import { youtubePrivacy } from "@/lib/providers/youtube";
import type { TokenData } from "@/lib/platforms/base";
import { MessagingPolicyError, RateLimitError, UnclearSendError } from "@/lib/platforms/errors";
import { getProviderForPlatform, isPublishablePlatform } from "@/lib/providers";
import { PermanentError, RateLimitedError, TransientError } from "@/lib/providers/errors";
import { toTokenSet } from "@/lib/providers/token-codec";
import { grantedScopes } from "@/lib/channels/capabilities";
import { ApiError } from "@/lib/api/response";
import { textLength } from "@/lib/text-length";

/** Loaded on use: the delivery service imports this file, and the license reads the env on load. */
const licensed = async () => (await import("@/lib/license/gate")).hasFeature("first_comment");

export interface FirstCommenter {
  /** Longest comment the platform takes, and its name for the message; absent = not checked here. */
  limit?: { max: number; label: string };
  /** Shown next to the comment field. */
  note?: string;
  /** OAuth scope the channel must have been granted. */
  scope?: string;
  /** The token is renewed by the publish provider, so the sender renews it before use. */
  refreshable?: boolean;
  send(tokens: TokenData, postId: string, text: string): Promise<{ platformMessageId: string | null }>;
}

/** How a comment goes under an own post: the inbox provider's way, else the publish provider's. */
export function firstCommenter(platform: string): FirstCommenter | undefined {
  if (getSupportedPlatforms().includes(platform as Platform)) {
    const inbox = getProvider(platform as Platform);
    if (inbox.commentOnPost) return { send: (tokens, postId, text) => inbox.commentOnPost!(tokens, postId, text) };
  }
  if (!isPublishablePlatform(platform)) return undefined;
  const publisher = getProviderForPlatform(platform);
  if (!publisher.commentOnPost) return undefined;
  const max = publisher.capabilities(platform).find((c) => c.format === "text")?.caption?.maxLength;
  return {
    limit: max ? { max, label: publisher.label } : undefined,
    note: publisher.commentNotice,
    scope: publisher.commentScope,
    refreshable: publisher.requiresTokenRefresh(),
    async send(tokens, postId, text) {
      const tooLong = firstCommentTooLong(platform, text);
      if (tooLong) throw new MessagingPolicyError(tooLong);
      try {
        return await publisher.commentOnPost!(toTokenSet(tokens), postId, text);
      } catch (error) {
        // In the delivery's terms; a dead token is understood as it is.
        if (error instanceof RateLimitedError) throw new RateLimitError(error.message, error.retryAfterSeconds * 1000);
        if (error instanceof PermanentError) throw new MessagingPolicyError(error.message);
        if (error instanceof TransientError && error.phase === "commit_uncertain") throw new UnclearSendError(error.message);
        throw error;
      }
    },
  };
}

export function firstCommentTooLong(platform: string, text: string): string | undefined {
  const limit = firstCommenter(platform)?.limit;
  const over = limit ? textLength(platform, text.trim()) - limit.max : 0;
  if (over <= 0) return undefined;
  return `First comment is too long for ${limit!.label}: shorten it by ${over} character${over === 1 ? "" : "s"} (limit ${limit!.max}).`;
}

/** Refuse a post's own too long comment before anything goes out; only where it would be sent. */
export async function assertFirstCommentFits(platform: string, comment: string | undefined): Promise<void> {
  const tooLong = comment ? firstCommentTooLong(platform, comment) : undefined;
  if (tooLong && await licensed()) throw new ApiError("invalid_request", tooLong, 422);
}

export type FirstCommentSkipReason = "no_text" | "unlicensed" | "unsupported_platform" | "missing_permission" | "private_post" | "post_id_unknown";

/** Shared eligibility for enqueue and read-time explanation; an empty override suppresses defaults. */
export async function firstCommentEligibility(
  channel: { platform: Platform; default_first_comment: string | null; metadata?: unknown },
  request: Pick<PublishRequest, "firstComment" | "options"> & { _postIdUnknown?: boolean },
): Promise<{ text: string; reason?: FirstCommentSkipReason }> {
  const text = (request.firstComment ?? channel.default_first_comment ?? "").trim();
  if (!text) return { text, reason: "no_text" };
  if (!(await licensed())) return { text, reason: "unlicensed" };
  const commenter = firstCommenter(channel.platform);
  if (!commenter) return { text, reason: "unsupported_platform" };
  // Never read = unknown: the send goes ahead and the platform answers.
  const granted = grantedScopes(channel.metadata);
  if (commenter.scope && granted && !granted.includes(commenter.scope)) return { text, reason: "missing_permission" };
  // YouTube refuses comments on a private video (403), so the comment could only fail and alert.
  if (channel.platform === "youtube" && youtubePrivacy(request.options) === "private") return { text, reason: "private_post" };
  // Set at publication: there is no post to reply to.
  if (request._postIdUnknown) return { text, reason: "post_id_unknown" };
  return { text };
}
