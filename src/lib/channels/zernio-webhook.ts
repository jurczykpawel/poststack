// The one webhook of a Zernio account that brings comments in, shared by all its channels here.
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { channels } from "@/db/schema";
import { decryptTokens, encryptString } from "@/lib/crypto";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import type { ConnectedAccount } from "@/lib/platforms/base";
import { zernioSubscribe, zernioUnsubscribe } from "@/lib/providers/zernio";
import { loggable } from "@/lib/redact";
import { SUBSCRIBE_FAILED_ERROR } from "./subscribe";

// Different keys can share a webhook whose ID is unknown until the provider responds.
const webhookLock = sql`SELECT pg_advisory_xact_lock(hashtext('tiktok:shared-webhook'))`;

/** Best effort: without it the channels still publish, and say that nothing comes in. */
export async function subscribeZernio(workspaceId: string, key: string, accounts: Pick<ConnectedAccount, "platformId">[]): Promise<void> {
  const where = and(eq(channels.workspace_id, workspaceId), eq(channels.platform, "tiktok"), inArray(channels.platform_id, accounts.map((a) => a.platformId)), ne(channels.status, "disabled"));
  try {
    await db.transaction(async tx => {
      await tx.execute(webhookLock);
      const { id, secret } = await zernioSubscribe(key, `${env.APP_URL}/api/webhooks/zernio`);
      await tx.update(channels).set({ webhook_secret: encryptString(secret), last_error: null, metadata: sql`${channels.metadata} || ${JSON.stringify({ zernioWebhookId: id })}::jsonb` }).where(where);
    });
  } catch (err) {
    console.error("[zernio] webhook subscription failed:", loggable(err));
    await db.update(channels).set({ last_error: SUBSCRIBE_FAILED_ERROR }).where(where);
  }
}

/** After a channel was removed: drop the webhook once no channel uses it. Best effort. */
export async function unsubscribeZernio(workspaceId: string, removed: { platform_id: string; token_encrypted: string; metadata: unknown }): Promise<void> {
  const webhookId = (removed.metadata as { zernioWebhookId?: string } | null)?.zernioWebhookId;
  if (!webhookId) return;
  try {
    await db.transaction(async tx => {
      await tx.execute(webhookLock);
      // Channels of one Zernio account can sit in several workspaces, with different keys.
      const used = await tx.query.channels.findFirst({
        where: and(eq(channels.platform, "tiktok"), isNull(channels.deleted_at), sql`${channels.metadata}->>'zernioWebhookId' = ${webhookId}`),
        columns: { id: true },
      });
      if (!used) await zernioUnsubscribe(zernioKey(workspaceId, removed), webhookId);
    });
  } catch (err) {
    console.error("[zernio] webhook removal failed:", loggable(err));
  }
}

const zernioKey = (workspaceId: string, channel: { platform_id: string; token_encrypted: string }) =>
  decryptTokens(channel.token_encrypted, [`ws:${workspaceId}`, "channels.token_encrypted", "tiktok", channel.platform_id]).access_token;

/** After a good health check, which clears the channel's error: try a failed subscription again. */
export async function repairZernioSubscription(channel: { workspace_id: string; platform_id: string; token_encrypted: string; last_error: string | null; metadata: unknown }): Promise<void> {
  if (channel.last_error !== SUBSCRIBE_FAILED_ERROR && (channel.metadata as { zernioWebhookId?: string } | null)?.zernioWebhookId) return;
  await subscribeZernio(channel.workspace_id, zernioKey(channel.workspace_id, channel), [{ platformId: channel.platform_id }]);
}
