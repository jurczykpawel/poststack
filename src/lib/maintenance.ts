import { pruneInsights } from "@/lib/insights/repository";
import { and, eq, lt, ne, inArray, isNull, not, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { abandonedAfterMs, markUnknown } from "@/lib/workers/delivery";
import { approvalIdFromDelivery } from "@/lib/approvals/delivery";
import { dispatchAlert } from "@/lib/notifications/alert";
import { emitPostEvent } from "@/lib/deliveries/post-events";
import { ruleCooldowns, revokedTokens, rateLimitCounters, outboundDeliveries, pendingApprovals, webhookEvents, workspaces, messages } from "@/db/schema";

/** A JS Date rendered as its UTC wall-clock, for comparing against a genuinely DB-clock
 *  `timestamp without time zone` column (CURRENT_TIMESTAMP / now()) independent of the process
 *  timezone — the same TZ-safety fix as the retention cutoff. Use it ONLY for columns
 *  actually written by the DB clock: `rate_limit_counters.window_start`
 *  here. Predominantly app-clock columns (written by JS `new Date()`, e.g. `outbound_deliveries.updated_at`
 *  via $onUpdate, `revoked_tokens.expires_at`) keep the plain Date — a UTC cutoff would invert the skew
 *  off-pin. NB `rule_cooldowns.expires_at` IS DB-clock (`now() + interval`), but its prune is a
 *  benign bounded cleanup whose authoritative gate is the DB-clock `expires_at < now()` in limits.ts. */
const utcCutoff = (d: Date) => sql`${d.toISOString()}::timestamp`;

/** Terminal delivery-ledger rows and resolved approvals are operator history: keep them long
 *  enough to investigate a send, then drop so these append-only tables stay bounded (the ledger
 *  is the busiest table by row count). Live state — `held` deliveries, `pending` approvals — is
 *  NEVER pruned here, only the terminal/resolved rows. */
const TERMINAL_LEDGER_TTL_MS = 90 * 86_400_000;

/** Delivery states that are done (no further work). `held`/`pending`/`sending` are live. */
export const TERMINAL_DELIVERY_STATUSES = ["sent", "failed", "expired", "unknown"] as const;

/** Orphan webhook_events rows (channel_id NULL — an event for an unknown page, or one whose channel
 *  was later deleted: the FK is ON DELETE SET NULL) belong to no workspace, so no owner can prune
 *  them via the per-workspace endpoint, which deliberately skips them. Yet they carry PSIDs + full
 *  raw payloads. Sweep them systemically here on a 60-day TTL — well past any platform redelivery
 *  window (the horizon the old processed_events kept), and a global delete is tenant-safe since
 *  they are ownerless. */
const ORPHAN_WEBHOOK_EVENT_TTL_MS = 60 * 86_400_000;

const entryWaits = (status: SQL) => sql`exists (select 1 from ${messages} where ${messages.id}::text = ${outboundDeliveries.payload}->>'heldMessageId' and ${status})`;

/** Mark sends whose sender is gone as unclear and report them. Run every few minutes. */
export async function sweepInterruptedSends(now: Date = new Date()): Promise<void> {
  // A send interrupted on its last try has no job left to notice it, so it is marked here, as is one whose
  // reply still waits. A killed worker leaves its job locked, so only a recent lock counts as running.
  const stale = (story: boolean) => {
    const ms = abandonedAfterMs(story ? "publish-story" : "outgoing-message");
    const recentLock = sql`j.locked_at > now() - make_interval(secs => ${ms / 1000})`;
    const canRun = story ? sql`j.attempts < j.max_attempts` : sql`(j.attempts < j.max_attempts and j.locked_at is null)`;
    const noJob = sql`not exists (select 1 from graphile_worker._private_jobs j where (${canRun} or ${recentLock})
      and (j.id::text = ${outboundDeliveries.payload}->>'claimJobId' or j.payload->>'idempotencyKey' = ${outboundDeliveries.delivery_key}))`;
    // A resumed send that was cut off still shows as held.
    return and((story ? eq : ne)(outboundDeliveries.task_name, "publish-story"), lt(outboundDeliveries.updated_at, new Date(now.getTime() - ms)),
      or(entryWaits(eq(messages.status, "pending")), entryWaits(eq(messages.status, "held")), noJob));
  };
  const interrupted = and(eq(outboundDeliveries.status, "sending"), or(stale(false), stale(true)))!;
  for (const row of await db.select().from(outboundDeliveries).where(interrupted)) {
    const detail = "interrupted after dispatch";
    const marked = await markUnknown(and(eq(outboundDeliveries.id, row.id), interrupted)!, detail, (row.payload as { heldMessageId?: string }).heldMessageId);
    if (marked && !approvalIdFromDelivery(row.delivery_key)) {
      await dispatchAlert({ type: "delivery_failed", channelId: row.channel_id, workspaceId: row.workspace_id, detail: `Delivery unknown: ${detail}` }).catch(() => {});
    }
    if (marked && row.delivery_key.startsWith("first-comment:")) {
      await emitPostEvent(row.workspace_id, "post.first_comment", row.delivery_key.slice("first-comment:".length), {
        providerHandle: (row.payload as { postId?: string }).postId, firstComment: { status: "failed", commentId: null, reason: `Delivery unknown, check the post: ${detail}` },
      }).catch(() => {});
    }
  }
}

/**
 * Delete time-expired ephemeral rows so the tables don't grow unbounded.
 * Run periodically (graphile-worker cron `prune-expired`). Covers the tables
 * that replaced Redis TTL keys: rule cooldowns, the revoked-token denylist, and
 * stale rate-limit windows. Lifetime counters (rule_send_counts) are not pruned.
 */
export async function pruneExpired(now: Date = new Date()): Promise<void> {
  for (const workspace of await db.select({id:workspaces.id}).from(workspaces)) await pruneInsights(workspace.id, now);
  await db.delete(ruleCooldowns).where(lt(ruleCooldowns.expires_at, now));
  await db.delete(revokedTokens).where(lt(revokedTokens.expires_at, now));
  // Rate-limit counters age by window_start (DB-clock now()), not expires_at; drop stale windows.
  await db.delete(rateLimitCounters).where(lt(rateLimitCounters.window_start, utcCutoff(new Date(now.getTime() - 3_600_000))));
  // The webhook_events log (which folds in the old event-dedup) is NOT auto-pruned here: its
  // retention is owner-driven via POST /api/v1/webhook-events/prune (manual, bounded), so an
  // operator keeps the inspection history as long as they choose — EXCEPT ownerless orphan rows
  // (channel_id NULL), which no per-workspace prune can reach. received_at is DB-clock (INSERT
  // DEFAULT now()), so compare against the UTC wall-clock to stay correct on a non-UTC host.
  await db.delete(webhookEvents).where(
    and(
      isNull(webhookEvents.channel_id),
      lt(webhookEvents.received_at, utcCutoff(new Date(now.getTime() - ORPHAN_WEBHOOK_EVENT_TTL_MS))),
    ),
  );

  // Terminal delivery-ledger rows older than the window — but never a `held` row, which is still
  // awaiting a drain.
  const ledgerCutoff = new Date(now.getTime() - TERMINAL_LEDGER_TTL_MS);
  // updated_at on a terminal row is app-clock: status transitions go through `.set({status})` →
  // $onUpdate(() => new Date()), and the one path that INSERTs a fresh terminal row (follow-gate)
  // writes updated_at explicitly too, so the DB-clock insert DEFAULT never reaches a terminal
  // row. Use the plain Date (— a UTC cutoff here over-retained off-pin).
  const replyWaits = entryWaits(eq(messages.status, "pending"));
  // A reply still pending after a day with no job left to run it and no undecided send never went out.
  const entryId = sql`${messages.id}::text`;
  await db.update(messages).set({ status: "failed", failure_reason: "The reply was not sent because sending stopped unexpectedly. Send it again." })
    .where(and(eq(messages.status, "pending"), lt(messages.created_at, utcCutoff(new Date(now.getTime() - 86_400_000))),
      sql`not exists (select 1 from graphile_worker._private_jobs where payload->>'heldMessageId' = ${entryId}
        and (attempts < max_attempts or locked_at > now() - interval '4 hours'))`,
      sql`not exists (select 1 from ${outboundDeliveries} where ${outboundDeliveries.payload}->>'heldMessageId' = ${entryId}
        and ${outboundDeliveries.status} in ('sending', 'unknown', 'held'))`));
  await db.delete(outboundDeliveries).where(
    and(
      inArray(outboundDeliveries.status, [...TERMINAL_DELIVERY_STATUSES]),
      lt(outboundDeliveries.updated_at, ledgerCutoff),
      not(replyWaits),
    ),
  );
  // Resolved approvals (approved/rejected) older than the window. A NULL resolved_at never matches
  // `lt`, so an un-resolved (`pending`) row is doubly safe — excluded by status AND by timestamp.
  await db.delete(pendingApprovals).where(
    and(ne(pendingApprovals.status, "pending"), lt(pendingApprovals.resolved_at, ledgerCutoff)),
  );
}
