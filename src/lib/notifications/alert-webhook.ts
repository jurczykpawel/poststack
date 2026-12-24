import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { alertWebhooks } from "@/db/schema";
import { openStoredText } from "@/lib/crypto";
import { assertHeadersFitServer, encryptHeaderMap, decryptHeaderMap, type HeaderMap } from "@/lib/webhooks/header-map";

export type { HeaderMap };

export interface AlertWebhookConfig {
  url: string;
  enabled: boolean;
  /** Decrypted custom header map (empty when none). */
  headers: HeaderMap;
  extraFields: Record<string, unknown>;
  fieldSelection: string[] | null;
}

export interface AlertWebhookInput {
  url: string;
  enabled?: boolean;
  /** Plaintext header map; encrypted at rest. Pass {} or omit to clear. */
  headers?: HeaderMap;
  extraFields?: Record<string, unknown>;
  fieldSelection?: string[] | null;
}

/**
 * Load a workspace's configured alert webhook (decrypted), or null if none. Used by dispatchAlert to
 * decide whether to send a customized webhook for this workspace (vs the env fallback).
 */
export async function getAlertWebhook(workspaceId: string): Promise<AlertWebhookConfig | null> {
  const row = await db.query.alertWebhooks.findFirst({ where: eq(alertWebhooks.workspace_id, workspaceId) });
  if (!row) return null;
  return {
    url: openStoredText(row.url, [`ws:${row.workspace_id}`, "alert_webhooks.url"]),
    enabled: row.enabled,
    headers: decryptHeaderMap(row.custom_headers_encrypted, [`ws:${row.workspace_id}`, "alert_webhooks.custom_headers_encrypted"]),
    extraFields: (row.extra_payload_fields as Record<string, unknown>) ?? {},
    fieldSelection: (row.field_selection as string[] | null) ?? null,
  };
}

/** The configured custom-header NAMES only (never the values) — for echoing back to the edit form. */
export async function getAlertWebhookHeaderNames(workspaceId: string): Promise<string[]> {
  const cfg = await getAlertWebhook(workspaceId);
  return cfg ? Object.keys(cfg.headers) : [];
}

/** Create or update a workspace's alert webhook (singleton per workspace). Encrypts header values. */
export async function upsertAlertWebhook(workspaceId: string, input: AlertWebhookInput, tx: Pick<typeof db, "insert"> = db): Promise<void> {
  const values = {
    enabled: input.enabled ?? true,
    url: input.url,
    custom_headers_encrypted: encryptHeaderMap(input.headers),
    extra_payload_fields: input.extraFields ?? {},
    field_selection: input.fieldSelection ?? null,
  };
  await tx
    .insert(alertWebhooks)
    .values({ workspace_id: workspaceId, ...values })
    .onConflictDoUpdate({ target: alertWebhooks.workspace_id, set: values });
}

/** The settings form's save: omitted `headers` keeps the saved ones, for the same server only. */
export async function saveAlertWebhook(workspaceId: string, input: AlertWebhookInput): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(alertWebhooks).where(eq(alertWebhooks.workspace_id, workspaceId)).for("update");
    let { headers } = input;
    if (!headers && row) {
      headers = decryptHeaderMap(row.custom_headers_encrypted, [`ws:${workspaceId}`, "alert_webhooks.custom_headers_encrypted"]);
      assertHeadersFitServer(openStoredText(row.url, [`ws:${workspaceId}`, "alert_webhooks.url"]), input.url, headers);
    }
    await upsertAlertWebhook(workspaceId, { ...input, headers }, tx);
  });
}

/** Remove a workspace's alert webhook config. */
export async function deleteAlertWebhook(workspaceId: string): Promise<void> {
  await db.delete(alertWebhooks).where(eq(alertWebhooks.workspace_id, workspaceId));
}
