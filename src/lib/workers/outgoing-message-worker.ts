import type { JobHelpers } from "graphile-worker";
import type { OutgoingMessageJob } from "@/lib/queue/types";
import { truncateCodePoints } from "@/lib/text";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { messages, conversations, contacts, outboundDeliveries } from "@/db/schema";
import { redactSecrets, publicErrorText } from "@/lib/redact";
import { decryptChannelToken } from "@/lib/channels/tokens";
import { getProvider } from "@/lib/platforms/registry";
import { refreshIfNearExpiry } from "@/lib/channels/refresh-if-near-expiry";
import { messagingWindowState } from "@/lib/platforms/messaging-window";
import { env } from "@/lib/env";
import { runDelivery, type DeliveryChannel, type Executor } from "./delivery";
import { captureFieldFromQuickReplies } from "@/lib/contacts/capture";
import { normalizeOutgoingAttachments } from "@/lib/messages/attachments";
import { approvalIdFromDelivery } from "@/lib/approvals/delivery";

/**
 * Send an outbound message via the platform API, through the durable delivery state
 * machine (see {@link runDelivery}): the provider call is committed-between a `sending`
 * claim and an atomic `sent`+persist, so a crash can never silently duplicate the send
 * or lose the local sent record.
 */
export async function processOutgoingMessage(
  payload: OutgoingMessageJob,
  helpers: JobHelpers,
): Promise<void> {
  const { channelId, conversationId, contactId, recipientPlatformId, content, sentByRuleId, sentByUserId, isManual, idempotencyKey, heldMessageId } =
    payload;

  // A human operator's manual reply is exempt from the automation gates below. Key on `isManual`
  // (set by the manual-reply endpoint) OR `sentByUserId` — an API-key reply nulls sentByUserId yet
  // is still a human action, so sentByUserId alone would wrongly gate it.
  const isHumanReply = !!isManual || !!sentByUserId;

  // Meta 24h window: a human reply past the standard window must ride the HUMAN_AGENT tag (valid up
  // to 7 days). Auto-replies always stay RESPONSE — bots may not use HUMAN_AGENT, and they fire
  // inside the window anyway. Read the conversation's window anchor (`last_inbound_at`) at send time.
  const conv = await db.query.conversations.findFirst({
    where: eq(conversations.id, conversationId),
    columns: { platform: true, thread_type: true, last_inbound_at: true, thread_ref: true, subject: true },
  });
  const useHumanAgentTag =
    isHumanReply &&
    messagingWindowState({
      platform: conv?.platform ?? "",
      threadType: conv?.thread_type,
      lastInboundAt: conv?.last_inbound_at ?? null,
      humanAgentApproved: env.META_HUMAN_AGENT_APPROVED,
    }).useHumanAgentTag;

  // Email reply context: thread via the Gmail threadId (thread_ref) and carry the subject. In-Reply-To
  // uses the last inbound message's stored platform_message_id — which IS the RFC Message-ID
  // (`<...@mail>`) when the source mail carried one; set it only then, else rely on threadId alone.
  let emailReply: { threadId?: string; inReplyTo?: string; subject?: string } | undefined;
  if (conv?.thread_type === "email") {
    const lastInbound = await db.query.messages.findFirst({
      where: and(eq(messages.conversation_id, conversationId), eq(messages.direction, "inbound")),
      orderBy: [desc(messages.created_at)],
      columns: { platform_message_id: true },
    });
    const rfcMessageId = lastInbound?.platform_message_id;
    const inReplyTo = rfcMessageId && rfcMessageId.startsWith("<") ? rfcMessageId : undefined;
    emailReply = { threadId: conv.thread_ref || undefined, subject: conv.subject ?? undefined, inReplyTo };
  }

  // Consent re-check at delivery time: the contact may have unsubscribed in the window
  // between enqueue and send, so re-read it here — the other DM-producing paths (sequence-step,
  // follow-gate) already do. A human's OWN manual reply is exempt: unsubscribe governs automated
  // messaging, not a human agent answering a live conversation.
  // Approved replies re-check consent in runDelivery so a refusal is visible to the operator.
  if (!isHumanReply && !(idempotencyKey && approvalIdFromDelivery(idempotencyKey))) {
    const contact = await db.query.contacts.findFirst({
      where: eq(contacts.id, contactId),
      columns: { is_subscribed: true },
    });
    if (!contact?.is_subscribed) {
      helpers.logger.info(`Contact ${contactId} unsubscribed — skipping automated outgoing message`);
      return;
    }
  }

  // Park the outbound as `held` — awaiting drain, NOT `failed`. On drain
  // (heldMessageId set) the row already exists, so re-parking is a no-op; return the
  // existing/created row id so the ledger can point a drain replay back at it.
  const persistHeld = async (tx: Executor) => {
    if (heldMessageId) return { heldMessageId };
    const [m] = await tx
      .insert(messages)
      .values({
        conversation_id: conversationId,
        direction: "outbound",
        text: content.text ?? null,
        attachments: normalizeOutgoingAttachments(content),
        status: "held",
        sent_by_rule_id: sentByRuleId ?? null,
      })
      .returning({ id: messages.id });
    return { heldMessageId: m.id };
  };

  // A human's reply that never goes out (refused for good, or every retry failed) stays in the thread
  // as `failed`, so the operator sees it did not reach the contact — and an API client sees why
  // (MSGFAIL1): the ledger's last_error, which runDelivery records for every failure it classifies,
  // else the thrown error (e.g. the channel vanished before any ledger write).
  const deliveryKey = idempotencyKey ?? `job:${helpers.job.id}`;
  const recordFailed = async (thrown?: unknown) => {
    const ledger = await db.query.outboundDeliveries.findFirst({
      where: eq(outboundDeliveries.delivery_key, deliveryKey),
      columns: { last_error: true },
    });
    const detail = ledger?.last_error ?? (thrown ? publicErrorText(thrown) : null);
    const failure_reason = detail ? truncateCodePoints(redactSecrets(detail), 500) : null;
    if (heldMessageId) await db.update(messages).set({ status: "failed", failure_reason }).where(eq(messages.id, heldMessageId));
    else {
      await db.insert(messages).values({
        conversation_id: conversationId,
        direction: "outbound",
        text: content.text ?? null,
        attachments: normalizeOutgoingAttachments(content),
        status: "failed",
        failure_reason,
        sent_by_user_id: sentByUserId ?? null,
      });
    }
  };

  const outcome = await runDelivery({
    deliveryKey,
    channelId,
    taskName: "outgoing-message",
    payload: payload as unknown as Record<string, unknown>,
    helpers,
    // A human's own manual reply still goes out while the channel is paused.
    allowWhenPaused: isHumanReply,
    onHeld: persistHeld,
    send: async (channel: DeliveryChannel) => {
      let tokens = decryptChannelToken(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id]);
      const provider = getProvider(channel.platform);

      // On-demand token refresh if near expiry (shared helper, also used by the email poll).
      const refresh = await refreshIfNearExpiry(channelId, provider, tokens);
      tokens = refresh.tokens;
      if (refresh.refreshed) helpers.logger.info("Token refreshed on-demand before send");

      const sent = await provider.sendMessage(
        tokens,
        recipientPlatformId,
        content,
        emailReply
          ? { email: emailReply }
          : useHumanAgentTag
            ? { messagingTag: "HUMAN_AGENT" }
            : undefined,
      );
      return { platformMessageId: sent.platformMessageId };
    },
    onSent: async (tx, platformMessageId) => {
      if (heldMessageId) {
        await tx
          .update(messages)
          .set({ status: "sent", platform_message_id: platformMessageId, failure_reason: null })
          .where(eq(messages.id, heldMessageId));
      } else {
        await tx.insert(messages).values({
          conversation_id: conversationId,
          direction: "outbound",
          text: content.text ?? null,
          attachments: normalizeOutgoingAttachments(content),
          platform_message_id: platformMessageId,
          status: "sent",
          sent_by_rule_id: sentByRuleId ?? null,
        });
      }
      // A user_email/user_phone_number quick reply asks the user to share their address; arm this
      // conversation so the next inbound message is captured into the contact (LEADCAP1).
      const armCapture = captureFieldFromQuickReplies(content.quick_replies);
      await tx
        .update(conversations)
        .set({
          ...(payload.manualReplyAt ? { needs_manual_reply: sql`CASE WHEN date_trunc('milliseconds', ${conversations.last_message_at}) > ${payload.manualReplyAt}::timestamptz THEN ${conversations.needs_manual_reply} ELSE false END` } : {}),
          last_message_at: new Date(),
          last_message_preview: content.text ? truncateCodePoints(content.text, 255) : null,
          ...(armCapture ? { awaiting_capture: armCapture } : {}),
        })
        .where(eq(conversations.id, conversationId));
    },
  }).catch(async (err) => {
    const job: { attempts: number; max_attempts: number } | undefined = helpers.job;
    if (isHumanReply && job && job.attempts >= job.max_attempts) await recordFailed(err);
    throw err;
  });
  if (outcome === "dropped_policy" && isHumanReply) await recordFailed();
}
