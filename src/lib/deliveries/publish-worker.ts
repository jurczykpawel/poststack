import { httpUrl, postUrlFor } from "@/lib/posts/post-url";
import type { JobHelpers } from "graphile-worker";
import { and, count, eq, gte, lte, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { deliveries, channels, media as mediaTable, posts, type Platform } from "@/db/schema";
import { decryptString, encryptString, decryptTokens } from "@/lib/crypto";
import { toTokenSet } from "@/lib/providers/token-codec";
import { getProviderForPlatform, subKindForPlatform } from "@/lib/providers";
import { can, viaZernio } from "@/lib/channels/capabilities";
import { provisionAutoReply } from "@/lib/autoreply/provision";
import { hasFeature } from "@/lib/license/gate";
import { ConfirmationRequiredError, TokenInvalidError, PermanentError, TransientError, RateLimitedError, UnconfirmedPublishError } from "@/lib/providers/errors";
import { RETRY_PROMISE } from "@/lib/providers/http";
import { drainIfActive } from "@/lib/channels/drain";
import { markChannelNeedsReauth } from "@/lib/channels/health";
import { tryConsume } from "@/lib/channels/rate-limit";
import { addJob, addJobTx } from "@/lib/queue/client";
import { firstCommentEligibility } from "./first-comment";
import { trackCollaborators } from "./collaborators";
import { wantsAutoStory } from "@/lib/content/publish";
import { processTokenRefresh } from "@/lib/channels/token-refresh";
import { emitPostEvent } from "./post-events";
import type { PublishHandle, PublishRequest } from "@/lib/providers/types";
import { MediaIngestingError, resolveMediaDetails } from "./resolve-media";
import { documentProblem } from "@/lib/media/kinds";
import { redactSecrets, loggable, errorText, publicErrorText } from "@/lib/redact";
import { disclosureForPlatform } from "@/lib/ai-disclosure/mapping";
import { dispatchAlert } from "@/lib/notifications/alert";
import { getTikTokCreatorInfo } from "@/lib/channels/tiktok-creator-info";
import { youtubeFormat } from "@/lib/providers/youtube-format";
import { getConfig } from "@/lib/settings/config";
import { fetchInstagramStoryClips, publishClips, STORY_CLIP_SEC } from "@/lib/stories/segments";
import type { AiDisclosureLevel } from "@/db/schema";

type DeliveryRow = typeof deliveries.$inferSelect;
type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The row while it still belongs to the attempt this run read or claimed. */
function ownAttempt(post: DeliveryRow) {
  return and(eq(deliveries.id, post.id), eq(deliveries.workspace_id, post.workspace_id), eq(deliveries.attempts, post.attempts));
}

async function setStatus(
  post: DeliveryRow,
  status: DeliveryRow["status"],
  extra: Partial<DeliveryRow> = {},
  expected: DeliveryRow["status"] = "sending",
  guard?: SQL,
  tx: Executor = db,
): Promise<boolean> {
  // PSA13: never persist a token/secret echoed back in a provider error string.
  if (typeof extra.last_error === "string") extra = { ...extra, last_error: redactSecrets(extra.last_error) };
  const changed = await tx.update(deliveries).set({ status, updated_at: new Date(), ...extra })
    .where(and(ownAttempt(post), eq(deliveries.status, expected), guard))
    .returning({ id: deliveries.id });
  return changed.length > 0;
}

/** Locks the posts of a delivery by id. Every writer takes them in this order, before the delivery. */
function lockLinkedPosts(tx: Executor, post: DeliveryRow) {
  return tx.select({ id: posts.id }).from(posts)
    .where(and(eq(posts.delivery_id, post.id), eq(posts.workspace_id, post.workspace_id))).orderBy(posts.id).for("update");
}

/** `setStatus` together with the editorial posts linked to the delivery, so a newer run is never half overwritten. */
async function settle(post: DeliveryRow, status: DeliveryRow["status"], postStatus: string, ...rest: [extra?: Partial<DeliveryRow>, expected?: DeliveryRow["status"], guard?: SQL]): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockLinkedPosts(tx, post);
    const [extra, expected, guard] = rest;
    if (!await setStatus(post, status, extra, expected, guard, tx)) return false;
    await tx.update(posts).set({ status: postStatus, updated_at: new Date() })
      .where(and(eq(posts.delivery_id, post.id), eq(posts.workspace_id, post.workspace_id)));
    return true;
  });
}

/**
 * AIDISC1/2: build the audit trail of what disclosure actually went out for a just-published delivery.
 *
 * Everything about the declaration is read off the REQUEST PAYLOAD — the exact object that was sent —
 * rather than recomputed from the post afterwards. That is what makes this evidence: a recomputation
 * only ever proves what our own rules say, and would keep asserting a field was set even if the
 * plumbing that sets it had broken. `value` (what the rule requires) is kept alongside `sentFlag` (what
 * the request carried) precisely so `consistent: false` can catch that drift.
 *
 * Written onto the `posts` row, not the delivery: terminal `outbound_deliveries` rows are hard-deleted
 * after 90 days (`lib/maintenance.ts:19,66-73`), so the ledger cannot serve as evidence, while a `posts`
 * row only disappears on an explicit user delete. Best-effort (returns undefined on failure) — a broken
 * audit write must never cost an already-succeeded publish — but a real failure IS logged.
 */
async function buildAiDisclosureSent(
  deliveryId: string,
  workspaceId: string,
  request: PublishRequest,
): Promise<Record<string, unknown> | undefined> {
  try {
    const editorial = await db.query.posts.findFirst({
      where: and(eq(posts.delivery_id, deliveryId), eq(posts.workspace_id, workspaceId)),
      columns: { platform: true },
    });
    if (!editorial) return undefined; // no linked editorial post — nothing to record
    // Absent = nothing was declared (publishPost omits the object entirely at level `none`).
    const sent = (request.options?.aiDisclosure ?? null) as {
      level?: AiDisclosureLevel;
      levelSource?: string;
      note?: string | null;
      noteSource?: string;
    } | null;
    const level: AiDisclosureLevel = sent?.level ?? "none";
    const d = disclosureForPlatform(editorial.platform, level);
    const sentFlag = typeof request.options?.aiDisclosed === "boolean" ? request.options.aiDisclosed : null;
    return {
      level,
      // Which layer of the post → channel → brand cascade supplied it. The audit trail's answer to
      // "why did this post disclose at all?" — often "because the brand says so", not the post.
      levelSource: sent?.levelSource ?? "default",
      platform: d.platform,
      field: d.field,
      value: d.value,
      sentFlag,
      consistent: sentFlag === d.value,
      supported: d.supported,
      reason: d.reason,
      note: sent?.note ?? null,
      noteSource: sent?.noteSource ?? "default",
      at: new Date().toISOString(),
    };
  } catch (err) {
    console.error("[publish-worker] failed to build ai_disclosure_sent audit trail for", deliveryId, loggable(err));
    return undefined;
  }
}

/** Terminal failure: mark failed + reflect editorial + emit the event + alert the operator.
 *  With `guard`, only a delivery that still matches it is failed. */
async function failDelivery(post: DeliveryRow, message: string, expected: DeliveryRow["status"], guard?: SQL): Promise<boolean> {
  const { id: deliveryId, workspace_id: workspaceId } = post;
  message = redactSecrets(message); // PSA13
  if (!await settle(post, "failed", "failed", { last_error: message }, expected, guard)) return false;
  await emitPostEvent(workspaceId, "post.failed", deliveryId, { error: message }).catch(() => {});
  await alertFailed(deliveryId, workspaceId, message).catch(() => {});
  return true;
}

/** The channel is read through the delivery, removed ones included. */
async function alertFailed(deliveryId: string, workspaceId: string, detail: string): Promise<void> {
  const [channel] = await db
    .select({ channelId: channels.id, platform: channels.platform, displayName: channels.display_name })
    .from(deliveries)
    .innerJoin(channels, and(eq(channels.id, deliveries.channel_id), eq(channels.workspace_id, deliveries.workspace_id)))
    .where(and(eq(deliveries.id, deliveryId), eq(deliveries.workspace_id, workspaceId)));
  if (channel) await dispatchAlert({ type: "delivery_failed", workspaceId, ...channel, detail });
}

/** Land a delivery in `unknown` (indeterminate), but OBSERVABLE (PSA3): event + editorial needs_attention. */
async function markUnknown(post: DeliveryRow, reason: string, expected: "sending" | "processing" = "sending", guard?: SQL, extra: Partial<DeliveryRow> = {}): Promise<boolean> {
  const { id: deliveryId, workspace_id: workspaceId } = post;
  reason = redactSecrets(reason); // PSA13
  if (!await settle(post, "unknown", "needs_attention", extra, expected, guard)) return false;
  await emitPostEvent(workspaceId, "post.unknown", deliveryId, { reason }).catch(() => {});
  return true;
}

/** How long a repeated publish key is safe to send: the platform forgets it after 24 hours. */
const PUBLISH_KEY_MS = 23 * 3_600_000;

/** Deliveries left in `sending` longer than this are surfaced by the recovery sweep (PSA3). */
const STUCK_SENDING_MINUTES = 15;

/** Recovery sweep (PSA3): surface any delivery stuck in `sending` past the window as `unknown`
 *  (instance-wide cron). Returns the count. */
export async function stuckSendingSweep(): Promise<number> {
  const cutoff = new Date(Date.now() - STUCK_SENDING_MINUTES * 60_000);
  const overdue = lt(deliveries.attempt_started_at, cutoff); // checked again on write: a published Story part restarts the window
  const stuck = await db.query.deliveries.findMany({ where: and(eq(deliveries.status, "sending"), overdue) });
  for (const d of stuck) {
    if (typeof (d.payload as Record<string, unknown>)._youtubeUploadSession === "string") {
      if (!await setStatus(d, "processing")) continue;
      await addJobTx(db, "publish", { postId: d.id }, { jobKey: `publish:${d.id}` });
    } else await markUnknown(d, "stuck in sending past the recovery window", "sending", overdue);
  }
  const processing = await db.query.deliveries.findMany({
    where: and(eq(deliveries.status, "processing"), lt(deliveries.updated_at, new Date(Date.now() - 5 * 60_000))),
  });
  for (const d of processing) {
    await addJobTx(db, "publish", { postId: d.id }, { jobKey: `publish:${d.id}` });
  }
  return stuck.length;
}

const RATE_LIMIT_DEFER_BASE_MS = 5_000;

// A post that cannot be sent is given up only after both: the attempts and the time past its schedule.
const GIVE_UP_ATTEMPTS = 10;
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;

/** Re-enqueue with jittered backoff instead of rethrowing (avoids a synchronized retry storm). PSA14. */
async function deferPublish(postId: string, attempts: number, retryAfterSec?: number, notBefore?: Date): Promise<void> {
  const base = RATE_LIMIT_DEFER_BASE_MS;
  const backoffMs =
    retryAfterSec != null
      ? retryAfterSec * 1000 + Math.floor(Math.random() * base)
      : base * 2 ** Math.min(attempts, 6) + Math.floor(Math.random() * base);
  await addJobTx(db, "publish", { postId }, { runAt: new Date(Math.max(Date.now() + backoffMs, notBefore?.getTime() ?? 0)), jobKey: `publish:${postId}` });
}

/** Coarse daily ceiling (PSA14), scoped to the channel. Latent until a provider sets perDay. */
async function withinDailyCap(channelId: string, perDay: number): Promise<boolean> {
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const [row] = await db
    .select({ n: count() })
    .from(deliveries)
    .where(
      and(
        eq(deliveries.channel_id, channelId),
        inArray(deliveries.status, ["sent", "sending", "processing"]),
        gte(deliveries.attempt_started_at, startOfDay),
      ),
    );
  return (row?.n ?? 0) < perDay;
}

/**
 * FIRSTCOMMENT1: enqueue the auto first-comment for a just-published post. Resolves the text
 * (per-post `firstComment` override > channel `default_first_comment`), guards that the platform can
 * post a top-level comment, and keys the delivery to the publish (delivery) id so a retry or
 * re-publish reuses the same ledger row instead of double-posting. Best-effort — the caller swallows
 * failures so a first-comment hiccup never affects the published post.
 */
async function enqueueFirstComment(
  channel: { id: string; platform: Platform; default_first_comment: string | null; metadata: unknown },
  request: PublishRequest,
  providerPostId: string,
  deliveryId: string,
): Promise<void> {
  if (!providerPostId) return;
  const { text, reason } = await firstCommentEligibility(channel, request);
  if (reason) return;
  await addJob(
    "outgoing-first-comment",
    { channelId: channel.id, postId: providerPostId, text, idempotencyKey: `first-comment:${deliveryId}` },
    { jobKey: `first-comment:${deliveryId}` },
  );
}

async function completePublish(post: DeliveryRow, channel: typeof channels.$inferSelect, providerHandle: string, publicPostId?: string, providerUrl?: string) {
  const publishedUrl = httpUrl(providerUrl) ?? (publicPostId ? postUrlFor(channel.platform, publicPostId, channel.username) : null);
  // Threads can confirm a publication without its post id; the handle is then only the container's.
  const unknownId = channel.platform === "threads" && post.status === "processing" && !publicPostId ? { _postIdUnknown: true } : {};
  const request = { ...(post.payload as PublishRequest), ...unknownId };
  const aiDisclosureSent = await buildAiDisclosureSent(post.id, post.workspace_id, request);
  const sentAt = new Date();
  const autoStory = wantsAutoStory(request, channel.default_auto_story)
    && request.media.length > 0 // a text post has nothing to put in a Story
    && getProviderForPlatform(channel.platform).publishStory
    && await hasFeature("auto_story").catch(() => false);
  const storyKey = `auto-story:${post.id}`;
  const changed = await db.transaction(async (tx) => {
    await lockLinkedPosts(tx, post);
    const rows = await tx.update(deliveries).set({ status: "sent", sent_at: sentAt, provider_handle: providerHandle, payload: sql`(${deliveries.payload} - '_youtubeUploadSession') || ${JSON.stringify({ ...unknownId, ...(publishedUrl ? { _publishedUrl: publishedUrl } : {}) })}::jsonb`, last_error: null, updated_at: new Date() })
      .where(and(ownAttempt(post), inArray(deliveries.status, ["sending", "processing"]))).returning({ id: deliveries.id });
    if (!rows.length) return false;
    await tx.update(posts).set({ status: "published", published_at: sentAt, platform_post_id: providerHandle, ...(publishedUrl ? { published_url: publishedUrl } : {}), updated_at: new Date(), ...(aiDisclosureSent ? { ai_disclosure_sent: aiDisclosureSent } : {}) })
      .where(and(eq(posts.workspace_id, post.workspace_id), eq(posts.delivery_id, post.id)));
    // Keep the Story job visible as soon as the source delivery stops protecting its media.
    if (autoStory) await tx.transaction(storyTx => addJobTx(storyTx, "publish-story",
      { channelId: channel.id, deliveryId: post.id, idempotencyKey: storyKey }, { jobKey: storyKey })).catch(() => {});
    return true;
  });
  if (!changed) return;
  await emitPostEvent(post.workspace_id, "post.published", post.id, { providerHandle, platform: channel.platform }).catch(() => {});
  await provisionAutoReply(post.id, post.workspace_id).catch(() => {});
  await enqueueFirstComment(channel, request, providerHandle, post.id).catch(() => {});
  // `request` no longer lists collaborators that were dropped at send time.
  if (channel.platform === "instagram") await trackCollaborators(post.workspace_id, post.id, (request.options?.collaborators as string[] | undefined) ?? []).catch(() => {});
}

/** The platform has the post and is still working on it: keep its id and poll. */
async function startPolling(post: DeliveryRow, channel: typeof channels.$inferSelect, handle: PublishHandle, expected: DeliveryRow["status"]): Promise<void> {
  const { id: postId, workspace_id: ws } = post;
  const changed = await db.transaction(async (tx) => {
    const rows = await tx.update(deliveries).set({ status: "processing", provider_handle: handle.providerHandle, last_error: null, updated_at: new Date() })
      .where(and(ownAttempt(post), eq(deliveries.status, expected))).returning({ id: deliveries.id });
    if (!rows.length) return false;
    await addJobTx(tx, "publish", { postId }, { runAt: new Date(Date.now() + 30_000), jobKey: `publish:${postId}` });
    return true;
  });
  // A Zernio post can collect comments before its TikTok link is back: bind the auto-reply now.
  if (changed && channel.platform === "tiktok") await provisionAutoReply(post.id, ws).catch(() => {});
}

export async function processPublish(payload: { postId: string }, helpers: JobHelpers): Promise<void> {
  const { postId } = payload;
  const post = await db.query.deliveries.findFirst({ where: eq(deliveries.id, postId) });
  if (!post) return; // gone
  if (post.tiktok_confirmation === "required") return;
  if (["sent", "failed", "canceled", "unknown"].includes(post.status)) return; // terminal; only Retry moves an unconfirmed one
  const dueAt = new Date();
  if (post.status === "scheduled" && post.scheduled_at.getTime() > dueAt.getTime()) {
    await addJobTx(db, "publish", { postId }, { runAt: post.scheduled_at, jobKey: `publish:${postId}` });
    return;
  }

  try {
    await publishDue(post, dueAt, helpers);
  } catch (err) {
    // No attempt is left to send it, so it must not stay scheduled.
    if (helpers.job?.attempts >= helpers.job?.max_attempts) {
      // A Date holds milliseconds, the column microseconds.
      const stillDue = sql`date_trunc('milliseconds', ${deliveries.scheduled_at}) = ${post.scheduled_at.toISOString()}::timestamptz`;
      await failDelivery(post, publicErrorText(err).replace(RETRY_PROMISE, ""), "scheduled", stillDue)
        .catch((failure) => helpers.logger.error(redactSecrets(`could not fail post ${postId}: ${errorText(failure)}`)));
    }
    throw err;
  }
}

async function publishDue(post: DeliveryRow, dueAt: Date, helpers: JobHelpers): Promise<void> {
  const { id: postId, workspace_id: ws } = post;
  const channel = await db.query.channels.findFirst({
    where: and(eq(channels.id, post.channel_id), eq(channels.workspace_id, ws), isNull(channels.deleted_at)),
  });
  if (post.status === "held" && channel?.status === "active") {
    await drainIfActive(channel.id, ws);
    return;
  }
  const encryptedSession = (post.payload as Record<string, unknown>)._youtubeUploadSession;
  // A fresh claim with no recorded end is a send still running: look again once the claim expires.
  const claimExpires = (post.attempt_started_at?.getTime() ?? 0) + STUCK_SENDING_MINUTES * 60_000;
  if (post.status === "sending" && post.last_error === null && typeof encryptedSession !== "string" && claimExpires > Date.now()) {
    await addJobTx(db, "publish", { postId }, { runAt: new Date(claimExpires), jobKey: `publish:${postId}` });
    return;
  }
  async function channelUnavailable(blocked?: { id: string; platform: string; status: string }) {
    if ((post.status === "sending" || post.status === "processing") && typeof encryptedSession !== "string") {
      await markUnknown(post, "The channel is unavailable. Check the platform to see whether this post was published.", post.status);
    } else if (blocked) await holdForChannel(post, blocked);
    else await failDelivery(post, "channel or provider unavailable", post.status);
  }
  if (!channel || !can(channel, "publish")) return channelUnavailable();

  const readSession = (value: unknown) => channel.platform === "youtube" && typeof value === "string" ? decryptString(value, [`ws:${ws}`, "deliveries.payload._youtubeUploadSession", post.id]) : undefined;
  let uploadSession = readSession(encryptedSession);

  // A persisted publish handle is polled only; never initialize another upload.
  if (post.status === "processing" && !uploadSession) {
    const provider = getProviderForPlatform(channel.platform);
    let pollDelayMs = 30_000;
    let savedHandle = post.provider_handle;
    // Another run may have moved the publication on since this one read it; then its answer decides nothing.
    const unmoved = () => eq(deliveries.provider_handle, savedHandle!);
    try {
      if (channel.token_expires_at && channel.token_expires_at.getTime() < Date.now() + 300_000) {
        await processTokenRefresh({ channelId: channel.id }, helpers);
        const fresh = await db.query.channels.findFirst({ where: and(eq(channels.id, channel.id), eq(channels.workspace_id, ws)) });
        if (fresh) channel.token_encrypted = fresh.token_encrypted;
      }
      if (!post.provider_handle || !provider.publishStatus) throw new Error("Publish status unavailable");
      const saveHandle = async (handle: string) => {
        const changed = await db.update(deliveries).set({ provider_handle: handle, updated_at: new Date() })
          .where(and(ownAttempt(post), eq(deliveries.status, "processing"), unmoved())).returning({ id: deliveries.id });
        if (!changed.length) throw new Error("Publish checkpoint changed; waiting for the next poll");
        savedHandle = handle;
      };
      const outcome = await provider.publishStatus(toTokenSet(decryptTokens(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id])), { providerHandle: post.provider_handle, sentAt: post.attempt_started_at?.getTime() }, saveHandle);
      if (outcome.state === "published") { await completePublish(post, channel, outcome.providerHandle ?? post.provider_handle, outcome.postId, outcome.url); return; }
      if (outcome.state === "failed" && await failDelivery(post, outcome.error || "Provider processing failed", "processing", unmoved())) return;
      await db.update(deliveries).set({ last_error: null, updated_at: new Date() })
        .where(and(ownAttempt(post), eq(deliveries.status, "processing")));
    } catch (err) {
      // Through Zernio the reason is also shown on the post.
      if (err instanceof UnconfirmedPublishError && await markUnknown(post, err.message, "processing", unmoved(), viaZernio(channel.metadata) ? { last_error: err.message } : {})) return;
      helpers.logger.error(redactSecrets(`publish status check failed for post ${postId}: ${errorText(err)}`));
      await db.update(deliveries).set({ last_error: redactSecrets(publicErrorText(err)), updated_at: new Date() })
        .where(and(ownAttempt(post), eq(deliveries.status, "processing")));
      if (err instanceof TokenInvalidError) await markChannelNeedsReauth(channel.id, err.message, undefined, channel.token_encrypted).catch(() => {});
      if (err instanceof RateLimitedError) pollDelayMs = err.retryAfterSeconds * 1000;
    }
    await addJobTx(db, "publish", { postId }, { runAt: new Date(Date.now() + pollDelayMs), jobKey: `publish:${postId}` });
    return;
  }

  // Channel down (needs_reauth / paused / disabled) -> park as held (AUD28).
  if (channel.status !== "active") return channelUnavailable(channel);

  // Waiting for media happens before claiming a send or consuming a publish attempt.
  if (post.status === "scheduled") {
    try { await resolveMediaDetails((post.payload as PublishRequest).media, ws); }
    catch (err) {
      if (err instanceof MediaIngestingError) {
        await deferPublish(postId, post.attempts, undefined, post.scheduled_at);
        return;
      }
      if (!(err instanceof PermanentError)) throw err;
      // Terminal validation is recorded only after the delivery claim below.
    }
  }

  const provider = getProviderForPlatform(channel.platform);
  // Route FB-vs-IG for the meta provider: an explicit stored subKind (managed connection) wins,
  // else derive it from the RS platform (facebook→facebook_page, instagram→instagram).
  const channelMetadata: Record<string, unknown> = {
    subKind: subKindForPlatform(channel.platform),
    ...(channel.metadata as Record<string, unknown>),
    video_carousel: channel.video_carousel,
    ...(channel.publish_target ? { publishTarget: channel.publish_target } : {}),
  };

  // Pre-publish freshness guard (§5C): refresh a soon-to-expire refreshable token inline.
  const FRESH_BUFFER_MS = 5 * 60 * 1000;
  if (
    provider.requiresTokenRefresh() &&
    channel.token_expires_at &&
    channel.token_expires_at.getTime() < Date.now() + FRESH_BUFFER_MS
  ) {
    try {
      await processTokenRefresh({ channelId: channel.id }, helpers);
    } catch (err) {
      const last = helpers.job?.attempts >= helpers.job?.max_attempts;
      const reason = last ? publicErrorText(err).replace(RETRY_PROMISE, "") : publicErrorText(err);
      await db.update(deliveries).set({ last_error: redactSecrets(reason), updated_at: new Date() })
        .where(and(ownAttempt(post), eq(deliveries.status, post.status)));
      throw err;
    }
    const fresh = await db.query.channels.findFirst({
      where: and(eq(channels.id, channel.id), eq(channels.workspace_id, ws), isNull(channels.deleted_at)),
    });
    if (!fresh || fresh.status !== "active") {
      return channelUnavailable(fresh ?? { ...channel, status: "removed" });
    }
    channel.token_encrypted = fresh.token_encrypted; // use the refreshed token below
  }

  // Read from the payload of the moment: a Retry can change it between the first read and the claim.
  const publishKey = () => [postId, (post.payload as { _publishRetry?: number })._publishRetry].filter((part) => part !== undefined).join(":");
  /** Throws once the platform may have forgotten the key: another run may have sent under it meanwhile. */
  const assertKeyRemembered = () => {
    const firstSentAt = Date.parse(String((post.payload as { _firstSentAt?: string })._firstSentAt));
    if (!(Date.now() - firstSentAt < PUBLISH_KEY_MS)) {
      throw new PermanentError("This post could not be found where it was sent. Check TikTok: if it is not there, delete this post and create it again.");
    }
  };
  // An earlier send may have landed: it is searched for first, where the connection can.
  const lookup = !uploadSession && post.status === "sending"
    ? provider.publishLookup?.(toTokenSet(decryptTokens(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id])))
    : undefined;
  // Until that is settled the delivery stays `sending`, so it cannot be cancelled, edited or sent under a new key.
  const stayUnconfirmed = async (err: unknown) => {
    const settled = err instanceof PermanentError || helpers.job?.attempts >= helpers.job?.max_attempts;
    const reason = settled ? publicErrorText(err).replace(RETRY_PROMISE, "") : publicErrorText(err);
    if (!await setStatus(post, "sending", { last_error: reason })) return;
    if (err instanceof TokenInvalidError) await markChannelNeedsReauth(channel.id, err.message, undefined, channel.token_encrypted).catch(() => {});
    if (!settled) throw err;
    await markUnknown(post, reason);
  };
  if (lookup) {
    let found: PublishHandle | null;
    try {
      found = await lookup(publishKey(), post.provider_handle);
      if (!found) assertKeyRemembered();
    } catch (err) { return stayUnconfirmed(err); }
    if (found) return startPolling(post, channel, found, "sending");
  } else if (post.status === "sending" && !uploadSession) {
    // Crash recovery (AUD27): a retry that finds 'sending' may have sent without recording.
    if (provider.reconcile) {
      const outcome = await provider.reconcile(toTokenSet(decryptTokens(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id])), {
        providerHandle: post.provider_handle ?? "",
      });
      if (outcome === "sent") {
        await setStatus(post, "sent");
        return;
      }
      if (outcome === "not_sent") {
        if (!await setStatus(post, "scheduled")) return; // safe to re-send below
      } else {
        await markUnknown(post, "reconcile returned unknown"); // PSA3
        return;
      }
    } else {
      await markUnknown(post, "left sending; provider has no reconcile"); // PSA3
      return;
    }
  }

  const rl: { perMinute?: number; perDay?: number } = provider.rateLimit?.() ?? { perMinute: 30 };

  // Daily ceiling (PSA14): checked BEFORE the claim. Latent until a provider sets perDay.
  if (!lookup && rl.perDay && !(await withinDailyCap(channel.id, rl.perDay))) {
    await deferPublish(postId, post.attempts);
    return;
  }

  // Atomically claim: scheduled -> sending (committed BEFORE the external call). A delivery that was
  // searched for and not found, or is resuming an upload, is claimed from where it is.
  const resuming = lookup || (uploadSession && ["sending", "processing"].includes(post.status));
  // A scheduled delivery has nothing out under its key, so the key's age starts here.
  const firstSent = provider.publishLookup && !lookup
    ? { payload: sql`${deliveries.payload} || ${JSON.stringify({ _firstSentAt: new Date().toISOString() })}::jsonb` } : {};
  const claimed = await db.transaction(async (tx) => {
    await lockLinkedPosts(tx, post);
    const rows = await tx
      .update(deliveries)
      .set({ status: "sending", attempt_started_at: new Date(), attempts: sql`${deliveries.attempts} + 1`, last_error: null, updated_at: new Date(), ...firstSent })
      .where(and(eq(deliveries.id, postId), eq(deliveries.workspace_id, ws), eq(deliveries.status, resuming ? post.status : "scheduled"), lte(deliveries.scheduled_at, dueAt),
        lookup ? eq(deliveries.attempts, post.attempts) : undefined)) // the search answered for this attempt only
      .returning({ id: deliveries.id, payload: deliveries.payload, tiktok_confirmation: deliveries.tiktok_confirmation, attempts: deliveries.attempts });
    // Mirror in-flight onto the editorial post.
    if (rows.length) await tx.update(posts).set({ status: "publishing", updated_at: new Date() }).where(and(eq(posts.delivery_id, postId), eq(posts.workspace_id, ws)));
    return rows;
  });
  if (claimed.length === 0) return; // lost the race / not schedulable (PSA14: consumed no token)
  Object.assign(post, claimed[0]); // from here on post.attempts is this run's own attempt
  // Another run may have saved an upload session since the first read.
  uploadSession = readSession((post.payload as Record<string, unknown>)._youtubeUploadSession);

  let attemptStatus: DeliveryRow["status"] = "sending";
  // Proactive per-minute rate limit — consumed only now THIS worker owns the send (PSA14).
  const cap = rl.perMinute ?? 30;
  if (!lookup && !(await tryConsume(channel.id, { capacity: cap, refillPerMinute: cap }))) {
    if (!await setStatus(post, "scheduled")) return;
    await deferPublish(postId, post.attempts - 1);
    return;
  }

  // Pre-mutation step: resolving media happens BEFORE any external publish call (PSA2-safe).
  const request = post.payload as PublishRequest;
  // Collaborators are PRO: without a licence at send time the post goes out without them.
  if (request.options?.collaborators && !await hasFeature("instagram_collaborators").catch(() => false)) delete request.options.collaborators;
  let mediaUrls: string[];
  let mediaDurationsSec: (number | null)[];
  let mediaKinds: string[];
  try {
    const media = await resolveMediaDetails(request.media, ws);
    // A file still downloading when the post was scheduled had no kind to check then.
    const problem = documentProblem(channel.platform, request.format, media.map(m => m.kind));
    if (problem) throw new PermanentError(problem);
    if (channel.platform === "youtube") {
      request.format = youtubeFormat(request, media);
      if (!await setStatus(post, "sending", { format: request.format, payload: request })) return;
    }
    mediaUrls = media.map(m => m.url);
    mediaKinds = media.map(m => m.kind);
    mediaDurationsSec = media.map(m => m.durationSec);
  } catch (err) {
    if (lookup) return stayUnconfirmed(err);
    if (err instanceof MediaIngestingError) {
      // A pending edit may have changed media between the preflight and the claim.
      if (!await setStatus(post, "scheduled", { attempts: post.attempts - 1, attempt_started_at: post.attempt_started_at })) return;
      post.attempts--;
      await deferPublish(postId, post.attempts, undefined, post.scheduled_at);
      return;
    }
    if (err instanceof PermanentError) {
      await failDelivery(post, err.message, attemptStatus);
      return;
    }
    if (!await setStatus(post, "scheduled", { last_error: publicErrorText(err) })) return;
    throw err;
  }

  try {
    if (channel.platform === "tiktok" && post.tiktok_confirmation === "scheduled") {
      let confirmAtSend: boolean;
      try { confirmAtSend = (await getConfig("TIKTOK_CONFIRM_AT_SEND", { fresh: true })) === "true"; }
      catch { throw new TransientError("TikTok confirmation settings unavailable. Try again later.", "pre_commit"); }
      if (confirmAtSend) {
        await getTikTokCreatorInfo(ws, channel.id, { refresh: true });
        throw new ConfirmationRequiredError("TikTok requires confirmation at send time. Review current settings and publish now.");
      }
    }
    const tokens = toTokenSet(decryptTokens(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id]));
    // An Instagram Story video over the length limit goes out as consecutive clips, in order; each
    // published clip is saved on the delivery so a retry continues with the next one.
    if (request.format === "story" && channel.platform === "instagram" && mediaKinds[0] === "video" && !((mediaDurationsSec[0] ?? Infinity) <= STORY_CLIP_SEC) && provider.publishStory) {
      const clips = await fetchInstagramStoryClips(mediaUrls[0]!, `stories/${postId}`).catch((err: unknown) => {
        helpers.logger.error(redactSecrets(`story clips failed for post ${postId}: ${errorText(err)}`));
        throw new PermanentError(`Story video could not be split into clips: ${publicErrorText(err)}`);
      });
      if (clips.length > 1) {
        const publishStory = provider.publishStory.bind(provider);
        // The library file behind the first reference; an imported address and its library copy are one file.
        const file = (media: SQL) => sql`(select coalesce(${mediaTable.canonical_id}, ${mediaTable.id})::text from ${mediaTable} where ${mediaTable.workspace_id} = ${ws} and ${mediaTable.id}::text = ${media}->0->>'mediaId')`;
        const sentMedia = sql`${JSON.stringify(request.media)}::jsonb`;
        const handles = await publishClips(clips, (request as { _storyClipHandles?: string[] })._storyClipHandles ?? [],
          async mediaUrl => {
            const [own] = await db.select({ id: deliveries.id }).from(deliveries).where(and(ownAttempt(post), eq(deliveries.status, "sending")));
            if (!own) throw new Error("This attempt is over"); // the guarded writes below then leave the row alone
            return (await publishStory({ tokens, accountId: channel.platform_id, mediaUrl, mediaKind: "video", channelMetadata })).providerHandle;
          },
          async _storyClipHandles => {
            post.payload = { ...request, _storyClipHandles };
            // Kept whatever the status is by now: the part is out, so a retry must skip it.
            await db.update(deliveries).set({
              payload: sql`${deliveries.payload} || ${JSON.stringify({ _storyClipHandles })}::jsonb`,
              attempt_started_at: sql`case when ${deliveries.status} = 'sending' then ${sql.param(new Date(), deliveries.attempt_started_at)} else ${deliveries.attempt_started_at} end`,
              updated_at: new Date(),
              // After a retry the files can be replaced; a part of the old video is not a part of the new one.
            }).where(and(ownAttempt(post), sql`(${deliveries.payload}->'media' = ${sentMedia} or ${file(sql`${deliveries.payload}->'media'`)} = ${file(sentMedia)})`));
          });
        await completePublish(post, channel, handles[0]!);
        return;
      }
    }
    const handle = await provider.publish({
      tokens,
      accountId: channel.platform_id,
      request,
      mediaUrls,
      mediaDurationsSec,
      mediaKinds,
      channelMetadata,
      publishKey: publishKey(),
      beforeSend: assertKeyRemembered,
      uploadSession,
      saveUploadSession: channel.platform === "youtube" ? async (url) => {
        const saved = { ...(post.payload as Record<string, unknown>), _youtubeUploadSession: encryptString(url) };
        if (!await setStatus(post, "processing", { payload: saved }, attemptStatus).catch(() => { throw new TransientError("YouTube upload session could not be saved", "pre_commit"); })) throw new TransientError("Upload state changed", "pre_commit");
        attemptStatus = "processing";
        post.payload = saved;
      } : undefined,
    });
    if (handle.processing) return await startPolling(post, channel, handle, attemptStatus);
    await completePublish(post, channel, handle.providerHandle, request.format === "carousel" && request.options?.published !== false ? handle.providerHandle : undefined, handle.url);
  } catch (err) {
    if (lookup) return stayUnconfirmed(err);
    if (err instanceof ConfirmationRequiredError) {
      const reason = redactSecrets(err.message);
      if (!await settle(post, "held", "held", { tiktok_confirmation: "required", last_error: reason }, attemptStatus)) return;
      await emitPostEvent(ws, "post.held", postId, { reason, platform: channel.platform, confirmationUrl: `/queue/${postId}/confirm` }).catch(() => {});
      await dispatchAlert({ type: "delivery_held", workspaceId: ws, channelId: channel.id, platform: "tiktok", detail: `${reason} Review /queue/${postId}/confirm` });
      return;
    }
    if (err instanceof TokenInvalidError) {
      // AUD48: leave the post reattemptable FIRST; the channel flag + event are best-effort.
      if (!await settle(post, "held", "held", { last_error: err.message }, attemptStatus)) return; // PSA3
      await markChannelNeedsReauth(channel.id, err.message, undefined, channel.token_encrypted).catch(() => {});
      await drainIfActive(channel.id, ws);
      await emitPostEvent(ws, "post.held", postId, { reason: redactSecrets(err.message), platform: channel.platform }).catch(() => {});
      return; // reconnect + drain will retry
    }
    if (err instanceof PermanentError) {
      await failDelivery(post, err.message, attemptStatus);
      return; // no retry
    }
    // PSA36: a pre_commit transient/rate-limited failure provably happened before any irreversible
    // platform mutation — safe to reset to `scheduled` and fully re-run (honoring retry-after).
    if ((err instanceof TransientError || err instanceof RateLimitedError) && err.phase === "pre_commit") {
      const tries = post.attempts - ((post.payload as { _retriedAtAttempt?: number })._retriedAtAttempt ?? 0);
      if (tries >= GIVE_UP_ATTEMPTS && Date.now() - post.scheduled_at.getTime() >= GIVE_UP_AFTER_MS) {
        await failDelivery(post, err.message.replace(RETRY_PROMISE, ""), attemptStatus);
        return;
      }
      if (!await setStatus(post, "scheduled", { last_error: err.message }, attemptStatus)) return;
      await deferPublish(postId, post.attempts - 1, err instanceof RateLimitedError ? err.retryAfterSeconds : undefined);
      return;
    }
    if (channel.platform === "youtube" && typeof (post.payload as Record<string, unknown>)._youtubeUploadSession === "string") {
      if (!await setStatus(post, "processing", { last_error: "YouTube upload interrupted; waiting to resume" }, attemptStatus)) return;
      await deferPublish(postId, post.attempts - 1, err instanceof RateLimitedError ? err.retryAfterSeconds : undefined);
      return;
    }
    // PSA2: anything else may have partially/fully landed on a multi-step provider. Leave `sending`
    // and rethrow — the retry is forced through the reconcile/unknown path, which never re-sends
    // without proof.
    if (!await setStatus(post, "sending", { last_error: publicErrorText(err) }, attemptStatus)) return;
    helpers.logger.error(redactSecrets(`publish error for post ${postId} (left sending for reconcile): ${String(loggable(err))}`));
    throw err;
  }
}

const CHANNEL_HOLD_REASON: Record<string, string> = {
  needs_reauth: "The channel needs to be reconnected. Reconnect it to publish this post.",
  paused: "The channel is paused. Resume it to publish this post.",
  disabled: "The channel is disabled. Enable it to publish this post.",
};

/** Park a post whose channel cannot publish, saying why (queue, API) and telling integrations (post.held, alert). */
async function holdForChannel(post: DeliveryRow, channel: { id: string; platform: string; status: string }) {
  const { id: postId, workspace_id: ws } = post;
  const reason = CHANNEL_HOLD_REASON[channel.status] ?? "The channel is disconnected. Connect it again to publish this post.";
  if (!await settle(post, "held", "held", { last_error: reason }, post.status)) return; // PSA3
  await emitPostEvent(ws, "post.held", postId, { reason, platform: channel.platform }).catch(() => {});
  if (!await drainIfActive(channel.id, ws)) await dispatchAlert({ type: "delivery_held", workspaceId: ws, channelId: channel.id, platform: channel.platform, detail: reason }).catch(() => {});
}
