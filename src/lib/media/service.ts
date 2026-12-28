import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/lib/db";
import { channels, media, deliveries, posts, postPreviews, outboundDeliveries } from "@/db/schema";
import { ApiError } from "@/lib/api/response";
import { getProviderForPlatform, isPublishablePlatform } from "@/lib/providers";
import type { Storage } from "@/lib/storage/types";
import { safeFetch, SsrfError } from "./ssrf";
import { casKey, SHA256_HEX } from "./cas";
import { ingestStage, ingestStream } from "./ingest-stream";
import { withIngestSlot } from "./ingest-limit";
import { cleanFileName, fileNameFromUrl, PDF_RE, UNNAMED_DOCUMENT, type MediaKind } from "./kinds";

export interface ProbeResult {
  kind: MediaKind;
  mime?: string;
  width?: number;
  height?: number;
  durationSec?: number;
}
export type Prober = (bytes: Uint8Array, mime: string | undefined, file?: string) => Promise<ProbeResult>;

export type MediaRow = typeof media.$inferSelect;
type MediaTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export function lockBlob(tx: MediaTx, key: string) {
  return tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

async function fillMissingDuration(tx: MediaTx, row: MediaRow, durationSec?: number): Promise<MediaRow> {
  if (row.kind !== "video" || row.duration_sec != null || durationSec == null) return row;
  const [updated] = await tx.update(media).set({ duration_sec: durationSec })
    .where(and(eq(media.id, row.id), eq(media.workspace_id, row.workspace_id), isNull(media.duration_sec)))
    .returning();
  return updated ?? row;
}

const fetchTimeoutMs = (): number => Number(process.env.MEDIA_FETCH_TIMEOUT_MS ?? 3_600_000);

export interface RegisterByUrlDeps {
  storage: Storage;
  probe: Prober;
  resolve?: (host: string) => Promise<string[]>;
  handleId?: string;
  fileName?: string | null;
}

/**
 * Ingest a caller-supplied media URL into content-addressed storage, scoped to a workspace. CAS dedup
 * is PER workspace (checksum unique per workspace_id) so two tenants ingesting identical bytes each
 * get their own row — no cross-tenant leak via a shared content address.
 */
export async function registerByUrl(
  url: string,
  deps: RegisterByUrlDeps,
  workspaceId: string,
): Promise<MediaRow> {
  // Bound concurrent transfers and temporary disk usage.
  return withIngestSlot(async () => {
    // SSRF guard + redirect-safe fetch via the single chokepoint; refusal → 400, not a leaked 500.
    let res: Response;
    try {
      res = await safeFetch(url, { signal: AbortSignal.timeout(fetchTimeoutMs()) }, { resolve: deps.resolve });
    } catch (e) {
      if (e instanceof SsrfError) throw new ApiError("invalid_url", e.message, 400);
      throw new ApiError("ingest_failed", `download: Could not fetch media: ${e instanceof Error ? e.message : "fetch failed"}`, 400);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new ApiError("ingest_failed", `download: Could not fetch media: ${res.status}`, 400);
    }
    const headerMime = res.headers.get("content-type")?.split(";")[0]?.trim();
    return ingestStream(res, deps.storage, async ({ checksum, size, prefix, file, temporary }) => {
      const existing = await db.query.media.findFirst({
        where: and(eq(media.workspace_id, workspaceId), eq(media.checksum, checksum)),
      });
      const probe: ProbeResult = existing?.kind === "video" && existing.duration_sec != null
        ? { kind: existing.kind, mime: existing.mime ?? undefined, width: existing.width ?? undefined,
          height: existing.height ?? undefined, durationSec: existing.duration_sec ?? undefined }
        : await ingestStage("probe", () => deps.probe(prefix, headerMime, file));
      return ingestStage("upload", () => registerKnownMedia(
        { ...probe, checksum, size, mime: probe.mime ?? headerMime, fileName: deps.fileName ?? fileNameFromUrl(url) },
        { storage: deps.storage, temporary, handleId: deps.handleId }, workspaceId,
      ));
    });
  });
}

export async function getMedia(id: string, workspaceId: string): Promise<MediaRow | undefined> {
  const row = await db.query.media.findFirst({
    where: and(eq(media.id, id), eq(media.workspace_id, workspaceId)),
  });
  if (!row?.canonical_id) return row;
  const canonical = await db.query.media.findFirst({
    where: and(eq(media.id, row.canonical_id), eq(media.workspace_id, workspaceId)),
  });
  return canonical ? { ...canonical, id: row.id, created_at: row.created_at, source_url: row.source_url, canonical_id: row.canonical_id } : row;
}

/** The name to show when this media address is a PDF document, else undefined. */
export async function documentName(url: string, workspaceId: string): Promise<string | undefined> {
  const row = await db.query.media.findFirst({ where: and(eq(media.workspace_id, workspaceId), or(eq(media.url, url), eq(media.source_url, url))), columns: { id: true } });
  const asset = row && await getMedia(row.id, workspaceId);
  if (asset?.kind === "document" || (!asset?.kind && PDF_RE.test(url))) return asset?.file_name ?? UNNAMED_DOCUMENT;
}

// ---------------------------------------------------------------------------
// registerKnownMedia — link a content-addressed object by reference (no re-upload)
// ---------------------------------------------------------------------------

export interface KnownMedia {
  checksum: string;
  mime?: string;
  kind: MediaKind;
  size?: number;
  width?: number;
  height?: number;
  durationSec?: number;
  /** Kept from the first registration of these bytes. */
  fileName?: string | null;
}

export interface RegisterKnownDeps {
  storage: Storage;
  /** Temporary object holding bytes the caller just sent or fetched; copied into CAS if the key is missing. */
  temporary?: string;
  handleId?: string;
  /**
   * The object was written into the bucket by an operator-configured, authenticated integration
   * (e.g. the ReelStack webhook), not named by a workspace client.
   */
  trustedSource?: boolean;
}

/**
 * The single decision whether a workspace may link an existing CAS object without sending its bytes.
 * Allowed only when the workspace already has the file in its library, the caller holds the bytes
 * (`temporary`), or a trusted integration wrote the object. Anything else is refused as `not_present`
 * BEFORE the bucket is consulted, so the answer never depends on another workspace's library and a
 * workspace cannot keep someone else's object public after its owner deleted it.
 */
function mayLinkByReference(ownRow: unknown, deps: RegisterKnownDeps): boolean {
  return Boolean(ownRow || deps.temporary || deps.trustedSource);
}

/**
 * Register media that ALREADY lives in the content-addressed bucket, scoped to a workspace. Verifies the
 * object is present via a storage HEAD and links a DB row. Uploads and fetches supply a temporary object
 * to copy into CAS if the key is missing. CAS dedup is PER workspace (checksum unique per workspace_id).
 * Throws ApiError("not_present", …, 422) when the object is absent or may not be linked by reference
 * (see mayLinkByReference), so the caller can fall back to registerByUrl.
 */
export async function registerKnownMedia(
  m: KnownMedia,
  deps: RegisterKnownDeps,
  workspaceId: string,
): Promise<MediaRow> {
  const { storage, temporary, handleId } = deps;
  if (!SHA256_HEX.test(m.checksum)) throw new ApiError("invalid_request", "checksum must be a SHA-256 hex digest", 422);
  const key = casKey(m.checksum, m.mime);
  const byChecksum = and(eq(media.workspace_id, workspaceId), eq(media.checksum, m.checksum));
  const notPresent = () => new ApiError("not_present", `Object ${key} not present in media bucket`, 422);
  if (!mayLinkByReference(await db.query.media.findFirst({ where: byChecksum, columns: { id: true } }), deps)) throw notPresent();
  const register = () => db.transaction(async tx => {
    await lockBlob(tx, key);
    let row = await tx.query.media.findFirst({ where: byChecksum });
    // The library row may have been deleted since the check above.
    if (!mayLinkByReference(row, deps)) return;
    if ((!row || (temporary && key === row.storage_key)) && !(await storage.head(key)).exists) return;
    if (row) {
      row = await fillMissingDuration(tx, row, m.durationSec);
    } else {
      const [inserted] = await tx.insert(media).values({
        workspace_id: workspaceId,
        checksum: m.checksum,
        storage_key: key,
        url: storage.publicUrl(key),
        kind: m.kind,
        mime: m.mime ?? null,
        size: m.size ?? null,
        width: m.width ?? null,
        height: m.height ?? null,
        duration_sec: m.durationSec ?? null,
        file_name: cleanFileName(m.fileName),
        status: "ready",
      }).onConflictDoNothing({ target: [media.workspace_id, media.checksum] }).returning();
      row = inserted ?? (await tx.query.media.findFirst({ where: byChecksum }))!;
    }
    if (handleId) await tx.update(media).set({ canonical_id: row.id, status: "ready", error: null })
      .where(and(eq(media.id, handleId), eq(media.workspace_id, workspaceId), eq(media.status, "ingesting")));
    return row;
  });

  let row = await register();
  // Release the transaction during the copy. DELETE can remove the object before the next HEAD.
  for (let attempt = 0; !row && temporary && attempt < 2; attempt++) {
    await storage.copy(temporary, key, m.mime ?? "application/octet-stream", { sha256: m.checksum });
    row = await register();
  }
  if (row) return row;
  if (!temporary) throw notPresent();
  throw new ApiError("conflict", "Media changed during registration. Retry the upload.", 409);
}

const canonicalMedia = alias(media, "canonical");

/** Library rows behind a cover address, also the one a file was imported from; a library file that is
 *  not a picture is refused. An unknown address or a file still downloading (no kind yet) is accepted. */
export async function assertImageCover(tx: MediaTx | typeof db, workspaceId: string, coverUrl: unknown) {
  if (typeof coverUrl !== "string" || !coverUrl) return [];
  const rows = await tx.select({ id: media.id, own: media.kind, canonical: canonicalMedia.kind }).from(media)
    .leftJoin(canonicalMedia, and(eq(canonicalMedia.id, media.canonical_id), eq(canonicalMedia.workspace_id, workspaceId)))
    .where(and(eq(media.workspace_id, workspaceId), or(eq(media.url, coverUrl), eq(media.source_url, coverUrl))));
  if (rows.some(row => (row.canonical || row.own || "image") !== "image")) throw new ApiError("invalid_request", "The cover must be an image. The library file at this cover URL is not one.", 422);
  return rows;
}

// Keep the media rows stable until the delivery's media IDs have been written to its payload.
export async function lockDeliveryMedia(tx: MediaTx, workspaceId: string, mediaIds: string[], coverUrl?: unknown) {
  const scope = eq(media.workspace_id, workspaceId);
  const covers = await assertImageCover(tx, workspaceId, coverUrl);
  const ids = [...new Set([...mediaIds.map(id => id.toLowerCase()), ...covers.map(row => row.id)])];
  if (!ids.length) return;
  const rows = await tx.select({ id: media.id }).from(media)
    .where(and(scope, inArray(media.id, ids))).orderBy(media.id).for("key share");
  const found = new Set(rows.map(row => row.id));
  const missing = ids.find(id => !found.has(id));
  if (missing) throw new ApiError("invalid_request", `Unknown media: ${missing}`, 422);
}

export function listReadyMedia(workspaceId: string) {
  return db.query.media.findMany({ where: and(eq(media.workspace_id, workspaceId), eq(media.status, "ready"), isNull(media.canonical_id)), orderBy: [desc(media.created_at), desc(media.id)], limit: 100, columns: { id: true, url: true, kind: true, file_name: true } });
}

export async function deleteMedia(requestedId: string, deps: { storage: Storage }, workspaceId: string) {
  const scope = eq(media.workspace_id, workspaceId);
  return db.transaction(async tx => {
    const requested = await tx.query.media.findFirst({ where: and(scope, eq(media.id, requestedId)), columns: { canonical_id: true } });
    if (!requested) throw new ApiError("not_found", "Media not found", 404);
    // An upload id that deduplicated to stored bytes stands for that file in the library.
    const id = requested.canonical_id ?? requestedId;
    const target = and(scope, eq(media.id, id));
    const existing = await tx.query.media.findFirst({ where: target, columns: { storage_key: true } });
    if (!existing) throw new ApiError("not_found", "Media not found", 404);
    if (existing.storage_key) await lockBlob(tx, existing.storage_key);

    const related = await tx.select().from(media)
      .where(and(scope, or(eq(media.id, id), eq(media.canonical_id, id)))).orderBy(media.id).for("update");
    const row = related.find(m => m.id === id);
    if (!row) throw new ApiError("not_found", "Media not found", 404);
    if (row.canonical_id) throw new ApiError("conflict", "Media finished ingesting during deletion. Retry the request.", 409);
    const ids = sql.param(related.map(m => m.id));
    const url = row.url || null;
    const pullUrlFormats = channels.platform.enumValues.filter(isPublishablePlatform).flatMap(platform =>
      getProviderForPlatform(platform).capabilities(platform)
        .filter(cap => cap.mediaIngestion === "pull_url" && cap.media.max > 0)
        .map(cap => sql`(${platform}, ${cap.format})`));
    const blockers = await tx.execute<{ title: string | null; at: Date | string | null; status: string }>(sql`
      with story_keys as (
        select j.key from graphile_worker.jobs j
        where j.task_identifier = 'publish-story' and j.key like 'auto-story:%'
        and (j.locked_at is not null or j.attempts < j.max_attempts)
        union
        select o.delivery_key from ${outboundDeliveries} o
        where o.workspace_id = ${workspaceId} and o.task_name = 'publish-story'
          and o.delivery_key like 'auto-story:%' and o.status in ('held', 'sending')
      ), story_deliveries as materialized (
        select d.id, d.workspace_id, d.scheduled_at, d.status, d.payload
        from story_keys k
        join ${deliveries} d on d.id = substring(k.key from '^auto-story:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$')::uuid
        where d.workspace_id = ${workspaceId} and d.status = 'sent'
      )
      select coalesce(p.title, d.payload->>'title') as title, (d.scheduled_at at time zone 'UTC') as at, d.status from ${deliveries} d
      left join ${posts} p on p.delivery_id = d.id and p.workspace_id = d.workspace_id
      where d.workspace_id = ${workspaceId}
      and (d.status not in ('sent', 'canceled') or (
        d.status = 'sent' and d.sent_at > (now() at time zone 'UTC') - interval '1 hour'
        and exists (select 1 from ${channels} c where c.id = d.channel_id and c.workspace_id = d.workspace_id
          and (c.platform::text, d.format) in (${sql.join(pullUrlFormats, sql`, `)}))
      )) and (
        exists (select 1 from jsonb_array_elements_text(jsonb_path_query_array(d.payload, '$.media[*].mediaId')) item
          where lower(item) = any(${ids}::text[]))
        or d.payload->'options'->>'coverUrl' = ${url}
      )
      union
      select coalesce(p.title, d.payload->>'title'), (d.scheduled_at at time zone 'UTC'), d.status
      from story_deliveries d
      left join ${posts} p on p.delivery_id = d.id and p.workspace_id = d.workspace_id
      where lower(d.payload->'media'->0->>'mediaId') = any(${ids}::text[])
      union
      select p.title, (p.scheduled_date at time zone 'UTC'), 'scheduled' from ${posts} p
      where p.workspace_id = ${workspaceId} and p.delivery_id is null and p.status = 'scheduled'
      and (${url} in (p.media_url, p.video_url, p.cover_url) or p.media_urls ? ${url})
    `);
    if (blockers.rows.length) {
      const names = blockers.rows.map(({ title, at }) => {
        const time = at ? new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC" : null;
        return [title?.trim() || "a post", time].filter(Boolean).join(" · ");
      });
      const statuses = new Set(blockers.rows.map(blocker => blocker.status));
      const message = [`Media is in use by ${names.join(", ")}.`];
      if (["scheduled", "held", "failed"].some(status => statuses.has(status))) message.push("Cancel the post to delete the file.");
      if (statuses.has("unknown")) message.push("Delete the post with an unconfirmed publication to delete the file.");
      if (statuses.has("sending") || statuses.has("processing")) message.push("Wait for publishing to finish before deleting the file.");
      if (statuses.has("sent")) message.push("Wait until one hour after publication and until any automatic Story has finished before deleting the file.");
      throw new ApiError("conflict", message.join(" "), 409);
    }
    if (row.status === "ingesting") throw new ApiError("conflict", "Wait for media ingestion to finish before deleting it.", 409);

    await tx.delete(media).where(target);
    if (!row.storage_key) return;
    // Object ownership spans workspaces. Only this workspace's media rows are removed.
    const refs = await tx.select({ found: sql`1` }).from(media).where(eq(media.storage_key, row.storage_key))
      .unionAll(tx.select({ found: sql`1` }).from(postPreviews).where(or(
        eq(postPreviews.image_url, row.url), eq(postPreviews.image_url, deps.storage.publicUrl(row.storage_key)),
      ))).limit(1);
    if (!refs.length) await deps.storage.delete(row.storage_key);
  });
}
