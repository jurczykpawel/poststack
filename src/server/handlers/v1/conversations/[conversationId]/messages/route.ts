import { randomUUID } from "crypto";
import { and, eq, lt, desc, sql, type SQL } from "drizzle-orm";
import { authenticateWithScope } from "@/lib/auth";
import { db } from "@/lib/db";
import { messages, conversations, contactChannels, commentLogs, outboundDeliveries } from "@/db/schema";
import { ok, created, err, ApiErrors } from "@/lib/api/response";
import { env } from "@/lib/env";
import { messagingWindowState } from "@/lib/platforms/messaging-window";
import { proGate } from "@/lib/api/pro-gate";
import { addJobTx } from "@/lib/queue/client";
import { TIKTOK_COMMENT_MAX, TIKTOK_COMMENT_TOO_LONG } from "@/lib/platforms/tiktok";
import { can } from "@/lib/channels/capabilities";
import { z } from "zod";
import { emailMeta } from "@/lib/conversations/email-meta";
import { CHANNEL_REMOVED_REPLY, replyText } from "@/lib/messages/reply-text";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  // The cursor is an ISO timestamp (the previous page's `next_cursor`). Validate it as such so a
  // garbage value is a clean 400 instead of an Invalid Date that throws when Drizzle serializes the
  // query param → 500. Matches what `next_cursor` emits via Date.toISOString().
  cursor: z.string().datetime().optional(),
});

// GET /api/v1/conversations/:id/messages
export async function GET(
  request: Request,
  { params }: { params: Promise<{ conversationId: string }> }
) {
  const auth = await authenticateWithScope(request, "conversations:read");
  if (!auth) return ApiErrors.unauthorized();
  const gate = await proGate("contacts_crm");
  if (gate) return gate;

  const { conversationId } = await params;
  const conversation = await db.query.conversations.findFirst({
    where: and(eq(conversations.id, conversationId), eq(conversations.workspace_id, auth.workspaceId)),
    columns: { id: true, thread_type: true, thread_ref: true, subject: true },
  });
  if (!conversation) return ApiErrors.notFound();

  const { searchParams } = new URL(request.url);
  const parsed = querySchema.safeParse(Object.fromEntries(searchParams));
  if (!parsed.success) {
    return ApiErrors.validationError(parsed.error);
  }
  const { limit, cursor } = parsed.data;

  const conds: SQL[] = [eq(messages.conversation_id, conversationId)];
  if (cursor) conds.push(lt(messages.created_at, new Date(cursor)));

  const rows = await db.query.messages.findMany({
    where: and(...conds),
    orderBy: desc(messages.created_at),
    limit: limit + 1,
    columns: {
      id: true,
      direction: true,
      text: true,
      status: true,
      failure_reason: true,
      platform_message_id: true,
      sent_by_rule_id: true,
      sent_by_user_id: true,
      created_at: true,
    },
  });

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].created_at.toISOString() : null;

  // Return in chronological order (oldest first) for the UI
  return ok([...items].reverse(), { has_more: hasMore, next_cursor: nextCursor, ...emailMeta(conversation) });
}

const sendSchema = z.object({
  text: replyText.refine((text) => !text.includes("\u0000"), "Reply text must not contain null characters."),
});

// POST /api/v1/conversations/:id/messages — manual reply
export async function POST(
  request: Request,
  { params }: { params: Promise<{ conversationId: string }> }
) {
  const auth = await authenticateWithScope(request, "conversations:write");
  if (!auth) return ApiErrors.unauthorized();
  // Manual (human) replying is PRO — free relies on rule auto-replies, and handles a needs-reply
  // case in the native app. Rule-driven sends go through the worker, not here, so they stay free.
  const gate = await proGate("manual_reply");
  if (gate) return gate;

  const { conversationId } = await params;
  const conversation = await db.query.conversations.findFirst({
    where: and(eq(conversations.id, conversationId), eq(conversations.workspace_id, auth.workspaceId)),
    columns: { id: true, channel_id: true, contact_id: true, platform: true, thread_type: true, last_inbound_at: true, last_message_at: true },
    with: { channel: { columns: { deleted_at: true, metadata: true } } },
  });
  if (!conversation) return ApiErrors.notFound();

  const idemHeader = request.headers.get("Idempotency-Key");
  const removed = conversation.channel.deleted_at ? err("reply_unavailable", CHANNEL_REMOVED_REPLY, 422) : null;
  if (removed && !idemHeader) return removed;

  // Meta DM past the 24h window: refuse up front (Human Agent only when the operator has Meta's approval).
  const win = messagingWindowState({
    platform: conversation.platform,
    threadType: conversation.thread_type,
    lastInboundAt: conversation.last_inbound_at,
    humanAgentApproved: env.META_HUMAN_AGENT_APPROVED,
  });
  if (!win.canSend) return removed ?? err("messaging_window_closed", win.label ?? "Messaging window closed", 422);

  const body = await readJsonBody(request, {});
  const parsed = sendSchema.safeParse(body);
  if (!parsed.success) {
    return ApiErrors.validationError(parsed.error);
  }

  const publicReply = conversation.thread_type === "comment";
  if (!can({ platform: conversation.platform, metadata: conversation.channel.metadata }, publicReply ? "comment_reply" : "dm")) {
    return removed ?? err("reply_unavailable", "This channel does not support this type of reply.", 422);
  }
  const parent = publicReply ? await db.query.commentLogs.findFirst({
    where: and(eq(commentLogs.workspace_id, auth.workspaceId), eq(commentLogs.conversation_id, conversation.id), eq(commentLogs.channel_id, conversation.channel_id)),
    orderBy: [desc(commentLogs.created_at), desc(commentLogs.id)],
    columns: { platform_comment_id: true },
  }) : undefined;
  if (publicReply && !parent) return removed ?? err("reply_unavailable", "The original comment is unavailable — reply on the platform.", 422);

  if (publicReply && conversation.platform === "tiktok" && parsed.data.text.length > TIKTOK_COMMENT_MAX) {
    return removed ?? err("reply_too_long", TIKTOK_COMMENT_TOO_LONG, 422);
  }

  const contactChannel = await db.query.contactChannels.findFirst({
    where: and(
      eq(contactChannels.contact_id, conversation.contact_id),
      eq(contactChannels.channel_id, conversation.channel_id),
    ),
    columns: { platform_sender_id: true },
  });
  if (!contactChannel) {
    return removed ?? ApiErrors.badRequest("No platform identity found for this contact");
  }

  // A client that retries after a timeout/lost response must not create a second reply.
  // When the caller supplies Idempotency-Key, derive a deterministic key (scoped to the
  // workspace+conversation) and use it as the graphile job key AND the outbound send key —
  // so a repeat enqueues at most one job and sends at most once. Without a key we
  // fall back to a fresh uuid (each call is independent).
  // graphile-worker hard-caps job_key at 512 chars; the key embeds two UUIDs + a prefix, so an
  // unbounded header would overflow it and surface as a 500. Bound it well under the limit.
  if (idemHeader && idemHeader.length > 200) {
    return ApiErrors.badRequest("Idempotency-Key must be at most 200 characters");
  }
  const replyKey = idemHeader
    ? `manual-reply:${auth.workspaceId}:${conversation.id}:${idemHeader}`
    : randomUUID();

  // sentByUserId is null for api-key auth (it's a users.id FK).
  const userId = auth.userId.startsWith("api-key:") ? undefined : auth.userId;
  const refusal = await db.transaction(async (tx) => {
    let previous: { text: string | null; entry: string | null } | undefined;
    if (idemHeader) {
      // Requests sharing a key take turns, so each one sees what the previous one queued.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${replyKey}, 0))`);
      // One statement, one snapshot: a job that finishes meanwhile is in the ledger or still queued.
      const { rows } = await tx.execute(sql`
        select coalesce(payload#>>'{content,text}', payload->>'text') as text, coalesce(payload->>'heldMessageId', payload->>'failedMessageId') as entry, 0 as source
          from ${outboundDeliveries} where delivery_key = ${replyKey} and workspace_id = ${auth.workspaceId}
        union all
        select coalesce(payload#>>'{content,text}', payload->>'text'), payload->>'heldMessageId', 1
          from graphile_worker._private_jobs where key = ${replyKey}
        order by source limit 1`);
      previous = rows[0] as typeof previous;
      if (previous?.text != null && previous.text !== parsed.data.text) return err("idempotency_key_reused", "This Idempotency-Key was already used with different text.", 422);
    }
    if (removed) return previous ? undefined : removed;
    // The reply is in the thread from the start; a repeated request stays on the entry it already has.
    const heldMessageId = previous ? previous.entry ?? undefined : (await tx.insert(messages).values({
      conversation_id: conversation.id, direction: "outbound", text: parsed.data.text, status: "pending", sent_by_user_id: userId,
    }).returning({ id: messages.id }))[0]!.id;
    const manualReplyAt = (conversation.last_message_at ?? new Date(0)).toISOString();
    if (parent) {
      await addJobTx(tx, "outgoing-comment", {
        workspaceId: auth.workspaceId, channelId: conversation.channel_id, contactId: conversation.contact_id, conversationId: conversation.id,
        commentId: parent.platform_comment_id, text: parsed.data.text, manualReplyAt,
        idempotencyKey: replyKey, heldMessageId,
      }, { jobKey: idemHeader ? replyKey : undefined });
      return;
    }
    await addJobTx(tx, "outgoing-message", {
      channelId: conversation.channel_id,
      conversationId: conversation.id,
      contactId: conversation.contact_id,
      recipientPlatformId: contactChannel.platform_sender_id,
      content: { text: parsed.data.text },
      // An API-key reply has no user, but this IS a human reply — carry that explicitly so the
      // worker's human-agent exemption (consent skip + send-while-paused)
      // doesn't silently drop/hold an operator's reply sent via the API (the primary interface).
      sentByUserId: userId,
      isManual: true,
      manualReplyAt,
      idempotencyKey: replyKey,
      heldMessageId,
    }, { jobKey: idemHeader ? replyKey : undefined });
  });

  return refusal ?? created({ queued: true });
}
