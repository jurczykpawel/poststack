import type { JobHelpers } from "graphile-worker";
import type { OutgoingCommentJob } from "@/lib/queue/types";
import { and, eq, sql } from "drizzle-orm";
import { commentLogs, conversations, messages, outboundDeliveries } from "@/db/schema";
import { db } from "@/lib/db";
import { truncateCodePoints } from "@/lib/text";
import { decryptChannelToken } from "@/lib/channels/tokens";
import { getProvider } from "@/lib/platforms/registry";
import { runDelivery, deliveryFailureReason, type DeliveryChannel, type Executor } from "./delivery";

/**
 * Post a public reply to a comment via the platform API, through the durable delivery
 * state machine (see {@link runDelivery}) so a crash cannot silently double-post or lose
 * the `reply_sent` record.
 */
export async function processOutgoingComment(
  payload: OutgoingCommentJob,
  helpers: JobHelpers,
): Promise<void> {
  const { channelId, commentId, text, sentByRuleId, idempotencyKey } = payload;

  const deliveryKey = idempotencyKey ?? `job:${helpers.job.id}`;
  const manual = !!(payload.conversationId && payload.manualReplyAt && payload.workspaceId);

  // A human's reply that never goes out stays in the thread as `failed`. The ledger remembers that
  // entry, so sending the same key again works on it instead of adding another.
  const recordFailed = (thrown?: unknown) => db.transaction(async (tx) => {
    const failure = { status: "failed" as const, failure_reason: await deliveryFailureReason(deliveryKey, thrown) };
    if (payload.heldMessageId) {
      await tx.update(messages).set(failure)
        .where(and(eq(messages.id, payload.heldMessageId), eq(messages.conversation_id, payload.conversationId!)));
      return;
    }
    const [m] = await tx.insert(messages).values({ ...failure, conversation_id: payload.conversationId!, direction: "outbound", text })
      .returning({ id: messages.id });
    const linked = { ...payload, heldMessageId: m.id };
    await tx.insert(outboundDeliveries).values({
      delivery_key: deliveryKey, workspace_id: payload.workspaceId!, channel_id: channelId, contact_id: payload.contactId,
      task_name: "outgoing-comment", status: "failed", payload: linked,
    }).onConflictDoUpdate({ target: outboundDeliveries.delivery_key, set: { payload: linked } });
  });

  // While the channel is down, a human's reply waits in the thread as `held`, on the same entry.
  const persistHeld = async (tx: Executor) => {
    if (!manual) return;
    const held = { status: "held" as const, failure_reason: null };
    if (payload.heldMessageId) {
      await tx.update(messages).set(held)
        .where(and(eq(messages.id, payload.heldMessageId), eq(messages.conversation_id, payload.conversationId!)));
      return { heldMessageId: payload.heldMessageId };
    }
    const [m] = await tx.insert(messages).values({ ...held, conversation_id: payload.conversationId!, direction: "outbound", text })
      .returning({ id: messages.id });
    return { heldMessageId: m.id };
  };

  const outcome = await runDelivery({
    deliveryKey,
    channelId,
    taskName: "outgoing-comment",
    payload: payload as unknown as Record<string, unknown>,
    helpers,
    allowWhenPaused: !!payload.manualReplyAt,
    onHeld: persistHeld,
    send: async (channel: DeliveryChannel) => {
      const tokens = decryptChannelToken(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id]);
      const provider = getProvider(channel.platform);
      if (!provider.sendComment) {
        throw new Error(`Platform ${channel.platform} does not support comments`);
      }
      const sent = await provider.sendComment(tokens, commentId, text);
      return { platformMessageId: sent.platformMessageId };
    },
    onSent: async (tx, platformMessageId) => {
      if (payload.heldMessageId && payload.conversationId) {
        await tx.update(messages).set({ status: "sent", platform_message_id: platformMessageId, failure_reason: null })
          .where(and(eq(messages.id, payload.heldMessageId), eq(messages.conversation_id, payload.conversationId)));
      } else if (manual) {
        await tx.insert(messages).values({ conversation_id: payload.conversationId!, direction: "outbound", text, status: "sent", platform_message_id: platformMessageId });
      }
      if (manual) {
        await tx.update(conversations).set({ needs_manual_reply: false, last_message_at: new Date(), last_message_preview: truncateCodePoints(text, 255) })
          .where(and(eq(conversations.id, payload.conversationId!), eq(conversations.channel_id, channelId), eq(conversations.workspace_id, payload.workspaceId!), sql`(${conversations.last_message_at} IS NULL OR date_trunc('milliseconds', ${conversations.last_message_at}) <= ${payload.manualReplyAt}::timestamptz)`));
      }
      await tx
        .update(commentLogs)
        .set({ reply_sent: true, reply_text: text, matched_rule_id: sentByRuleId ?? null })
        .where(and(eq(commentLogs.platform_comment_id, commentId), eq(commentLogs.channel_id, channelId)));
    },
  }).catch(async (err) => {
    const job: { attempts: number; max_attempts: number } | undefined = helpers.job;
    if (manual && job && job.attempts >= job.max_attempts) await recordFailed(err);
    throw err;
  });
  if (outcome === "dropped_policy" && manual) await recordFailed();

  helpers.logger.info(`public reply processed for comment=${commentId}`);
}
