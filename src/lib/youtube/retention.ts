import { and, eq, gte, inArray, isNotNull, isNull, like, lt, ne, notExists, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "@/lib/db";
import { aiGenerationLogs, broadcastRecipients, channels, commentLogs, contactChannels, contacts, contactTags, conversations, messages, outboundDeliveries, pendingApprovals, sequenceEnrollments, webhookEvents } from "@/db/schema";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { decryptTokens } from "@/lib/crypto";
import { TERMINAL_DELIVERY_STATUSES } from "@/lib/maintenance";
import { errorText } from "@/lib/redact";
import { BATCH_SIZE, PRUNABLE_STATUSES, deleteEmptiedConversations, deleteInBatches, type Executor } from "@/lib/retention";
import { getConfig } from "@/lib/settings/config";
import { refreshGoogleAccessToken, YouTubeApiError, YOUTUBE_DATA_DAYS } from "./client";

const DAY_MS = 86_400_000;
// One day short of the 7 allowed after access ends, because this runs once a day.
const ACCESS_GONE_DAYS = 6;

type Channel = typeof channels.$inferSelect;

/**
 * Daily: erase YouTube data older than {@link YOUTUBE_DATA_DAYS} days, and all of it for a channel
 * that was removed, or whose access Google revoked, more than {@link ACCESS_GONE_DAYS} days ago.
 * The channel's poll cursor stays, so a reconnect does not handle the same comments again.
 */
export async function pruneYouTubeData(now: Date = new Date()): Promise<void> {
  await db.update(channels).set({ needs_reauth_at: now })
    .where(and(eq(channels.platform, "youtube"), eq(channels.status, "needs_reauth"), isNull(channels.needs_reauth_at), isNull(channels.deleted_at)));
  // An hour of slack: a run starting seconds earlier than the one that set the date must not wait a day.
  const limit = new Date(now.getTime() - ACCESS_GONE_DAYS * DAY_MS + 3_600_000);
  const cutoff = new Date(now.getTime() - YOUTUBE_DATA_DAYS * DAY_MS);
  const rows = await db.select().from(channels).where(eq(channels.platform, "youtube"));
  for (const channel of rows) {
    try {
      const access = await dateLostAccess(channel, now);
      const lost = lostSince(channel, limit);
      const gone = lost === "removed" || (lost === "revoked" && access === "revoked");
      // All or nothing: the identities erased first are the only list of contacts to erase last.
      await db.transaction(async (tx) => {
        // Locked and re-read: the channel may have been connected again meanwhile.
        const [current] = await tx.select().from(channels).where(eq(channels.id, channel.id)).for("update");
        if (current) await eraseChannelData(tx, current, gone && current.token_encrypted === channel.token_encrypted && lostSince(current, limit) ? null : cutoff);
      });
    } catch (err) {
      console.error(`[youtube-retention] channel ${channel.id}: ${sanitizeForLog(errorText(err))}`);
    }
  }
}

/** Ask Google about every channel that may have lost access: a paused or disabled one is not polled, a
 *  dated one has no proof either way. The status stays as it is. */
async function dateLostAccess(channel: Channel, now: Date): Promise<Awaited<ReturnType<typeof checkAccess>> | undefined> {
  if (channel.deleted_at || (channel.status === "active" && !channel.needs_reauth_at)) return;
  const access = await checkAccess(channel);
  if (access === "unknown") return access;
  // Same token only: the channel may have been connected again while Google was answering.
  await db.update(channels).set({ needs_reauth_at: access === "works" ? null : sql`coalesce(${channels.needs_reauth_at}, ${now.toISOString()}::timestamp)` })
    .where(and(eq(channels.id, channel.id), eq(channels.token_encrypted, channel.token_encrypted)));
  return access;
}

function lostSince(channel: Channel, limit: Date): "removed" | "revoked" | null {
  if (channel.deleted_at) return channel.deleted_at <= limit ? "removed" : null;
  return channel.status !== "active" && channel.needs_reauth_at && channel.needs_reauth_at <= limit ? "revoked" : null;
}

/** "revoked" only when there is no refresh token or Google answers `invalid_grant`; "unknown" keeps the data. */
async function checkAccess(channel: Channel): Promise<"revoked" | "works" | "unknown"> {
  try {
    const { refresh_token } = decryptTokens(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id]);
    if (!refresh_token) return "revoked";
    await refreshGoogleAccessToken({
      refreshToken: String(refresh_token),
      clientId: await getConfig("GOOGLE_CLIENT_ID"),
      clientSecret: await getConfig("GOOGLE_CLIENT_SECRET"),
    });
    return "works";
  } catch (err) {
    if (err instanceof YouTubeApiError && (err.status === 400 || err.status === 401) && /"error"\s*:\s*"invalid_grant"/.test(err.message)) return "revoked";
    console.error(`[youtube-retention] channel ${channel.id}: data kept, access check failed: ${sanitizeForLog(errorText(err))}`);
  }
  return "unknown";
}

/** Erase this channel's YouTube data fetched before `before`; `null` erases all of it. */
async function eraseChannelData(exec: Executor, channel: Channel, before: Date | null): Promise<void> {
  // These columns are written by the DB clock (UTC wall-clock), see pruneWorkspaceMessages.
  const utc = before && sql`${before.toISOString()}::timestamp`;
  const older = (column: AnyPgColumn) => (utc ? lt(column, utc) : undefined);
  const threads = exec.select({ id: conversations.id }).from(conversations).where(eq(conversations.channel_id, channel.id));
  const erase = (table: PgTable & { id: AnyPgColumn }, where: ReturnType<typeof and>) => deleteInBatches(
    () => exec.select({ id: sql<string>`${table.id}` }).from(table as PgTable).where(where).limit(BATCH_SIZE),
    async (ids) => (await exec.delete(table).where(inArray(table.id, ids))).rowCount ?? 0,
  );

  // last_message_at is app-clock, hence the plain Date.
  const quiet = and(eq(conversations.channel_id, channel.id), before ? lt(conversations.last_message_at, before) : undefined);
  const oldSends = and(eq(outboundDeliveries.channel_id, channel.id), older(outboundDeliveries.created_at));

  // Includes contacts whose identity went in an earlier run while a thread or a send still held them.
  const contactIds = new Set((await exec.select({ id: conversations.contact_id }).from(conversations).where(quiet)
    .union(exec.select({ id: sql<string>`${outboundDeliveries.contact_id}` }).from(outboundDeliveries).where(and(oldSends, isNotNull(outboundDeliveries.contact_id))))).map((row) => row.id));
  // Before the comment logs, which can still tell which names came from YouTube.
  for (const id of await eraseIdentities(exec, channel, utc)) contactIds.add(id);
  // Queued jobs quote the comment too, and nothing else removes those that ran out of attempts.
  await exec.execute(sql`delete from graphile_worker._private_jobs where payload->>'channelId' = ${channel.id} and locked_at is null
    ${before ? sql`and attempts >= max_attempts and created_at < ${before.toISOString()}::timestamptz` : sql``}`);
  await erase(messages, and(inArray(messages.conversation_id, threads), older(messages.created_at), before ? inArray(messages.status, [...PRUNABLE_STATUSES]) : undefined));
  await erase(outboundDeliveries, and(oldSends, before ? inArray(outboundDeliveries.status, [...TERMINAL_DELIVERY_STATUSES]) : undefined));
  await erase(pendingApprovals, and(eq(pendingApprovals.channel_id, channel.id), older(pendingApprovals.created_at), before ? ne(pendingApprovals.status, "pending") : undefined));
  await erase(aiGenerationLogs, and(inArray(aiGenerationLogs.conversation_id, threads), older(aiGenerationLogs.created_at)));
  await erase(webhookEvents, and(like(webhookEvents.event_key, `yt-comment:${channel.id}:%`), older(webhookEvents.received_at)));
  await erase(commentLogs, and(eq(commentLogs.channel_id, channel.id), older(commentLogs.created_at)));
  await exec.update(conversations).set({ last_message_preview: null }).where(and(
    eq(conversations.channel_id, channel.id),
    isNotNull(conversations.last_message_preview),
    notExists(db.select().from(commentLogs).where(eq(commentLogs.conversation_id, conversations.id))),
  ));
  // A manual reply is recorded in its conversation once sent, so that one waits for it.
  await deleteEmptiedConversations(exec, and(quiet, notExists(db.select().from(outboundDeliveries).where(and(
    eq(outboundDeliveries.channel_id, channel.id), sql`${outboundDeliveries.payload}->>'conversationId' = ${conversations.id}::text`)))));
  await eraseBareContacts(exec, channel.workspace_id, [...contactIds]);
}

/** Drop the YouTube identity of people with nothing recent or waiting, and the name YouTube gave them
 *  unless another channel also knows them. Returns the affected contacts. */
async function eraseIdentities(exec: Executor, channel: Channel, utc: ReturnType<typeof sql> | null): Promise<string[]> {
  const affected: string[] = [];
  for (;;) {
    const batch = await exec.select().from(contactChannels).where(and(
      eq(contactChannels.channel_id, channel.id),
      utc ? lt(contactChannels.created_at, utc) : undefined,
      utc ? notExists(db.select().from(commentLogs).where(and(eq(commentLogs.channel_id, channel.id), eq(commentLogs.author_id, contactChannels.platform_sender_id), gte(commentLogs.created_at, utc)))) : undefined,
      utc ? notExists(db.select().from(pendingApprovals).where(and(eq(pendingApprovals.channel_id, channel.id), eq(pendingApprovals.contact_id, contactChannels.contact_id), eq(pendingApprovals.status, "pending")))) : undefined,
    )).limit(BATCH_SIZE);
    if (batch.length === 0) return affected;

    const names = await exec.selectDistinct({ author: commentLogs.author_id, name: commentLogs.author_name }).from(commentLogs)
      .where(and(eq(commentLogs.channel_id, channel.id), inArray(commentLogs.author_id, batch.map((row) => row.platform_sender_id))));
    await exec.delete(contactChannels).where(inArray(contactChannels.id, batch.map((row) => row.id)));
    for (const identity of batch) {
      affected.push(identity.contact_id);
      // A name the client typed differs from every name YouTube sent, and stays.
      const fromYouTube = [identity.platform_username, ...names.filter((n) => n.author === identity.platform_sender_id).map((n) => n.name)]
        .filter((name): name is string => !!name);
      if (fromYouTube.length === 0) continue;
      await exec.update(contacts).set({ display_name: null }).where(and(
        eq(contacts.id, identity.contact_id),
        inArray(contacts.display_name, fromYouTube),
        notExists(db.select().from(contactChannels).where(eq(contactChannels.contact_id, contacts.id))),
      ));
    }
  }
}

/** A contact stays when it holds anything else: details, consent, tags, sequences, broadcasts, another
 *  channel, a remaining conversation or send, or a name the client typed (YouTube's is cleared by then). */
async function eraseBareContacts(exec: Executor, workspaceId: string, ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    await exec.delete(contacts).where(and(
      eq(contacts.workspace_id, workspaceId),
      inArray(contacts.id, ids.slice(i, i + BATCH_SIZE)),
      isNull(contacts.display_name),
      isNull(contacts.email),
      isNull(contacts.phone),
      eq(contacts.is_subscribed, true),
      sql`${contacts.metadata} = '{}'::jsonb`,
      ...[contactTags, sequenceEnrollments, broadcastRecipients, contactChannels, conversations, outboundDeliveries].map((table) =>
        notExists(db.select({ one: sql`1` }).from(table).where(eq(table.contact_id, contacts.id)))),
    ));
  }
}
