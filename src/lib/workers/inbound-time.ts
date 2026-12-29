import { and, eq, gte, isNull, lt, lte, max, or } from "drizzle-orm";
import type { db } from "@/lib/db";
import { commentLogs, contacts, conversations, messages } from "@/db/schema";

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Platforms report whole seconds, so only a clearly late inbound takes its sent time: a prompt one
 *  keeps the database time and stays above a quick reply. */
const LATE_INBOUND_MS = 30_000;

/** The platform's sent time (seconds), unless it is missing or absurd. */
export function sentTime(timestamp: number | undefined, now: number): Date | undefined {
  if (timestamp === undefined) return undefined;
  const at = new Date(timestamp * 1000);
  return at.getTime() > now + 86_400_000 || at.getTime() < now - 30 * 86_400_000 * 365 ? undefined : at;
}

/** `created_at` for an inbound row; undefined keeps the database time. Threads and API cursors order
 *  by it, so late rows sharing a second must not tie. */
export async function lateCreatedAt(
  tx: DbTx,
  table: typeof messages | typeof commentLogs,
  conversationId: string,
  sentAt: Date,
  now: number,
): Promise<Date | undefined> {
  if (now - sentAt.getTime() < LATE_INBOUND_MS) return undefined;
  await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, conversationId)).for("no key update");
  const [previous] = await tx.select({ at: max(table.created_at) }).from(table as typeof messages).where(and(
    eq(table.conversation_id, conversationId),
    gte(table.created_at, sentAt),
    lt(table.created_at, new Date(sentAt.getTime() + 1000)),
  ));
  return previous?.at ? new Date(previous.at.getTime() + 1) : sentAt;
}

/** Matches a conversation with no activity newer than `at`, so an older inbound moves nothing. */
export const conversationNotNewer = (at: Date) =>
  or(lte(conversations.last_message_at, at), isNull(conversations.last_message_at));

/** Same rule for the contact's last interaction. */
export const contactNotNewer = (at: Date) =>
  or(lt(contacts.last_interaction_at, at), isNull(contacts.last_interaction_at));
