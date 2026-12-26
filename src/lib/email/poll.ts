import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels, type Platform } from "@/db/schema";
import { getProvider } from "@/lib/platforms/registry";
import type { EmailProvider } from "@/lib/platforms/email";
import { addJob } from "@/lib/queue/client";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { decryptTokens, encryptTokens } from "@/lib/crypto";
import { markChannelNeedsReauth } from "@/lib/channels/health";
import { TokenInvalidError } from "@/lib/platforms/errors";
import { refreshIfNearExpiry } from "@/lib/channels/refresh-if-near-expiry";
import { errorText } from "@/lib/redact";

const EMAIL_PLATFORMS: Platform[] = ["gmail"];

/** The channels the scheduled sweep polls (and the only ones a filter save may poll): active, not deleted. */
export const pollableEmailChannel = () => and(
  inArray(channels.platform, EMAIL_PLATFORMS),
  eq(channels.status, "active"),
  isNull(channels.deleted_at),
);

/**
 * Poll one email channel: list mail since the stored cursor (with a lookback window so mail that matches
 * the filter only later is still seen), fetch each id not handled before, and enqueue an
 * `incoming-message` job (email-typed thread) for the inbound worker.
 *
 * Ingestion is forward-only: whenever it starts "from now" (first poll after connect, `gmail_seen_ids`
 * NULL after the migration or a filter change) the lookback window is listed once and stored as seen
 * WITHOUT fetching, so old mail is never backfilled. Seen ids are persisted per handled message, so a
 * failing fetch mid-batch does not re-enqueue what was already handled; the cursor moves once, after the
 * whole batch, so a failed old mail stays inside the window. Dedup downstream is the unique
 * (conversation_id, platform_message_id) on messages.
 */
export async function pollEmailChannel(channelId: string): Promise<{ ingested: number; cursor: string }> {
  const ch = await db.query.channels.findFirst({
    where: eq(channels.id, channelId),
    columns: { id: true, platform: true, platform_id: true, gmail_query: true, gmail_sync_cursor: true, gmail_seen_ids: true, token_encrypted: true, workspace_id: true },
  });
  if (!ch) return { ingested: 0, cursor: "" };

  const provider = getProvider(ch.platform) as EmailProvider;
  // Refresh the token on-demand if near expiry so the poll never hits the API with a dead token
  // (Gmail's access token lives ~1h; the hourly scan + send-path refresh otherwise leave a window).
  const { tokens } = await refreshIfNearExpiry(ch.id, provider, decryptTokens(ch.token_encrypted, [`ws:${ch.workspace_id}`, "channels.token_encrypted", ch.platform, ch.platform_id])).catch(async (err) => {
    if (err instanceof TokenInvalidError) await markChannelNeedsReauth(ch.id, err.message, undefined, ch.token_encrypted);
    throw err;
  });
  const chApi = { ...ch, token_encrypted: encryptTokens(tokens) };

  // Every write is conditional on the cursor this poll read: a filter change (cursor reset to now,
  // seen = NULL) that lands while the poll is in flight wins, and the poll stops without writing.
  const readCursor = ch.gmail_sync_cursor;
  const write = async (set: Partial<typeof channels.$inferInsert>): Promise<boolean> => {
    const rows = await db.update(channels).set(set)
      .where(and(eq(channels.id, ch.id), readCursor ? eq(channels.gmail_sync_cursor, readCursor) : isNull(channels.gmail_sync_cursor)))
      .returning({ id: channels.id });
    return rows.length > 0;
  };
  // Lists that only mark ids as seen (no fetch) can be long: the safety cap is much higher than the
  // per-poll fetch list, so mail already in the mailbox when ingestion starts is never ingested later.
  const MARK_PAGES = 50;

  // First poll after connect: baseline = now; mark the mail already in the window as seen, ingest nothing.
  if (!readCursor) {
    const baseline = String(Date.now());
    const window = await provider.listNewMessages(chApi, baseline, { maxPages: MARK_PAGES });
    await write({ gmail_sync_cursor: baseline, gmail_seen_ids: window });
    return { ingested: 0, cursor: baseline };
  }

  let window: string[];
  let seen: Set<string>;
  let ids: string[];
  if (ch.gmail_seen_ids === null) {
    // Not initialised (migrated channel / filter changed): only mail strictly newer than the cursor is
    // new; everything else the lookback lists was already there and is marked seen, not fetched.
    window = await provider.listNewMessages(chApi, readCursor, { maxPages: MARK_PAGES });
    ids = await provider.listNewMessages(chApi, readCursor, { lookback: false });
    window = [...new Set([...window, ...ids])]; // a mail that arrived between the two calls stays listed
    const fresh = new Set(ids);
    seen = new Set(window.filter((id) => !fresh.has(id)));
    if (!(await write({ gmail_seen_ids: [...seen] }))) return { ingested: 0, cursor: readCursor };
  } else {
    seen = new Set(ch.gmail_seen_ids);
    window = await provider.listNewMessages(chApi, readCursor, { maxPages: MARK_PAGES });
    ids = window.filter((id) => !seen.has(id));
  }

  const account = provider.canonicalizeAddress(ch.platform_id);
  let maxDate = Number(readCursor);
  let ingested = 0;
  for (const id of ids) {
    const m = await provider.fetchMessage(chApi, id);
    if (m.internalDate > maxDate) maxDate = m.internalDate;
    // Skip the mailbox's own sent messages: a broad filter (or a thread query) also matches the Sent
    // copy of our replies; ingesting those as inbound would echo into the inbox and could loop auto-replies.
    if (provider.canonicalizeAddress(m.fromEmail) !== account) {
      await addJob("incoming-message", {
        platform: "gmail",
        channelId: ch.id,
        pageId: ch.platform_id,
        senderId: provider.canonicalizeAddress(m.fromEmail),
        recipientId: ch.platform_id,
        mid: m.messageId,
        text: m.text,
        timestamp: Math.floor(m.internalDate / 1000), // seconds, like Meta/Telegram (worker contract)
        threadType: "email",
        threadId: m.threadId,
        subject: m.subject,
      });
      ingested++;
    }
    seen.add(id);
    // Persist the seen id after every handled message (a later failing fetch must not make this one run
    // twice). The cursor moves only after the whole batch: a failing id older than the newest one must
    // stay inside the lookback window of the next poll.
    if (!(await write({ gmail_seen_ids: [...seen] }))) return { ingested, cursor: readCursor };
  }

  // Keep only ids Gmail still lists: anything older has left the window and can never be listed again.
  const listed = new Set(window);
  await write({ gmail_sync_cursor: String(maxDate), gmail_seen_ids: [...seen].filter((id) => listed.has(id)) });
  return { ingested, cursor: String(maxDate) };
}

/** Poll every active email channel (the scheduled sweep). Each channel is isolated. */
export async function sweepEmailChannels(): Promise<{ channels: number; ingested: number }> {
  const rows = await db.query.channels.findMany({
    where: pollableEmailChannel(),
    columns: { id: true },
  });
  let ingested = 0;
  for (const { id } of rows) {
    try {
      ingested += (await pollEmailChannel(id)).ingested;
    } catch (err) {
      console.error(`[email-poll-sweep] channel ${id}: ${sanitizeForLog(errorText(err))}`);
    }
  }
  return { channels: rows.length, ingested };
}
