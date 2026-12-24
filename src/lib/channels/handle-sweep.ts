import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels } from "@/db/schema";
import { decryptTokens } from "@/lib/crypto";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { GRAPH_API_BASE } from "@/lib/platforms/constants";
import { queryCreatorInfo } from "@/lib/providers/tiktok-creator-info";
import { handleRecentlyChecked, saveHandleResult } from "./handle-backfill";
import { errorText } from "@/lib/redact";

/**
 * One-time backfill of `channels.username` (the @handle shown on the card) for Facebook and TikTok
 * channels connected before the connect paths stored it. Only fills a null username on an active
 * channel; an answer without a handle is remembered for 7 days, errors stay retryable and never
 * break the hourly health sweep.
 */
export async function backfillChannelHandles(opts: { fetchImpl?: typeof fetch } = {}): Promise<{ checked: number; filled: number }> {
  const rows = await db.query.channels.findMany({
    where: and(
      inArray(channels.platform, ["facebook", "tiktok"]),
      eq(channels.status, "active"),
      isNull(channels.deleted_at),
      isNull(channels.username),
    ),
    columns: { id: true, workspace_id: true, platform: true, platform_id: true, token_encrypted: true, metadata: true },
  });
  let checked = 0;
  let filled = 0;
  for (const channel of rows) {
    if (handleRecentlyChecked(channel.metadata)) continue;
    checked++;
    try {
      const token = decryptTokens(channel.token_encrypted, [
        `ws:${channel.workspace_id}`,
        "channels.token_encrypted",
        channel.platform,
        channel.platform_id,
      ]).access_token;
      if (!token) throw new Error("no access token stored");
      let handle: string | null;
      if (channel.platform === "facebook") {
        const fetchImpl = opts.fetchImpl ?? fetch;
        const url = `${GRAPH_API_BASE}/${channel.platform_id}?` + new URLSearchParams({ fields: "username", access_token: token });
        const res = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
        if (res.status !== 200) throw new Error(`Graph HTTP ${res.status}`);
        const json = (await res.json()) as { username?: unknown };
        handle = typeof json.username === "string" && json.username ? json.username : null;
      } else {
        const creator = await queryCreatorInfo(token);
        if (creator.status !== "available") throw new Error(`creator info status ${creator.status}`);
        const username = creator.creator_info.creator_username;
        handle = typeof username === "string" && username ? username : null;
      }
      await saveHandleResult(channel, handle);
      if (handle) filled++;
    } catch (err) {
      console.error(`[handle-backfill] channel ${channel.id}: ${sanitizeForLog(errorText(err))}`);
    }
  }
  return { checked, filled };
}
