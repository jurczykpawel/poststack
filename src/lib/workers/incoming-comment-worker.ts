import type { JobHelpers } from "graphile-worker";
import type { IncomingCommentJob } from "@/lib/queue/types";
import { truncateCodePoints } from "@/lib/text";
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels, commentLogs, contacts, conversations, type Platform } from "@/db/schema";
import { decryptTokens } from "@/lib/crypto";
import { getProvider } from "@/lib/platforms/registry";
import { evaluateRules } from "@/lib/rules/executor";
import { claimEvent, markEventStatus, linkEventOutcome, markEventOnTerminalFailure } from "@/lib/idempotency";
import { recordResponseMetric } from "@/lib/metrics/capture";
import { dispatchAlert } from "@/lib/notifications/alert";
import { resolveContactConversation } from "./resolve-contact";
import { contactNotNewer, conversationNotNewer, lateCreatedAt, sentTime } from "./inbound-time";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { updateConversation } from "@/lib/conversations/update";
import { emitCommentReceived } from "@/lib/webhooks/inbound-events";
import { errorText, publicErrorText } from "@/lib/redact";

/** Shown in the inbox for a comment that carries no text (image, GIF, sticker). */
export const ATTACHMENT_ONLY_PLACEHOLDER = "[image]";

/**
 * Best-effort public permalink of the post a comment is on, so the inbox can link to it.
 * Facebook builds its URL from post_id at render time (no provider method), so this only does work
 * for platforms whose ids don't map to a URL by construction (Instagram). Reuses a permalink already
 * stored for another comment on the same post to avoid an API call per comment. Never throws — a
 * failed/absent permalink just means no link, which must not block logging the comment.
 */
async function resolvePostUrl(
  channel: { id: string; platform: Platform; token_encrypted: string; workspace_id?: string; platform_id?: string },
  postId: string,
  helpers: JobHelpers,
): Promise<string | null> {
  const provider = getProvider(channel.platform);
  if (!provider.getPostUrl) return null;
  const existing = await db.query.commentLogs.findFirst({
    where: and(
      eq(commentLogs.channel_id, channel.id),
      eq(commentLogs.post_id, postId),
      isNotNull(commentLogs.post_url),
    ),
    columns: { post_url: true },
  });
  if (existing?.post_url) return existing.post_url;
  try {
    return await provider.getPostUrl(decryptTokens(channel.token_encrypted, channel.workspace_id && channel.platform && channel.platform_id ? [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id] : undefined), postId);
  } catch (err) {
    helpers.logger.info(`post-url resolve failed post=${sanitizeForLog(postId)}: ${errorText(err)}`);
    return null;
  }
}

/**
 * Process an incoming comment on a Facebook post or Instagram media.
 *
 * 1. Resolve Channel from pageId
 * 2. Log the comment (dedup by unique constraint on channel_id + platform_comment_id)
 * 3. Upsert a contact + conversation for the commenter, then evaluate rules.
 *    Works first-touch: a commenter who never DM'd still gets a public reply
 *    and/or a private reply (addressed by comment_id).
 */
export async function processIncomingComment(
  payload: IncomingCommentJob,
  helpers: JobHelpers,
): Promise<void> {
  const { platform, pageId, commentId, postId, senderId, senderName, text } = payload;

  // Meta sends no text for image/GIF/sticker comments. Such a comment is logged for the inbox with
  // a display placeholder and never matched against keyword rules.
  const attachmentOnly = !text;
  const commentText = text || ATTACHMENT_ONLY_PLACEHOLDER;
  const now = Date.now();
  const sentAt = sentTime(payload.timestamp, now);

  // 1. Find active channel — scoped by platform so a numeric id shared across
  //    platforms cannot route into the wrong channel/workspace.
  const channel = await db.query.channels.findFirst({
    where: and(
      eq(channels.platform_id, pageId),
      eq(channels.platform, platform as typeof channels.platform.enumValues[number]),
      ne(channels.status, "disabled"),
      payload.channelId ? eq(channels.id, payload.channelId) : undefined,
    ),
    columns: { id: true, workspace_id: true, platform: true, status: true, platform_id: true, token_encrypted: true },
  });

  if (!channel) {
    helpers.logger.info(`No active channel for pageId=${sanitizeForLog(pageId)}, skipping`);
    if (payload.eventKey) await markEventStatus(payload.eventKey, "ignored");
    return;
  }

  // Drop the page's OWN comment — the comment-path analog of the DM path's `is_echo` skip
  // (webhooks/meta/route.ts). When a rule posts a public reply, Meta redelivers that reply as a
  // fresh `feed`/`comments` change with a NEW comment_id and `from.id === page id`. Without this
  // guard it logs as a new comment, re-matches the rule (a post_id-only rule matches EVERY comment
  // on the post), and posts yet another reply — an unbounded comment-bot self-loop that cooldown/cap
  // only slow, never stop. `platform_id` is NOT NULL, so this only ever matches a real page id
  //.
  if (senderId === channel.platform_id) {
    helpers.logger.info(`Comment from own page (commentId=${sanitizeForLog(commentId)}), skipping — self-loop guard`);
    // The edge already logged this event; record that we intentionally did not act on it.
    if (payload.eventKey) await markEventStatus(payload.eventKey, "ignored");
    return;
  }

  // 2. The comment-log row values, shared by the no-sender quick-log path and the atomic path below.
  const postUrl = payload.postUrl ?? (postId ? await resolvePostUrl(channel, postId, helpers) : null);
  const logValues = {
    channel_id: channel.id,
    workspace_id: channel.workspace_id,
    post_id: postId ?? null,
    post_url: postUrl,
    ...(payload.postTitle ? { post_title: truncateCodePoints(payload.postTitle, 255) } : {}),
    platform_comment_id: commentId,
    author_id: senderId ?? null,
    author_name: senderName ?? null,
    comment_text: commentText,
  };
  // Log the internal comment-log row id, NOT the commenter's platform author-id: the author-id is
  // contact PII (PSID-class) that the rest of the system treats as erasable (GDPR contact.erased even
  // prunes PSID-bearing dedup keys), but application logs sit outside that erasure boundary — so
  // logging it would leave an erased contact's id in rotated log files.
  const logLine = (id: string | null) =>
    id
      ? `Logged comment=${sanitizeForLog(commentId)} post=${sanitizeForLog(postId ?? "")} log=${id}`
      : `commentId=${sanitizeForLog(commentId)} already logged — re-evaluating (idempotent via event key)`;

  // A comment with no commenter id can't resolve a contact/conversation. Still log it for the inbox
  // (unique constraint dedups a redelivery) and stop — there's nothing to count unread against.
  if (!senderId) {
    const [logged] = await db
      .insert(commentLogs).values({ ...logValues, created_at: sentAt })
      .onConflictDoNothing({ target: [commentLogs.channel_id, commentLogs.platform_comment_id] })
      .returning({ id: commentLogs.id });
    helpers.logger.info(logLine(logged?.id ?? null));
    if (payload.eventKey) await markEventStatus(payload.eventKey, "recorded", { comment_log_id: logged?.id });
    return;
  }

  // 3. Resolve the commenter's identity WITHOUT mutating activity — the fresh-comment activity bump
  //    (reorder/reopen) is applied atomically with the log insert below, so a redelivery
  //    that finds the comment already logged neither reorders the inbox nor reopens it.
  const { contactId, conversationId, isAutomationPaused } = await resolveContactConversation(
    channel,
    senderId,
    senderName ?? null,
    truncateCodePoints(commentText, 255),
    // A comment belongs to a per-post thread (one thread per post the commenter touched), distinct
    // from their DM thread. postId is the thread anchor; '' when the platform omitted it.
    { mutateActivity: false, at: sentAt, thread: { type: "comment", ref: postId ?? "" } },
  );

  // 4. Log the comment AND its activity/unread counters in ONE transaction: a crash between
  //    the log insert and the counter updates would otherwise leave the comment logged but the
  //    counters permanently skipped (the retry sees the insert conflict, treats it as a duplicate —
  //    `logged=null` — and never re-applies them). A newly-logged comment is unread work + newest
  //    activity; a redelivery (insert conflict → no row) skips both. The bump here
  //    replicates what resolveContactConversation(mutateActivity:true) used to do for a fresh comment.
  const loggedId = await db.transaction(async (tx) => {
    const createdAt = sentAt && await lateCreatedAt(tx, commentLogs, conversationId, sentAt, now);
    const [logged] = await tx
      .insert(commentLogs).values({ ...logValues, conversation_id: conversationId, created_at: createdAt })
      .onConflictDoNothing({ target: [commentLogs.channel_id, commentLogs.platform_comment_id] })
      .returning({ id: commentLogs.id, created_at: commentLogs.created_at });
    if (!logged) return null;
    await emitCommentReceived(tx, logged.id, {
      workspaceId: channel.workspace_id, channelId: channel.id, platform: channel.platform,
      conversationId, contactId, createdAt: logged.created_at,
    }, postId ?? null);
    // Without a platform time the comment counts as the newest activity.
    const activityAt = sentAt ?? new Date();
    await updateConversation(tx, channel.workspace_id, conversationId,
      { last_message_at: activityAt, last_message_preview: truncateCodePoints(commentText, 255), status: "open" },
      sentAt && conversationNotNewer(sentAt));
    await tx.update(contacts)
      .set({ last_interaction_at: activityAt })
      .where(and(eq(contacts.id, contactId), sentAt && contactNotNewer(sentAt)));
    await tx.update(conversations)
      .set({ unread_count: sql`${conversations.unread_count} + 1` })
      .where(eq(conversations.id, conversationId));
    return logged.id;
  });
  helpers.logger.info(logLine(loggedId));

  // Prefer the event_key the edge logged under; fall back per-(channel, comment) for a direct
  // worker invocation that skipped the edge log.
  const eventKey = payload.eventKey ?? `comment:${channel.id}:${commentId}`;

  if (attachmentOnly) {
    // Logged and visible in the inbox; no text to match, so no rule runs. Terminal status `recorded`.
    await markEventStatus(eventKey, "recorded", { contact_id: contactId, conversation_id: conversationId, comment_log_id: loggedId });
    return;
  }

  if (isAutomationPaused || channel.status === "paused") {
    // A paused conversation OR a manually paused channel runs no automation, but the event
    // is still terminally claimed so a redelivery after unpause doesn't reply late.
    await claimEvent(eventKey, "paused", { contact_id: contactId, conversation_id: conversationId, comment_log_id: loggedId }, db, { event_type: "comment" });
    // TIMING3: record the paused outcome (a comment lives in a comment thread). After the claim.
    await recordResponseMetric(db, { eventKey, workspaceId: channel.workspace_id, channelId: channel.id, platform: channel.platform, threadType: "comment", status: "paused" });
    helpers.logger.info(`Automation paused for conversation=${conversationId}, not replying`);
    return;
  }

  // Always evaluate (even on a redelivery): the event key makes the rule fire at most once
  // — claimed in the same transaction as the reply enqueue — and any failure propagates so
  // the job retries instead of being swallowed and lost to the comment-log dedup.
  let outcome: "fired" | "no_match" | "already";
  let ruleId: string | null;
  try {
    ({ outcome, ruleId } = await evaluateRules({
      workspaceId: channel.workspace_id,
      channelId: channel.id,
      platform: channel.platform,
      conversationId,
      contactId,
      recipientPlatformId: senderId,
      text: text!,
      eventType: "comment",
      inboundCommentId: loggedId ?? (await db.query.commentLogs.findFirst({
        where: and(eq(commentLogs.channel_id, channel.id), eq(commentLogs.platform_comment_id, commentId)),
        columns: { id: true },
      }))?.id,
      postId: postId ?? undefined,
      postAlias: payload.postAlias,
      commentId,
      eventKey,
    }));
  } catch (err) {
    // On the final attempt the reply is permanently lost — record the event as `error` (with the
    // reason) before rethrowing, so the failure is visible in the log rather than silent.
    const final = await markEventOnTerminalFailure(helpers, eventKey, err, { contact_id: contactId, conversation_id: conversationId, comment_log_id: loggedId });
    if (final) await dispatchAlert({ type: "event_error", channelId: channel.id, workspaceId: channel.workspace_id, detail: publicErrorText(err) });
    throw err;
  }
  // Attach the comment-log row to the now-claimed event (the executor records contact/conversation
  // inside the fire tx; the comment-log id is only known here). Skip on `already` (a redelivery
  // must not clobber the original).
  if (outcome !== "already") await linkEventOutcome(eventKey, { comment_log_id: loggedId });
  // An unmatched comment is unhandled work for the operator — raise the attention badge, mirroring
  // the DM worker. Only for an outcome THIS call decided (`no_match`): a redelivery returns
  // `already` and leaves the flag untouched, so it can't re-raise a flag a human just cleared. A
  // reaction is deliberately NOT flagged — it's a low-signal acknowledgement, not awaiting a reply
  // (same rationale as the reopen-suppression).
  if (outcome === "no_match") {
    await db.update(conversations)
      .set({ needs_manual_reply: true })
      .where(eq(conversations.id, conversationId));
  }
  if (ruleId) {
    helpers.logger.info(`Comment rule fired: ${ruleId}`);
  }
}
