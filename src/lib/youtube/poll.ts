import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels, commentLogs, contacts, conversations } from "@/db/schema";
import { refreshYouTubeAccessToken } from "@/lib/youtube/refresh";
import { encryptTokens, decryptTokens } from "@/lib/crypto";
import { truncateCodePoints } from "@/lib/text";
import { resolveContactConversation } from "@/lib/workers/resolve-contact";
import { evaluateRules } from "@/lib/rules/executor";
import { markChannelNeedsReauth } from "@/lib/channels/health";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { handleRecentlyChecked, saveHandleResult } from "@/lib/channels/handle-backfill";
import { updateConversation } from "@/lib/conversations/update";
import { emitCommentReceived } from "@/lib/webhooks/inbound-events";
import { getMyChannel, listVideoTitles, pollCommentThreads, YouTubeApiError, YOUTUBE_DATA_DAYS, type YtComment } from "./client";
import { errorText } from "@/lib/redact";

interface PollCursor {
  etag: string | null;
  sincePublishedAt: string | null;
}

function parseCursor(raw: string | null): PollCursor {
  if (!raw) return { etag: null, sincePublishedAt: null };
  try {
    const v = JSON.parse(raw) as Partial<PollCursor>;
    return { etag: v.etag ?? null, sincePublishedAt: v.sincePublishedAt ?? null };
  } catch {
    return { etag: null, sincePublishedAt: null }; // legacy/garbage cursor → start fresh
  }
}

function laterIso(a: string | null, b: string): string {
  return a && Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * One-time backfill of `channels.username` (the @handle shown on the card) for channels connected
 * before the callback stored it. Costs 1 quota unit, only while username is null. A valid answer with
 * no handle is remembered in `metadata.handle_checked_at` and not re-asked for 7 days; errors stay
 * retryable. A failure is logged and never breaks the poll. Returns the quota spent.
 */
async function backfillHandle(channel: { id: string; workspace_id: string }, accessToken: string, fetchImpl?: typeof fetch): Promise<number> {
  try {
    const ch = await getMyChannel({ accessToken, fetchImpl });
    if (ch) await saveHandleResult(channel, ch.handle ?? null);
  } catch (err) {
    console.error(`[youtube-handle-backfill] channel ${channel.id}: ${sanitizeForLog(errorText(err))}`);
  }
  return 1;
}

type YtChannel = {
  id: string;
  workspace_id: string;
  status: string;
  platform_id: string;
  token_encrypted: string;
  last_comment_cursor: string | null;
};

/**
 * Return a valid Google access token for the channel, refreshing (and persisting) it when the stored
 * one is within 2 min of expiry. Exported so the reply path can mint a fresh token at send time too —
 * Google access tokens live ~1h, far shorter than the poll/reply cadence.
 */
export async function freshYouTubeAccessToken(channel: { id: string; token_encrypted: string; workspace_id?: string; platform?: string; platform_id?: string }): Promise<string> {
  const tokens = decryptTokens(channel.token_encrypted, channel.workspace_id && channel.platform && channel.platform_id ? [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id] : undefined);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = typeof tokens.expires_at === "number" ? tokens.expires_at : 0;
  if (tokens.access_token && expiresAt > now + 120) return tokens.access_token;

  const refreshToken = typeof tokens.refresh_token === "string" ? tokens.refresh_token : "";
  if (!refreshToken) throw new YouTubeApiError(401, "No refresh token stored — reconnect the YouTube channel", true);
  const { accessToken, expiresAt: newExp } = await refreshYouTubeAccessToken(refreshToken);
  const encrypted = encryptTokens({ ...tokens, access_token: accessToken, expires_at: newExp });
  await db
    .update(channels)
    .set({ token_encrypted: encrypted, token_expires_at: new Date(newExp * 1000), needs_reauth_at: null })
    .where(and(eq(channels.id, channel.id), isNull(channels.deleted_at)));
  channel.token_encrypted = encrypted; // Match a subsequent 401 against this write.
  return accessToken;
}

/** Titles of the videos under these comments: those already stored for the channel, the rest from
 *  YouTube. A failed request is logged and leaves its videos without a title. */
async function videoTitles(channelId: string, comments: YtComment[], accessToken: string, fetchImpl?: typeof fetch) {
  const ids = [...new Set(comments.flatMap((c) => c.videoId ?? []))];
  const known = ids.length ? await db.selectDistinct({ id: commentLogs.post_id, title: commentLogs.post_title }).from(commentLogs)
    .where(and(eq(commentLogs.channel_id, channelId), inArray(commentLogs.post_id, ids), isNotNull(commentLogs.post_title))) : [];
  const titles = new Map(known.map((k) => [k.id!, k.title!]));
  const missing = ids.filter((id) => !titles.has(id));
  let quotaSpent = 0;
  for (let i = 0; i < missing.length; i += 50) {
    quotaSpent += 1;
    try {
      for (const [id, title] of await listVideoTitles({ ids: missing.slice(i, i + 50), accessToken, fetchImpl })) titles.set(id, title);
    } catch (err) {
      console.error(`[youtube-video-titles] channel ${channelId}: ${sanitizeForLog(errorText(err))}`);
    }
  }
  return { titles, quotaSpent };
}

/** Ingest one new comment: link a contact + per-video comment thread, log it (dedup), and run rules.
 *  Returns false if the comment was already logged (dedup) so the caller doesn't double-count. */
async function ingestComment(channel: YtChannel, c: YtComment, videoTitle: string | null): Promise<boolean> {
  if (!c.authorChannelId) return false; // can't resolve a contact without an author

  const { contactId, conversationId, isAutomationPaused } = await resolveContactConversation(
    channel as { id: string; workspace_id: string; platform: "youtube" } & YtChannel,
    c.authorChannelId,
    c.authorName,
    truncateCodePoints(c.text, 255),
    { mutateActivity: false, thread: { type: "comment", ref: c.videoId ?? "" } },
  );

  const loggedId = await db.transaction(async (tx) => {
    const [logged] = await tx
      .insert(commentLogs)
      .values({
        channel_id: channel.id,
        workspace_id: channel.workspace_id,
        post_id: c.videoId ?? null,
        post_url: c.videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(c.videoId)}` : null,
        post_title: videoTitle,
        platform_comment_id: c.commentId,
        author_id: c.authorChannelId,
        author_name: c.authorName,
        comment_text: c.text,
        conversation_id: conversationId,
      })
      .onConflictDoNothing({ target: [commentLogs.channel_id, commentLogs.platform_comment_id] })
      .returning({ id: commentLogs.id, created_at: commentLogs.created_at });
    if (!logged) return null;
    await emitCommentReceived(tx, logged.id, {
      workspaceId: channel.workspace_id, channelId: channel.id, platform: "youtube",
      conversationId, contactId, createdAt: logged.created_at,
    }, c.videoId ?? null);
    await updateConversation(tx, channel.workspace_id, conversationId, { last_message_at: new Date(), last_inbound_at: new Date(), last_message_preview: truncateCodePoints(c.text, 255), status: "open" });
    await tx.update(contacts).set({ last_interaction_at: new Date() }).where(eq(contacts.id, contactId));
    await tx.update(conversations).set({ unread_count: sql`${conversations.unread_count} + 1` }).where(eq(conversations.id, conversationId));
    return logged.id;
  });
  if (!loggedId) return false; // already seen (cursor over-fetch or redelivery) — unique constraint dedups

  if (!isAutomationPaused && channel.status !== "paused") {
    const eventKey = `yt-comment:${channel.id}:${c.commentId}`;
    const { outcome } = await evaluateRules({
      workspaceId: channel.workspace_id,
      channelId: channel.id,
      platform: "youtube",
      conversationId,
      contactId,
      recipientPlatformId: c.authorChannelId,
      text: c.text,
      eventType: "comment",
      postId: c.videoId ?? undefined,
      commentId: c.commentId,
      eventKey,
      inboundCommentId: loggedId,
    });
    if (outcome === "no_match") {
      await db.update(conversations).set({ needs_manual_reply: true }).where(eq(conversations.id, conversationId));
    }
  }
  return true;
}

export interface YouTubePollResult {
  ingested: number;
  quotaSpent: number;
  notModified: boolean;
}

/**
 * Poll one YouTube channel for new comments and ingest them into the inbox (per-video comment
 * threads) + run rules. An unchanged channel answers 304 (ETag), which still costs 1 quota unit. Self-comments are skipped. The
 * cursor (ETag + newest publishedAt) is persisted on the channel so the next poll resumes exactly.
 */
export async function pollYouTubeChannel(
  channelId: string,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<YouTubePollResult> {
  const channel = await db.query.channels.findFirst({
    where: eq(channels.id, channelId),
    columns: { id: true, workspace_id: true, platform: true, status: true, platform_id: true, token_encrypted: true, last_comment_cursor: true, username: true, metadata: true },
  });
  if (!channel || channel.platform !== "youtube" || channel.status === "disabled") {
    return { ingested: 0, quotaSpent: 0, notModified: false };
  }

  let accessToken: string;
  try {
    accessToken = await freshYouTubeAccessToken(channel);
  } catch (err) {
    if (err instanceof YouTubeApiError && err.reconnectRequired) {
      await markChannelNeedsReauth(channel.id, "YouTube reconnect required", undefined, channel.token_encrypted).catch(() => {});
      return { ingested: 0, quotaSpent: 0, notModified: false };
    }
    throw err;
  }

  const handleQuota = !channel.username && !handleRecentlyChecked(channel.metadata) ? await backfillHandle(channel, accessToken, opts.fetchImpl) : 0;

  const cursor = parseCursor(channel.last_comment_cursor);
  let result;
  try {
    result = await pollCommentThreads({
      channelId: channel.platform_id,
      accessToken,
      etag: cursor.etag,
      sincePublishedAt: cursor.sincePublishedAt,
      fetchImpl: opts.fetchImpl,
    });
  } catch (err) {
    if (err instanceof YouTubeApiError && err.status === 401) {
      await markChannelNeedsReauth(channel.id, err.message, undefined, channel.token_encrypted).catch(() => {});
      return { ingested: 0, quotaSpent: 0, notModified: false };
    }
    console.error(`[youtube-poll] channel ${channel.id}: ${sanitizeForLog(errorText(err))}`);
    throw err;
  }

  if (result.notModified) return { ingested: 0, quotaSpent: result.quotaSpent + handleQuota, notModified: true };

  // Process oldest-first so the cursor advances monotonically and the thread reads chronologically.
  let ingested = 0;
  let newest = cursor.sincePublishedAt;
  const oldest = Date.now() - YOUTUBE_DATA_DAYS * 86_400_000;
  const fresh: YtComment[] = [];
  for (const c of [...result.comments].reverse()) {
    if (c.authorChannelId && c.authorChannelId === channel.platform_id) continue; // skip own comments
    newest = laterIso(newest, c.publishedAt);
    // Older than we keep data: nobody should get an automatic reply to it, e.g. after a reconnect.
    if (Date.parse(c.publishedAt) >= oldest) fresh.push(c);
  }
  const videos = await videoTitles(channel.id, fresh, accessToken, opts.fetchImpl);
  for (const c of fresh) {
    if (await ingestComment(channel, c, videos.titles.get(c.videoId ?? "") ?? null)) ingested++;
  }

  await db
    .update(channels)
    .set({ last_comment_cursor: JSON.stringify({ etag: result.etag ?? null, sincePublishedAt: newest }) })
    .where(eq(channels.id, channel.id));

  return { ingested, quotaSpent: result.quotaSpent + handleQuota + videos.quotaSpent, notModified: false };
}

// Daily polling units out of the app's 10,000; the rest is left for replies and thumbnails.
const POLL_BUDGET_PER_DAY = 6000;
const RUN_MS = 15 * 60_000; // matches the */15 cron
const RUNS_PER_DAY = 96;
const ACTIVE_WINDOW_MS = 7 * 86_400_000;

/** Channels to poll in this run: recently commented (or never polled) ones every time, quiet ones
 *  every 1–16 runs, as often as the daily budget allows, spread by a stable hash of the id. */
export function channelsDueForPoll<T extends { id: string; last_comment_cursor: string | null }>(rows: T[], now: number): T[] {
  const active = new Set(rows.filter((r) => {
    if (!r.last_comment_cursor) return true;
    const since = parseCursor(r.last_comment_cursor).sincePublishedAt;
    return !!since && now - Date.parse(since) < ACTIVE_WINDOW_MS;
  }));
  const quiet = rows.length - active.size;
  const step = [1, 2, 4, 8].find((n) => (active.size + quiet / n) * RUNS_PER_DAY <= POLL_BUDGET_PER_DAY) ?? 16;
  const run = Math.floor(now / RUN_MS);
  return rows.filter((r) => active.has(r) || (run + createHash("sha256").update(r.id).digest().readUInt32BE(0)) % step === 0);
}

/** Poll the active YouTube channels due in this run (the scheduled sweep). Each channel is isolated. */
export async function sweepYouTubeChannels(): Promise<{ channels: number; ingested: number; quotaSpent: number }> {
  const rows = await db.query.channels.findMany({
    where: and(eq(channels.platform, "youtube"), eq(channels.status, "active")),
    columns: { id: true, last_comment_cursor: true },
  });
  let ingested = 0;
  let quotaSpent = 0;
  for (const { id } of channelsDueForPoll(rows, Date.now())) {
    try {
      const r = await pollYouTubeChannel(id);
      ingested += r.ingested;
      quotaSpent += r.quotaSpent;
    } catch (err) {
      console.error(`[youtube-poll-sweep] channel ${id}: ${sanitizeForLog(errorText(err))}`);
    }
  }
  return { channels: rows.length, ingested, quotaSpent };
}
