import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels, outboundDeliveries } from "@/db/schema";
import { emitPostEvent } from "@/lib/deliveries/post-events";
import { redactSecrets } from "@/lib/redact";
import type { JobHelpers } from "graphile-worker";
import type { OutgoingFirstCommentJob } from "@/lib/queue/types";
import { decryptChannelToken } from "@/lib/channels/tokens";
import { refreshStoredTokens } from "@/lib/channels/refresh-if-near-expiry";
import { getTokenRefreshProvider } from "@/lib/channels/refresh-provider";
import { beforeSend } from "@/lib/platforms/errors";
import { firstCommenter } from "@/lib/deliveries/first-comment";
import { runDelivery, type DeliveryChannel } from "./delivery";

/**
 * FIRSTCOMMENT1: post the configured "first comment" as a NEW top-level comment under a
 * just-published post, through the durable delivery state machine (see {@link runDelivery}) so a
 * crash cannot silently double-post.
 *
 * Best-effort by design: enqueued separately from the publish, with its own delivery key, so a
 * failure here never affects the published post. The deterministic key is set by the enqueuer to the
 * delivery id, making a re-published/retried post reuse the same ledger row instead of double-posting.
 */
export async function processOutgoingFirstComment(
  payload: OutgoingFirstCommentJob,
  helpers: JobHelpers,
): Promise<void> {
  const { channelId, postId, text, idempotencyKey } = payload;

  const deliveryKey = idempotencyKey ?? `job:${helpers.job.id}`;
  const publishDeliveryId = deliveryKey.startsWith("first-comment:") ? deliveryKey.slice("first-comment:".length) : null;
  // Known before the send: an interrupted job reports without reaching it.
  const known = await db.query.channels.findFirst({ where: eq(channels.id, channelId), columns: { workspace_id: true, connection_mode: true, token_expires_at: true } });
  const workspaceId = known?.workspace_id;
  const notifyFailure = async () => {
    if (!publishDeliveryId || !workspaceId) return;
    const ledger = await db.query.outboundDeliveries.findFirst({ where: and(
      eq(outboundDeliveries.delivery_key, deliveryKey), eq(outboundDeliveries.workspace_id, workspaceId),
    ) });
    const unclear = ledger?.status === "unknown" ? "Delivery unknown, check the post: " : "";
    if (ledger && ["failed", "expired", "unknown"].includes(ledger.status)) await emitPostEvent(workspaceId, "post.first_comment", publishDeliveryId, {
      providerHandle: postId, firstComment: { status: "failed", commentId: null, reason: unclear + redactSecrets(ledger.last_error ?? "Comment failed") },
    });
  };
  try {
    const result = await runDelivery({
      deliveryKey,
      channelId,
      taskName: "outgoing-first-comment",
      payload: payload as unknown as Record<string, unknown>,
      helpers,
      send: async (channel: DeliveryChannel) => {
        let tokens = decryptChannelToken(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id]);
        const commenter = firstCommenter(channel.platform);
        if (!commenter) {
          throw new Error(`Platform ${channel.platform} cannot post a comment on a post`);
        }
        // Like publishing: a comment held for longer than the token lives must not go out with a dead one.
        // A refresh that fails for a moment is retried; only a refused one asks to reconnect.
        const expiresAt = known?.token_expires_at?.getTime() ?? Infinity;
        if (commenter.refreshable && known?.connection_mode === "oauth" && expiresAt < Date.now() + 5 * 60_000) {
          const fresh = await beforeSend(refreshStoredTokens(channel, () => getTokenRefreshProvider(channel.platform).refreshToken(tokens)));
          tokens = fresh.tokens;
          channel.token_encrypted = fresh.tokenEncrypted;
        }
        const sent = await commenter.send(tokens, postId, text);
        return { platformMessageId: sent.platformMessageId };
      },
      onSent: async (tx, commentId) => {
        if (!publishDeliveryId || !workspaceId) return;
        await emitPostEvent(workspaceId, "post.first_comment", publishDeliveryId, {
          providerHandle: postId, firstComment: { status: "sent", commentId, reason: null },
        }, tx);
      },
    });
    if (result === "dropped_policy" || result === "skipped_unknown") await notifyFailure();
  } catch (err) {
    // Transient attempts will retry; notify only when the queue has exhausted its budget.
    if ((helpers.job?.attempts ?? 1) >= (helpers.job?.max_attempts ?? 8)) await notifyFailure();
    throw err;
  }

  helpers.logger.info(`first comment processed for post=${postId} channel=${channelId}`);
}
