import { sweepInsights } from "@/lib/insights/schedule";
import { pruneExpired, sweepInterruptedSends } from "@/lib/maintenance";
import { pruneOldMessages } from "@/lib/retention";
import { pruneYouTubeData } from "@/lib/youtube/retention";
import { scanExpiringTokens } from "@/lib/workers/token-refresh-scan";
import { refreshLicense } from "@/lib/license/gate";
import { sweepAccountSources } from "@/lib/channels/account-source";
import { sweepChannelHealth } from "@/lib/channels/health-sweep";
import { backfillChannelHandles } from "@/lib/channels/handle-sweep";
import { scanExpiringConnections } from "@/lib/channels/expiry-scan";
import { sweepYouTubeChannels } from "@/lib/youtube/poll";
import { sweepEmailChannels } from "@/lib/email/poll";
import { stuckSendingSweep } from "@/lib/deliveries/publish-worker";
import { runCompactHistory } from "@/lib/workers/compact-history-task";
import { sendTelemetry } from "@/lib/telemetry/send";
import { db } from "@/lib/db";
import { errorText } from "@/lib/redact";

/**
 * Cron-only maintenance tasks. These are NOT enqueued via addJob — graphile-worker drives them
 * from the {@link CRONTAB} schedule below. Kept here (not inline in the worker entrypoint) so the
 * schedule is unit-testable and the entrypoint stays a thin bootstrap.
 */
export const cronTaskList = {
  "insights-sweep": async () => { await sweepInsights(); },
  // Hourly cleanup of expired ephemeral rows (denylist, cooldowns, idempotency, old dedup keys).
  "prune-expired": async () => {
    await pruneExpired();
  },
  // Daily message retention prune (workspaces with a retention policy), then the fixed YouTube data lifetime.
  "prune-old-messages": async () => {
    await pruneOldMessages();
    await pruneYouTubeData();
  },
  // Hourly token-refresh scan. Self-contained so the refresh cycle does not depend on an external
  // caller hitting GET /api/cron/token-refresh — a self-hoster following `docker compose up` would
  // never wire that, and every OAuth channel would silently expire in ~60 days. The HTTP
  // endpoint stays available for a manual trigger.
  "token-refresh-scan": async () => {
    await scanExpiringTokens();
  },
  // Daily license re-verification. Catches expiry/revocation and refreshes the seller JWKS
  // snapshot so an offline instance keeps a usable fallback. No-op (writes "none") when unlicensed.
  "license-refresh": async () => {
    await refreshLicense();
  },
  // Daily managed-connection sync: re-enumerate each active source so newly-added Pages/IG appear
  // automatically and a reconnected master recovers. No-op when there are no managed sources.
  "source-sync-sweep": async () => {
    await sweepAccountSources();
  },
  // Hourly channel health check: trip needs_reauth on a confirmed-bad Meta token before it
  // dead-letters the next send (and surface it in the panel + an alert).
  "channel-health-sweep": async () => {
    await sweepChannelHealth();
    await backfillChannelHandles().catch((err) => console.error(`[channel-health-sweep] handle backfill: ${errorText(err)}`));
  },
  // Daily proactive expiry scan: warn 7 days before a managed connection's 90-day data-access wall.
  "managed-expiry-scan": async () => {
    await scanExpiringConnections();
  },
  // YouTube has no comment webhook, so poll each active YouTube channel on a schedule. Every poll costs
  // at least 1 quota unit, so quiet channels are polled less often when there are many; there is no manual trigger.
  "youtube-comment-poll": async () => {
    await sweepYouTubeChannels();
  },
  // Email (Gmail) has no inbound webhook, so poll each active email channel on a schedule and ingest
  // filtered mail into the incoming-message pipeline. Cheap (Gmail list from the cursor minus a 3-day lookback, known ids skipped before fetching).
  "email-poll": async () => {
    await sweepEmailChannels();
  },
  // AUD27 recovery: surface any publish delivery stuck in `sending` past the window as `unknown`
  // (with an event), so a worker crash between publish() and the `sent` commit is never a silent
  // black-hole. Runs every 5 minutes; the window is 15 min, also for cut-off replies and comments.
  "stuck-sending-sweep": async () => {
    try {
      await stuckSendingSweep();
    } finally {
      await sweepInterruptedSends();
    }
  },
  // Daily history compaction: roll up webhook_events + post_reactions + response_metrics older than
  // the retention window into per-day stat rows, then delete the raw rows. No-op when
  // HISTORY_RETENTION_DAYS=0.
  "compact-history": async () => {
    await runCompactHistory();
  },
  // Daily anonymous usage telemetry send. No-op when telemetry is disabled; best-effort (never throws)
  // so a telemetry outage can't fail the cron tick.
  "telemetry-send": async () => {
    await sendTelemetry(db);
  },
};

/** graphile-worker crontab. Every line's trailing token must be a key in {@link cronTaskList}. */
export const CRONTAB = [
  "*/15 * * * * insights-sweep",
  "0 * * * * prune-expired",
  "30 3 * * * prune-old-messages",
  "15 * * * * token-refresh-scan",
  "40 3 * * * telemetry-send",
  "45 3 * * * license-refresh",
  "0 4 * * * source-sync-sweep",
  "20 * * * * channel-health-sweep",
  "30 4 * * * managed-expiry-scan",
  "*/15 * * * * youtube-comment-poll",
  "*/2 * * * * email-poll",
  "*/5 * * * * stuck-sending-sweep",
  "50 3 * * * compact-history",
].join("\n");
