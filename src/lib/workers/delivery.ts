import type { JobHelpers } from "graphile-worker";
import { and, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels, conversations, messages, outboundDeliveries, type Platform } from "@/db/schema";
import { TokenInvalidError, MessagingPolicyError, RateLimitError, isAmbiguousSendError, noteSendError, deliveryErrorText } from "@/lib/platforms/errors";
import { TokenInvalidError as PublishingTokenInvalidError } from "@/lib/providers/errors";
import { drainIfActive } from "@/lib/channels/drain";
import { markChannelNeedsReauth } from "@/lib/channels/health";
import { dispatchAlert } from "@/lib/notifications/alert";
import { addJob } from "@/lib/queue/client";
import type { TaskName, TaskPayloadMap } from "@/lib/queue/types";
import { recordFirstResponse } from "@/lib/metrics/capture";
import { approvalIdFromDelivery, recordApprovalFailure } from "@/lib/approvals/delivery";
import { isContactSubscribed } from "@/lib/contacts/consent";
import { redactSecrets, publicErrorText } from "@/lib/redact";
import { RETRY_PROMISE } from "@/lib/providers/http";
import { truncateCodePoints } from "@/lib/text";

/** Stop re-enqueueing a perpetually rate-limited delivery once the ledger has counted this many
 *  attempts, so it fails (dead-letters) rather than rescheduling forever. */
const RATE_LIMIT_MAX_REQUEUE = 10;

/** Upper bound on the random spread added to a rate-limit retry, so a burst that all received the
 *  same Retry-After doesn't wake as a synchronized herd and immediately re-throttle. */
const RATE_LIMIT_JITTER_CAP_MS = 30_000;

/** A Drizzle db handle or an open transaction. */
export type Executor = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type DeliveryTaskName =
  | "outgoing-message"
  | "outgoing-comment"
  | "outgoing-first-comment"
  | "publish-story"
  | "outgoing-private-reply";

/** The channel fields the delivery state machine needs. */
export interface DeliveryChannel {
  id: string;
  workspace_id: string;
  platform: Platform;
  platform_id: string;
  token_encrypted: string;
  status: "active" | "needs_reauth" | "paused" | "disabled";
}

export type DeliveryResult =
  | "sent"
  | "held"
  | "dropped_policy"
  | "rate_limited"
  | "skipped_duplicate"
  | "skipped_unknown"
  | "skipped_terminal";

export interface RunDeliveryArgs {
  /** Deterministic per logical send, stable across retries of the same job. */
  deliveryKey: string;
  channelId: string;
  taskName: DeliveryTaskName;
  /** Full typed job payload, persisted so a drain can re-dispatch the exact operation. */
  payload: Record<string, unknown>;
  helpers: JobHelpers;
  /** A human's own manual reply still sends while the channel is paused. */
  allowWhenPaused?: boolean;
  /** Perform the provider send. Throw `TokenInvalidError` for a dead token, any other error for a transient failure. */
  send: (channel: DeliveryChannel) => Promise<{ platformMessageId?: string | null }>;
  /** Persist local sent-state in the SAME transaction that marks the delivery `sent` (closes the claim↔persist window). */
  onSent: (tx: Executor, platformMessageId: string | null) => Promise<void>;
  /**
   * Park local state (e.g. an inbox `held` message row) when the channel is down, in the
   * transaction that holds the delivery. Optional.
   * Return the parked message row id so the held ledger payload can point a drain replay back
   * at the same row.
   */
  onHeld?: (tx: Executor) => Promise<{ heldMessageId?: string } | void>;
  /** The Inbox destination when an approved private reply originated on a comment thread. */
  dmConversationId?: string;
}

/** A delivery in one of these states may be (re)attempted; others are terminal. */
const REATTEMPTABLE = ["pending", "failed", "held"] as const;

/** A claim this old has no running sender. A text send takes seconds (email at worst about 10 minutes);
 *  a story prepares video, so it waits as long as graphile holds a locked job. */
export const abandonedAfterMs = (taskName: string) => (taskName === "publish-story" ? 4 * 3_600_000 : 15 * 60_000);

/** When a job that found another one sending its delivery looks at the outcome again. */
const RECHECK_DELAY_MS = 60_000;

/** Why a delivery never went out, for the inbox entry: the ledger's last_error (recorded for every
 *  failure {@link runDelivery} classifies), else the thrown error (e.g. no ledger write happened). */
async function deliveryFailureReason(deliveryKey: string, thrown?: unknown): Promise<string | null> {
  const ledger = await db.query.outboundDeliveries.findFirst({
    where: eq(outboundDeliveries.delivery_key, deliveryKey),
    columns: { last_error: true },
  });
  const detail = ledger?.last_error ?? (thrown ? deliveryErrorText(thrown) : null);
  return detail ? truncateCodePoints(redactSecrets(detail), 500) : null;
}

/**
 * A person's reply that never goes out stays in the thread as one `failed` entry. The ledger
 * remembers that entry, so sending the same key again works on it instead of adding another.
 */
export async function recordFailedReply({ deliveryKey, taskName, payload, entry, thrown }: {
  deliveryKey: string;
  taskName: DeliveryTaskName;
  payload: { channelId: string; contactId?: string; conversationId?: string; heldMessageId?: string };
  entry: Pick<typeof messages.$inferInsert, "text" | "attachments" | "sent_by_user_id" | "sent_by_rule_id">;
  thrown?: unknown;
}): Promise<void> {
  const failure = { status: "failed" as const, failure_reason: await deliveryFailureReason(deliveryKey, thrown) };
  const conversationId = payload.conversationId!;
  await db.transaction(async (tx) => {
    const ledger = await tx.query.outboundDeliveries.findFirst({
      where: eq(outboundDeliveries.delivery_key, deliveryKey),
      columns: { payload: true, status: true },
    });
    // The entry may have been parked during this very attempt, so the job does not name it yet.
    let entryId = payload.heldMessageId ?? (ledger?.payload as { heldMessageId?: string } | null)?.heldMessageId;
    if (entryId) {
      // A send that is under way, done or unclear decides the entry itself.
      if (ledger?.status === "sending" || ledger?.status === "sent" || ledger?.status === "unknown") return;
      await tx.update(messages).set(failure).where(and(eq(messages.id, entryId), eq(messages.conversation_id, conversationId)));
      if (ledger) return;
    }
    const conversation = await tx.query.conversations.findFirst({ where: eq(conversations.id, conversationId), columns: { workspace_id: true } });
    if (!conversation) return;
    if (!entryId) {
      [{ id: entryId }] = await tx.insert(messages).values({ ...entry, ...failure, conversation_id: conversationId, direction: "outbound" })
        .returning({ id: messages.id });
    }
    // Remembered even without a send attempt, so a repeated request finds this entry.
    const linked = { ...payload, heldMessageId: entryId };
    await tx.insert(outboundDeliveries).values({
      delivery_key: deliveryKey, workspace_id: conversation.workspace_id, channel_id: payload.channelId, contact_id: payload.contactId,
      task_name: taskName, status: "failed", payload: linked,
    }).onConflictDoUpdate({ target: outboundDeliveries.delivery_key, set: { payload: linked } });
  });
}

/** End a claimed send as unclear; its parked entry no longer waits for the channel. False when not `sending`. */
export function markUnknown(where: SQL, detail: string, entryId: unknown): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx.update(outboundDeliveries).set({ status: "unknown", last_error: detail })
      .where(and(where, eq(outboundDeliveries.status, "sending"))).returning({ id: outboundDeliveries.id });
    if (rows.length && typeof entryId === "string") {
      await tx.update(messages).set({ status: "pending" }).where(and(eq(messages.id, entryId), eq(messages.status, "held")));
    }
    return rows.length > 0;
  });
}

/** Whether the thread is still there to write into; holds it there until the transaction ends. */
export async function threadExists(tx: Executor, conversationId: string): Promise<boolean> {
  return (await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, conversationId)).for("key share")).length > 0;
}

/**
 * Turn the entry that waited for this send into the sent message, dated when it went out. The platform's
 * copy of it may be in the thread already (see incoming-echo-worker): it hands over its receipts and goes.
 */
export async function markEntrySent(
  tx: Executor, entryId: string, conversationId: string, platformMessageId: string | null,
  /** What to store when retention has removed the entry meanwhile. */
  removed: Pick<typeof messages.$inferInsert, "text" | "attachments" | "sent_by_user_id">,
): Promise<{ copyWasStored: boolean }> {
  const entry = and(eq(messages.id, entryId), eq(messages.conversation_id, conversationId));
  const [found] = await tx.update(messages).set({
    status: "sent", failure_reason: null,
    created_at: sql`case when ${messages.status} = 'pending' then current_timestamp else ${messages.created_at} end`,
  }).where(entry).returning({ id: messages.id });
  if (!found) {
    if (!await threadExists(tx, conversationId)) return { copyWasStored: false };
    const [stored] = await tx.insert(messages).values({ ...removed, conversation_id: conversationId, direction: "outbound", status: "sent", platform_message_id: platformMessageId })
      .onConflictDoUpdate({ target: [messages.conversation_id, messages.platform_message_id], set: { status: "sent" } }).returning();
    return { copyWasStored: stored.delivered_at !== null };
  }
  if (!platformMessageId) return { copyWasStored: false };
  // Taking the id with an upsert also waits for a copy that is being stored right now.
  const [copy] = await tx.insert(messages).values({ conversation_id: conversationId, direction: "outbound", platform_message_id: platformMessageId })
    .onConflictDoUpdate({ target: [messages.conversation_id, messages.platform_message_id], set: { platform_message_id: platformMessageId } })
    .returning();
  if (copy.id === entryId) return { copyWasStored: false };
  await tx.delete(messages).where(eq(messages.id, copy.id));
  await tx.update(messages).set({ platform_message_id: platformMessageId, delivered_at: copy.delivered_at, read_at: copy.read_at }).where(entry);
  // The upsert's own placeholder has no delivery time; the platform's copy always has one.
  return { copyWasStored: copy.delivered_at !== null };
}

/**
 * Drive one outbound send through a durable, crash-safe state machine.
 *
 * `pending → sending → sent` is the happy path; the provider call is committed-between a
 * `sending` claim and an atomic `sent`+local-persist. Two crash windows are closed:
 *  - A crash AFTER the provider accepted but BEFORE we recorded it leaves `sending`; the
 *    retry sees `sending` and refuses to re-send (→ `unknown`), so a real recipient is never
 *    sent a silent duplicate. We do not claim exactly-once across the provider boundary.
 *  - The success write and the local-state write share one transaction, so we can never end
 *    up `sent` without local state or vice-versa.
 *
 * A caught transient error records a retryable state and rethrows, so graphile retries cleanly.
 */
export async function runDelivery(args: RunDeliveryArgs): Promise<DeliveryResult> {
  let quiet = false;
  try {
    return await attemptDelivery(args, () => { quiet = true; });
  } catch (e) {
    const job = args.helpers.job;
    if (!quiet && job?.attempts >= job?.max_attempts) await alertDeadDelivery(args, e).catch(() => {});
    throw e;
  }
}

/** The last try failed, whatever it failed on. An unfinished or unclear send is reported as unclear instead,
 *  and one that another job delivered meanwhile needs no report. */
async function alertDeadDelivery({ deliveryKey, channelId }: RunDeliveryArgs, error: unknown): Promise<void> {
  // Best effort: the database may be what failed.
  const ledger = await db.query.outboundDeliveries.findFirst({ where: eq(outboundDeliveries.delivery_key, deliveryKey), columns: { status: true } }).catch(() => undefined);
  if (ledger?.status === "sending" || ledger?.status === "unknown" || ledger?.status === "sent") return;
  const channel = await db.query.channels.findFirst({ where: eq(channels.id, channelId), columns: { workspace_id: true } }).catch(() => undefined);
  await dispatchAlert({ type: "delivery_failed", channelId, workspaceId: channel?.workspace_id, detail: deliveryErrorText(error).replace(RETRY_PROMISE, "") });
}

async function attemptDelivery(args: RunDeliveryArgs, keepQuiet: () => void): Promise<DeliveryResult> {
  const { deliveryKey, channelId, taskName, payload, helpers, allowWhenPaused, send, onSent, onHeld } = args;
  // The addressed contact (DM / follow-gate carry it; public comments don't). Stamping it on
  // the ledger row gives the FK that makes a contact erasure cascade here.
  const contactId = typeof payload.contactId === "string" ? payload.contactId : null;
  const approvalId = approvalIdFromDelivery(deliveryKey);

  const ownSend = and(eq(outboundDeliveries.status, "sending"), sql`${outboundDeliveries.payload}->>'claimJobId' = ${helpers.job?.id ?? null}`);

  // Park the send durably: record the FULL typed payload + original task on the ledger so a
  // drain can re-dispatch the exact operation later, and run the worker's local park
  // (e.g. an inbox `held` row). The stored payload pins `idempotencyKey` to this delivery key
  // (so the replay reuses this very row) and points back at the parked local row.
  const markHeld = async (workspaceId: string, lastError: string | null, rejectedToken?: string): Promise<boolean> => {
    const heldPayload: Record<string, unknown> = { ...payload, idempotencyKey: deliveryKey };
    const parked = await db.transaction(async (tx) => {
      const state = { status: "held" as const, payload: heldPayload, last_error: lastError };
      // Another job's send in progress (or finished) is not ours to park.
      const [row] = await tx.insert(outboundDeliveries).values({
        ...state, delivery_key: deliveryKey, workspace_id: workspaceId, channel_id: channelId,
        contact_id: contactId, task_name: taskName, attempts: 1,
      }).onConflictDoUpdate({
        target: outboundDeliveries.delivery_key, set: { ...state, updated_at: new Date() },
        setWhere: or(inArray(outboundDeliveries.status, [...REATTEMPTABLE]), ownSend),
      }).returning({ id: outboundDeliveries.id });
      if (!row) return false;
      const held = await onHeld?.(tx);
      if (held?.heldMessageId) {
        await tx.update(outboundDeliveries).set({ payload: { ...heldPayload, heldMessageId: held.heldMessageId } }).where(eq(outboundDeliveries.id, row.id));
      }
      const conversationId = args.dmConversationId ?? payload.conversationId;
      if (approvalId && typeof payload.heldMessageId === "string" && typeof conversationId === "string") {
        await tx.update(messages).set({ status: "held", failure_reason: null })
          .where(and(eq(messages.id, payload.heldMessageId), eq(messages.conversation_id, conversationId)));
      }
      return true;
    });
    if (rejectedToken !== undefined) await markChannelNeedsReauth(channelId, lastError!, undefined, rejectedToken);
    // The send is parked awaiting a drain — surface it (throttled per channel).
    // A rejected Story token already triggers the channel reconnect alert.
    if (parked && !await drainIfActive(channelId, workspaceId) && !(taskName === "publish-story" && rejectedToken !== undefined)) await dispatchAlert({ type: "delivery_held", channelId, workspaceId, detail: lastError ?? undefined });
    return parked;
  };

  // The other job may still fail, and the repeated request leaves it no retry of its own.
  const checkBackLater = async (): Promise<DeliveryResult> => {
    await addJob(taskName as TaskName, payload as unknown as TaskPayloadMap[TaskName], { jobKey: `recheck:${deliveryKey}`, delayMs: RECHECK_DELAY_MS });
    helpers.logger.info(`delivery ${deliveryKey} is being sent by another job — checking back later`);
    return "skipped_duplicate";
  };

  // 1. Reconcile any prior delivery for this key before doing any work.
  const prior = await db.query.outboundDeliveries.findFirst({
    where: eq(outboundDeliveries.delivery_key, deliveryKey),
  });
  if (prior) {
    if (prior.status === "sent") {
      helpers.logger.info(`delivery ${deliveryKey} already sent — skipping duplicate`);
      return "skipped_duplicate";
    }
    if (prior.status === "sending") {
      const claimedBy = (prior.payload as Record<string, unknown> | null)?.claimJobId;
      if (claimedBy && claimedBy !== helpers.job?.id && Date.now() - prior.updated_at.getTime() < abandonedAfterMs(taskName)) {
        return checkBackLater();
      }
      // A previous attempt committed `sending` then died before recording the outcome.
      // We cannot tell whether the provider accepted it; re-sending risks a duplicate to a
      // real recipient. Record the ambiguity and stop (at-most-once across the boundary).
      const detail = "interrupted after dispatch";
      const marked = await markUnknown(eq(outboundDeliveries.id, prior.id), detail, (prior.payload as Record<string, unknown> | null)?.heldMessageId);
      // Another job marked it and reports it.
      if (!marked) return "skipped_terminal";
      if (!approvalId) await dispatchAlert({ type: "delivery_failed", channelId, workspaceId: prior.workspace_id, detail: `Delivery unknown: ${detail}` });
      helpers.logger.info(`delivery ${deliveryKey} interrupted mid-send — marked unknown, not re-sending`);
      return "skipped_unknown";
    }
    const failedApproval = approvalId && prior.status === "failed" && (prior.payload as Record<string, unknown>).failedMessageId;
    if (!(REATTEMPTABLE as readonly string[]).includes(prior.status) || failedApproval) {
      // A failed approval must be returned to pending by an explicit retry.
      // A refusal recorded just before the worker stopped still has to reach the waiting entry.
      if (prior.status === "expired" && typeof payload.heldMessageId === "string") {
        await db.update(messages).set({ status: "failed", failure_reason: prior.last_error })
          .where(and(eq(messages.id, payload.heldMessageId), eq(messages.status, "pending")));
      }
      helpers.logger.info(`delivery ${deliveryKey} terminal (${prior.status}) — skipping`);
      return "skipped_terminal";
    }
    // Continue on the parked inbox row, so the thread keeps one entry whoever sends it.
    const parkedAs = (prior.payload as Record<string, unknown> | null)?.heldMessageId;
    if (parkedAs && payload.heldMessageId !== parkedAs) {
      await addJob(taskName as TaskName, { ...payload, heldMessageId: parkedAs } as unknown as TaskPayloadMap[TaskName], { jobKey: `recheck:${deliveryKey}` });
      return "skipped_duplicate";
    }
    // pending / failed / held → fall through and (re)attempt.
  }

  // 2. Load the channel and gate on its health.
  const channel = await db.query.channels.findFirst({
    where: eq(channels.id, channelId),
    columns: { platform_id: true, id: true, workspace_id: true, platform: true, token_encrypted: true, status: true, deleted_at: true },
  });
  const unavailable = "The channel was removed or disabled.";
  if (!channel || channel.deleted_at || channel.status === "disabled") helpers.logger.info(`delivery ${deliveryKey}: channel ${channelId} not found or disabled`);
  // The operator took the channel away and no earlier try failed: nothing new to tell them.
  if ((!channel || channel.deleted_at || channel.status === "disabled") && !prior?.last_error) keepQuiet();
  if (!channel) throw new Error(unavailable);

  const finalAttempt = helpers.job?.attempts >= helpers.job?.max_attempts;
  /** False when the send was given up as unclear meanwhile: only a definite refusal may overrule that. */
  const recordFailure = async (detail: string, outcome: "failed" | "expired" = "failed", terminal = finalAttempt, guard?: SQL): Promise<boolean> => {
    const status = approvalId && !terminal ? "pending" : outcome;
    const scope = and(eq(outboundDeliveries.delivery_key, deliveryKey), eq(outboundDeliveries.workspace_id, channel.workspace_id), guard);
    if (approvalId && terminal) {
      return db.transaction(async (tx) => {
        const [row] = await tx.select({ status: outboundDeliveries.status }).from(outboundDeliveries).where(scope).for("update");
        if ((guard && !row) || (row?.status === "unknown" && outcome === "failed")) return false;
        const nextPayload = await recordApprovalFailure(tx, {
          approvalId, workspaceId: channel.workspace_id, channelId, payload, reason: detail, dmConversationId: args.dmConversationId,
        });
        const failure = { status, last_error: detail, payload: nextPayload } as const;
        await tx.insert(outboundDeliveries).values({
          delivery_key: deliveryKey, workspace_id: channel.workspace_id, channel_id: channelId,
          contact_id: contactId, task_name: taskName, ...failure,
        }).onConflictDoUpdate({ target: outboundDeliveries.delivery_key, set: failure, setWhere: scope });
        return true;
      });
    }
    const rows = await db.update(outboundDeliveries).set({ status, last_error: detail })
      .where(and(scope, outcome === "failed" ? ne(outboundDeliveries.status, "unknown") : undefined)).returning({ id: outboundDeliveries.id });
    return rows.length > 0;
  };

  if (channel.deleted_at || channel.status === "disabled") {
    // The last try names the channel, not what an earlier try ran into.
    if (finalAttempt) {
      if (approvalId) await recordFailure(unavailable);
      else await db.update(outboundDeliveries).set({ last_error: unavailable })
        .where(and(eq(outboundDeliveries.delivery_key, deliveryKey), eq(outboundDeliveries.workspace_id, channel.workspace_id), ne(outboundDeliveries.status, "unknown")));
    }
    throw new Error(unavailable);
  }
  if (approvalId && contactId && !await isContactSubscribed(db, contactId)) {
    await recordFailure("Contact is unsubscribed", "expired", true);
    return "dropped_policy";
  }
  const blockedByPause = channel.status === "paused" && !allowWhenPaused;
  if (channel.status === "needs_reauth" || blockedByPause) {
    if (!await markHeld(channel.workspace_id, null)) return checkBackLater();
    helpers.logger.info(`channel ${channelId} ${channel.status} — delivery ${deliveryKey} held`);
    return "held";
  }

  // 3. Claim the work: commit `sending` BEFORE the provider call so a crash leaves a
  //    recoverable record (the reconcile in step 1 catches it on retry). The status condition
  //    makes the claim exclusive: of several jobs for one key only one gets a row back.
  const claimPayload = { ...payload, claimJobId: helpers.job?.id };
  const claimed = await db
    .insert(outboundDeliveries)
    .values({
      delivery_key: deliveryKey,
      workspace_id: channel.workspace_id,
      channel_id: channelId,
      contact_id: contactId,
      task_name: taskName,
      payload: claimPayload,
      status: "sending",
      attempts: 1,
      updated_at: new Date(), // the claim's age is read against this clock, not the database's
    })
    .onConflictDoUpdate({
      target: outboundDeliveries.delivery_key,
      set: { status: "sending", attempts: sql`${outboundDeliveries.attempts} + 1`, payload: claimPayload, updated_at: new Date() },
      setWhere: inArray(outboundDeliveries.status, [...REATTEMPTABLE]),
    })
    .returning({ id: outboundDeliveries.id });
  if (claimed.length === 0) {
    return checkBackLater();
  }

  // 4. Send via the provider.
  let platformMessageId: string | null = null;
  try {
    const res = await send(channel);
    platformMessageId = res.platformMessageId ?? null;
  } catch (e) {
    noteSendError(e);
    if (isAmbiguousSendError(e)) {
      const detail = redactSecrets(publicErrorText(e));
      const marked = await markUnknown(and(eq(outboundDeliveries.delivery_key, deliveryKey), eq(outboundDeliveries.workspace_id, channel.workspace_id))!,
        detail, payload.heldMessageId);
      // The sweep gave this send up first and has reported it.
      if (!marked) return "skipped_terminal";
      // An approved draft already shows this in its history.
      if (!approvalId) await dispatchAlert({ type: "delivery_failed", channelId, workspaceId: channel.workspace_id, detail: `Delivery unknown: ${detail}` });
      helpers.logger.info(`delivery ${deliveryKey} marked unknown after an interrupted send`);
      return "skipped_unknown";
    }
    if (e instanceof TokenInvalidError || e instanceof PublishingTokenInvalidError) {
      // Dead token — park (held) and open the breaker. Not retried from here. But the row is
      // currently committed `sending`; if the park/flag bookkeeping itself fails, demote it to
      // `failed` (reattemptable) and rethrow so the retry re-sends — otherwise the retry would
      // see a stuck `sending` and drop the message as an `unknown` crash.
      try {
        await markHeld(channel.workspace_id, e.message, channel.token_encrypted);
      } catch (markErr) {
        await recordFailure(e.message, "failed", finalAttempt, or(ownSend, eq(outboundDeliveries.status, "held")));
        throw markErr;
      }
      helpers.logger.info(`channel ${channelId} token invalid on ${taskName} — held`);
      return "held";
    }
    if (e instanceof MessagingPolicyError) {
      // Policy rejection (e.g. outside the 24h window) — retrying can't fix it. Record a terminal
      // `expired` with the reason and DO NOT rethrow, so a stale sequence step can't grind every
      // attempt into the dead-letter queue. The ledger row is the operator-visible record.
      await recordFailure(e.message, "expired", true);
      helpers.logger.info(`delivery ${deliveryKey} dropped — ${e.message} (not retried)`);
      return "dropped_policy";
    }
    if (e instanceof RateLimitError) {
      // The platform is throttling us. Record `failed` (reattemptable) and re-enqueue THIS exact
      // delivery at the provider's Retry-After, instead of letting graphile's short exponential
      // backoff burn the retry budget against a window that may be minutes long and dead-letter a
      // message that would otherwise go through. The stored idempotency-key makes the
      // replay reuse this very ledger row, and a deterministic jobKey collapses repeats into one
      // pending retry. Bounded by the ledger attempt count so a permanent throttle still gives up.
      const attempts = (prior?.attempts ?? 0) + 1;
      if (!await recordFailure(e.message, "failed", attempts >= RATE_LIMIT_MAX_REQUEUE && finalAttempt)) return "skipped_terminal";
      if (attempts < RATE_LIMIT_MAX_REQUEUE) {
        // Wait AT LEAST the provider's Retry-After, plus a random spread so a throttled burst that
        // all got the same value doesn't re-collide the instant the window opens. Floor the
        // spread window so a Retry-After of exactly 0 (misconfigured proxy, or a past HTTP-date under
        // clock skew) still gets non-zero jitter rather than re-colliding at delay 0.
        const jitterWindow = Math.min(Math.max(e.retryAfterMs, 1_000), RATE_LIMIT_JITTER_CAP_MS);
        const delayMs = e.retryAfterMs + Math.floor(Math.random() * jitterWindow);
        try {
          await addJob(taskName as TaskName, payload as unknown as TaskPayloadMap[TaskName], { jobKey: `ratelimit:${deliveryKey}`, delayMs });
        } catch (err) {
          if (approvalId && finalAttempt) await recordFailure(e.message);
          throw err;
        }
        helpers.logger.info(`delivery ${deliveryKey} rate-limited — retry in ~${Math.round(delayMs / 1000)}s (attempt ${attempts})`);
        return "rate_limited";
      }
      helpers.logger.info(`delivery ${deliveryKey} rate-limited past retry budget — failing`);
      throw e;
    }
    // Transient: we caught it, so the provider (most likely) did not accept the send.
    // Rethrow so graphile retries. Approvals stay pending until the final attempt fails.
    const detail = deliveryErrorText(e);
    if (!await recordFailure(finalAttempt ? detail.replace(RETRY_PROMISE, "") : detail)) return "skipped_terminal";
    throw e;
  }

  // TIMING2/4: a measurable first-response carries the inbound trigger's identity. Read it off the
  // stored payload so the `sent` write can fill the metric's first-response latency in the same tx.
  const measurable = payload.measurable === true;
  const triggerEventId = typeof payload.triggerEventId === "string" ? payload.triggerEventId : null;
  const triggerReceivedAt = typeof payload.triggerReceivedAt === "string" ? new Date(payload.triggerReceivedAt) : null;

  // 5. Record success and local state atomically (closes the claim↔persist window).
  await db.transaction(async (tx) => {
    await tx
      .update(outboundDeliveries)
      .set({ status: "sent", platform_message_id: platformMessageId, last_error: null })
      .where(eq(outboundDeliveries.delivery_key, deliveryKey));
    await onSent(tx, platformMessageId);
    // TIMING4: fill first_response_ms for the FIRST measurable send to this trigger. first-write-wins
    // (the `first_response_ms IS NULL` guard) means a later sequence message or a graphile retry is a
    // no-op; a missing/absent metric row is a no-op too (never fabricate a partial row here).
    if (measurable && triggerEventId && triggerReceivedAt && !Number.isNaN(triggerReceivedAt.getTime())) {
      await recordFirstResponse(tx, { triggerEventId, triggerReceivedAt, sentAt: new Date() });
    }
  });

  helpers.logger.info(`delivery ${deliveryKey} sent platformMessageId=${platformMessageId}`);
  return "sent";
}
