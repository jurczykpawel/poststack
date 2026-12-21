import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels } from "@/db/schema";

export const HANDLE_RECHECK_MS = 7 * 86_400_000;

export function handleRecentlyChecked(metadata: unknown): boolean {
  const at = (metadata as { handle_checked_at?: unknown } | null)?.handle_checked_at;
  return typeof at === "string" && Date.now() - Date.parse(at) < HANDLE_RECHECK_MS;
}

/** Write a backfilled handle (or remember that the account has none for 7 days). Only fills a null username on a live channel. */
export async function saveHandleResult(channel: { id: string; workspace_id: string }, handle: string | null): Promise<void> {
  const live = and(eq(channels.id, channel.id), eq(channels.workspace_id, channel.workspace_id), isNull(channels.deleted_at), isNull(channels.username));
  if (handle) {
    await db.update(channels).set({ username: handle }).where(live);
  } else {
    await db.update(channels).set({ metadata: sql`${channels.metadata} || ${JSON.stringify({ handle_checked_at: new Date().toISOString() })}::jsonb` }).where(live);
  }
}
