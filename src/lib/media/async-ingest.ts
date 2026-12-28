import { randomUUID } from "node:crypto";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { media } from "@/db/schema";
import { addJobTx } from "@/lib/queue/client";
import { getStorage } from "@/lib/storage";
import { defaultProbe } from "./probe";
import { getMedia, registerByUrl } from "./service";
import { errorText, publicErrorText } from "@/lib/redact";
import { cleanFileName, fileNameFromUrl } from "./kinds";

export async function enqueueIngest(url: string, workspaceId: string, fileName?: string) {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${workspaceId + url}, 0))`);
    const existing = await tx.query.media.findFirst({ where: and(
      eq(media.workspace_id, workspaceId), eq(media.source_url, url), eq(media.status, "ingesting"),
    ) });
    if (existing) return existing;
    const id = randomUUID();
    const [row] = await tx.insert(media).values({
      id, workspace_id: workspaceId, checksum: `pending:${id}`, source_url: url,
      storage_key: "", url: "", kind: "", status: "ingesting",
      file_name: cleanFileName(fileName) ?? fileNameFromUrl(url),
    }).returning();
    await addJobTx(tx, "media-ingest", { id, workspaceId }, { jobKey: `media:${id}` });
    return row;
  });
}

export async function processMediaIngest({ id, workspaceId }: { id: string; workspaceId: string }) {
  const row = await getMedia(id, workspaceId);
  if (!row || row.status !== "ingesting" || !row.source_url) return;
  try {
    await registerByUrl(row.source_url, { storage: getStorage(), probe: defaultProbe, handleId: id, fileName: row.file_name }, workspaceId);
  } catch (e) {
    const reason = publicErrorText(e, "Media ingest failed").slice(0, 1000);
    await db.update(media).set({ status: "failed", error: reason })
      .where(and(eq(media.id, id), eq(media.workspace_id, workspaceId), eq(media.status, "ingesting")));
    console.error(`[media-ingest] ${id}: ${sanitizeForLog(errorText(e instanceof Error ? e : reason))}`);
  }
}
