import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels, type Platform } from "@/db/schema";
import { getProvider } from "@/lib/platforms/registry";
import type { EmailProvider } from "@/lib/platforms/email";
import { addJob } from "@/lib/queue/client";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { decryptTokens, encryptTokens } from "@/lib/crypto";
import { refreshIfNearExpiry } from "@/lib/channels/refresh-if-near-expiry";

const EMAIL_PLATFORMS: Platform[] = ["gmail"];

/**
 * Poll one email channel: list mail since the stored cursor (with a lookback window so mail that matches
 * the filter only later is still seen), fetch each id not handled before, and enqueue an
 * `incoming-message` job (email-typed thread) for the inbound worker.
 *
 * Ingestion is forward-only: whenever it starts "from now" (first poll after connect, `gmail_seen_ids`
 * NULL after the migration or a filter change) the lookback window is listed once and stored as seen
 * WITHOUT fetching, so old mail is never backfilled. Seen ids and the cursor are persisted per handled
 * message, so a failing fetch mid-batch does not re-enqueue what was already handled. Dedup downstream is
 * the unique (conversation_id, platform_message_id) on messages.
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
  const { tokens } = await refreshIfNearExpiry(ch.id, provider, decryptTokens(ch.token_encrypted, [`ws:${ch.workspace_id}`, "channels.token_encrypted", ch.platform, ch.platform_id]));
  const chApi = { ...ch, token_encrypted: encryptTokens(tokens) };

  // First poll after connect: baseline = now; mark the mail already in the window as seen, ingest nothing.
  if (!ch.gmail_sync_cursor) {
    const baseline = String(Date.now());
    const window = await provider.listNewMessages(chApi, baseline);
    await db.update(channels).set({ gmail_sync_cursor: baseline, gmail_seen_ids: window }).where(eq(channels.id, ch.id));
    return { ingested: 0, cursor: baseline };
  }

  let window: string[];
  let seen: Set<string>;
  let ids: string[];
  if (ch.gmail_seen_ids === null) {
    // Not initialised (migrated channel / filter changed): only mail strictly newer than the cursor is
    // new; everything else the lookback lists was already there and is marked seen, not fetched.
    window = await provider.listNewMessages(chApi, ch.gmail_sync_cursor);
    ids = await provider.listNewMessages(chApi, ch.gmail_sync_cursor, { lookback: false });
    const fresh = new Set(ids);
    seen = new Set(window.filter((id) => !fresh.has(id)));
    await db.update(channels).set({ gmail_seen_ids: [...seen] }).where(eq(channels.id, ch.id));
  } else {
    seen = new Set(ch.gmail_seen_ids);
    window = await provider.listNewMessages(chApi, ch.gmail_sync_cursor);
    ids = window.filter((id) => !seen.has(id));
  }

  const account = provider.canonicalizeAddress(ch.platform_id);
  let maxDate = Number(ch.gmail_sync_cursor);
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
    // Persist after every handled message: a later failing fetch must not make this one run twice.
    await db.update(channels).set({ gmail_sync_cursor: String(maxDate), gmail_seen_ids: [...seen] }).where(eq(channels.id, ch.id));
  }

  // Keep only ids Gmail still lists: anything older has left the window and can never be listed again.
  const listed = new Set(window);
  await db.update(channels)
    .set({ gmail_sync_cursor: String(maxDate), gmail_seen_ids: [...seen].filter((id) => listed.has(id)) })
    .where(eq(channels.id, ch.id));
  return { ingested, cursor: String(maxDate) };
}

/** Poll every active email channel (the scheduled sweep). Each channel is isolated. */
export async function sweepEmailChannels(): Promise<{ channels: number; ingested: number }> {
  const rows = await db.query.channels.findMany({
    where: and(
      inArray(channels.platform, EMAIL_PLATFORMS),
      eq(channels.status, "active"),
      isNull(channels.deleted_at),
    ),
    columns: { id: true },
  });
  let ingested = 0;
  for (const { id } of rows) {
    try {
      ingested += (await pollEmailChannel(id)).ingested;
    } catch (err) {
      console.error(`[email-poll-sweep] channel ${id}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`);
    }
  }
  return { channels: rows.length, ingested };
}
