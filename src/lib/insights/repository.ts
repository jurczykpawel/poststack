import { createHash } from "node:crypto";
import { and, eq, gte, lte, ne, or, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { channels, accountSources, insightConnections, insightObservations, insightPosts } from "@/db/schema";
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api/response";
import { reconcileInsightCredentials } from "./lifecycle";
import { resolveInsightCredential } from "./credentials";
import type { Platform } from "@/db/schema";
import type { ChannelRef, CollectionMode, InsightBatch, InsightMetric, InsightObservation, InsightPost, InsightQuery } from "./types";

const channelNotFound = () => new ApiError("not_found", "Channel not found", 404);

/** Read-only, workspace-scoped channel lookup; never reconciles or contacts the provider. */
export async function findInsightChannel(ref: ChannelRef): Promise<Pick<typeof channels.$inferSelect, "platform" | "platform_id"> | null> {
  const [channel] = await db.select({ platform: channels.platform, platform_id: channels.platform_id })
    .from(channels).where(and(eq(channels.workspace_id, ref.workspaceId), eq(channels.id, ref.channelId), sql`${channels.deleted_at} IS NULL`));
  return channel ?? null;
}

export async function loadInsightContext(ref: ChannelRef): Promise<{ channel: Pick<typeof channels.$inferSelect, "platform" | "platform_id" | "status">; connection: typeof insightConnections.$inferSelect | null }> {
  const [channel] = await db.select({ platform: channels.platform, platform_id: channels.platform_id, status: channels.status })
    .from(channels).where(and(eq(channels.workspace_id, ref.workspaceId), eq(channels.id, ref.channelId), sql`${channels.deleted_at} IS NULL`));
  if (!channel) throw channelNotFound();
  if (channel.platform === "instagram" || channel.platform === "youtube") await reconcileInsightCredentials(ref);
  const [connection] = await db.select().from(insightConnections).where(and(eq(insightConnections.workspace_id, ref.workspaceId), eq(insightConnections.channel_id, ref.channelId)));
  return { channel, connection: connection ?? null };
}

function observation(row: typeof insightObservations.$inferSelect): InsightObservation {
  return { platform: row.platform, metricKey: row.metric_key, level: row.level, subjectKey: row.subject_key,
    grain: row.grain, period: row.period, metricType: row.metric_type,
    windowStart: row.window_start.toISOString(), windowEnd: row.window_end.toISOString(), snapshotDay: row.snapshot_day,
    fetchedAt: row.fetched_at.toISOString(), providerDay: row.provider_day, boundaryBasis: row.boundary_basis,
    value: row.scalar, state: row.response_state, dimensions: row.dimensions, queryParams: row.query_params,
    transport: row.transport, apiVersion: row.api_version, definitionVersion: row.definition_version, coverageBasis: row.coverage_basis };
}

export type PostSort = { metricKey: string | null; after: { value: string | null; subjectKey: string } | null; limit: number; currentReadOnly?: boolean };
export type PostRow = { subject_key: string; kind: InsightPost["kind"]; published_at: string; caption: string | null; permalink: string | null;
  last_seen_at: string; updated_at: string | null; metrics: Record<string, string> | null; sort_value: string | null };

/** One query: the newest stored value of every metric per post, ordered and paged by keyset (`metricKey` null = by publish time). */
export async function readPosts(ref: ChannelRef, platform: Platform, metrics: readonly InsightMetric[], { metricKey, after, limit, currentReadOnly }: PostSort): Promise<PostRow[]> {
  const column = metricKey === null ? sql`published_at` : sql`sort_value`;
  const value = after?.value == null ? null : metricKey === null ? sql`${after.value}::timestamptz` : sql`${after.value}::numeric`;
  const beyond = !after ? sql`true` : value === null ? sql`sort_value IS NULL AND subject_key > ${after.subjectKey}`
    : sql`(${column} < ${value} OR (${column} = ${value} AND subject_key > ${after.subjectKey}) OR ${column} IS NULL)`;
  const result = await db.execute<PostRow>(sql`
    WITH post AS (
      SELECT p.subject_key, p.kind, p.published_at, p.caption, p.permalink, p.last_seen_at, max(o.fetched_at) AS updated_at,
        jsonb_object_agg(m.key, o.scalar::text) FILTER (WHERE o.scalar IS NOT NULL) AS metrics,
        max(o.scalar) FILTER (WHERE m.key = ${metricKey}) AS sort_value
      FROM ${insightPosts} p
      CROSS JOIN (VALUES ${sql.join(metrics.map(m => sql`(${m.key}, ${m.definitionVersion})`), sql`, `)}) m(key, version)
      LEFT JOIN LATERAL (
        SELECT scalar, fetched_at FROM ${insightObservations}
        WHERE workspace_id = ${ref.workspaceId} AND channel_id = ${ref.channelId} AND platform = ${platform} AND level = 'post' AND grain = 'snapshot'
          AND subject_key = p.subject_key AND metric_key = m.key AND definition_version = m.version
          ${currentReadOnly ? sql`AND fetched_at = ${newestRead(ref, "post", sql`p.subject_key`)}` : sql``}
        ORDER BY fetched_at DESC NULLS LAST, id LIMIT 1
      ) o ON true
      WHERE p.workspace_id = ${ref.workspaceId} AND p.channel_id = ${ref.channelId}
      GROUP BY p.workspace_id, p.channel_id, p.subject_key
    )
    SELECT * FROM post WHERE ${beyond} ORDER BY ${column} DESC NULLS LAST, subject_key LIMIT ${limit}`);
  return result.rows;
}

/** When the newest snapshot of one subject was read; all numbers of one read share that time. */
function newestRead(ref: ChannelRef, level: InsightQuery["level"], subject: SQL | string, metric: SQL = sql``): SQL {
  return sql`(SELECT max(n.fetched_at) FROM ${insightObservations} n WHERE n.workspace_id = ${ref.workspaceId} AND n.channel_id = ${ref.channelId}
    AND n.level = ${level} AND n.subject_key = ${subject} AND n.grain = 'snapshot' ${metric})`;
}

/** Both comparison windows are read in one bounded query; lifetime snapshots count from any day, newest only. */
export async function readObservations(ref: ChannelRef, query: InsightQuery, currentReadOnly = false): Promise<InsightObservation[]> {
  const previous = new Date(Date.parse(query.from) - (Date.parse(query.to) - Date.parse(query.from)));
  const rows = await db.select().from(insightObservations).where(and(
    eq(insightObservations.workspace_id, ref.workspaceId), eq(insightObservations.channel_id, ref.channelId),
    inArray(insightObservations.metric_key, [...query.metrics]), eq(insightObservations.level, query.level), eq(insightObservations.subject_key, query.subjectKey),
    or(
      and(ne(insightObservations.grain, "snapshot"), gte(insightObservations.window_start, previous), lte(insightObservations.window_end, new Date(query.to))),
      and(eq(insightObservations.grain, "snapshot"), sql`${insightObservations.fetched_at} = ${newestRead(ref, query.level, query.subjectKey,
        currentReadOnly ? sql`` : sql`AND n.metric_key = ${insightObservations.metric_key}`)}`),
    ),
  ));
  return rows.map(observation);
}

export async function changeCollectionMode(ref: ChannelRef, mode: CollectionMode): Promise<void> {
  await db.transaction(async (tx) => {
    const [channel] = await tx.select().from(channels).where(and(eq(channels.workspace_id, ref.workspaceId), eq(channels.id, ref.channelId), sql`${channels.deleted_at} IS NULL`)).for("update");
    if (!channel) throw channelNotFound();
    await (await import("@/lib/license/gate")).requireFeature("insights");
    if (mode === "off") await tx.update(channels).set({ metadata: sql`${channels.metadata} - 'insight_consent' - 'insight_consent_completion'` }).where(and(eq(channels.workspace_id, ref.workspaceId), eq(channels.id, ref.channelId)));
    await tx.insert(insightConnections).values({ workspace_id: ref.workspaceId, channel_id: ref.channelId, platform: channel.platform, collection_mode: mode,
      reason: mode === "off" ? "collection_off" : "first_sync" })
      .onConflictDoUpdate({ target: [insightConnections.workspace_id, insightConnections.channel_id],
        set: { collection_mode: mode, reason: mode === "off" ? "collection_off" : "first_sync", credential_revision: null,
          access_state: "unknown", access_checked_at: null, claim_token: null, claim_until: null, next_due_at: new Date() },
        setWhere: and(eq(insightConnections.workspace_id, ref.workspaceId), sql`${insightConnections.collection_mode} <> ${mode}`) });
  });
}

function sortedMap(map: Record<string, string>) {
  return Object.fromEntries(Object.entries(map).sort(([a], [b]) => a === b ? 0 : a < b ? -1 : 1));
}

/** Actual observation windows replace the enclosing daily fetch window. */
export function insightQueryKey(o: InsightObservation): string {
  const params = { ...o.queryParams };
  for (const key of ["metric", "metric_type", "period"]) delete params[key];
  if (o.grain === "day") for (const key of ["since", "until", "from", "to"]) delete params[key];
  return createHash("sha256").update(JSON.stringify([
    o.metricKey, o.level, o.subjectKey, o.grain, o.period, o.metricType,
    new Date(o.windowStart).toISOString(), new Date(o.windowEnd).toISOString(),
    sortedMap(params), sortedMap(o.dimensions), o.boundaryBasis,
    o.transport, o.apiVersion, o.definitionVersion, o.coverageBasis,
  ])).digest("hex");
}

export type InsightProgress = Partial<Pick<typeof insightConnections.$inferSelect, "ig_grants" | "fb_grants">> & { checkpoint: typeof insightConnections.$inferSelect["checkpoint"]; next_due_at: Date; access_state?: typeof insightConnections.$inferSelect["access_state"]; access_checked_at?: Date; failure_count?: number; reason?: typeof insightConnections.$inferSelect["reason"] };

export async function upsertInsightBatch(ref: ChannelRef, revision: string, batch: InsightBatch, claimToken?: string, progress?: InsightProgress): Promise<number> {
  return db.transaction(async (tx) => {
    const [initial] = await tx.select({ sourceId: channels.source_id }).from(channels).where(and(eq(channels.workspace_id, ref.workspaceId), eq(channels.id, ref.channelId)));
    if (!initial) return 0;
    if (initial.sourceId) await tx.select({ id: accountSources.id }).from(accountSources).where(and(eq(accountSources.workspace_id, ref.workspaceId), eq(accountSources.id, initial.sourceId))).for("update");
    const [channel] = await tx.select().from(channels).where(and(eq(channels.workspace_id, ref.workspaceId), eq(channels.id, ref.channelId))).for("update");
    if (!channel || channel.deleted_at || channel.status !== "active" || channel.source_id !== initial.sourceId) return 0;
    const [connection] = await tx.select().from(insightConnections).where(and(
      eq(insightConnections.workspace_id, ref.workspaceId), eq(insightConnections.channel_id, ref.channelId),
      claimToken === undefined ? isNull(insightConnections.claim_token) : and(eq(insightConnections.claim_token, claimToken), sql`${insightConnections.claim_until} > now()`),
    )).for("update");
    if (!connection || connection.collection_mode !== "on" || connection.credential_revision !== revision || !connection.transport) return 0;
    if (channel.platform === "instagram" || channel.platform === "youtube") {
      const credential = await resolveInsightCredential(ref, connection.transport, tx);
      if (!credential || credential.revision !== revision) return 0;
    }
    await (await import("@/lib/license/gate")).requireFeature("insights");
    let count = 0;
    let latest: Date | null = null;
    for (const post of batch.posts ?? []) {
      const row = { kind: post.kind, published_at: new Date(post.publishedAt), caption: post.caption, permalink: post.permalink, last_seen_at: new Date() };
      await tx.insert(insightPosts).values({ workspace_id: ref.workspaceId, channel_id: ref.channelId, platform: channel.platform, subject_key: post.subjectKey, ...row })
        .onConflictDoUpdate({ target: [insightPosts.workspace_id, insightPosts.channel_id, insightPosts.subject_key], set: row, setWhere: eq(insightPosts.workspace_id, ref.workspaceId) });
    }
    for (const o of batch.observations) {
      if (o.platform !== channel.platform || o.transport !== connection.transport || o.state !== "available") continue;
      const fetchedAt = new Date(o.fetchedAt);
      const written = await tx.insert(insightObservations).values({
        workspace_id: ref.workspaceId, channel_id: ref.channelId, platform: o.platform, metric_key: o.metricKey,
        level: o.level, subject_key: o.subjectKey, grain: o.grain, period: o.period, metric_type: o.metricType,
        window_start: new Date(o.windowStart), window_end: new Date(o.windowEnd), snapshot_day: o.snapshotDay,
        provider_day: o.providerDay, boundary_basis: o.boundaryBasis, fetched_at: fetchedAt, scalar: o.value,
        response_state: o.state, dimensions: o.dimensions, query_params: o.queryParams, transport: o.transport,
        api_version: o.apiVersion, definition_version: o.definitionVersion, coverage_basis: o.coverageBasis, query_key: insightQueryKey(o),
      }).onConflictDoUpdate({
        target: [insightObservations.workspace_id, insightObservations.channel_id, insightObservations.platform, insightObservations.level, insightObservations.subject_key, insightObservations.metric_key, insightObservations.query_key, insightObservations.snapshot_day],
        set: { scalar: o.value, response_state: o.state, fetched_at: fetchedAt, query_params: o.queryParams },
        setWhere: and(eq(insightObservations.workspace_id, ref.workspaceId), sql`${insightObservations.fetched_at} < ${fetchedAt}`),
      }).returning({ id: insightObservations.id });
      count += written.length;
      if (written.length && (!latest || latest < fetchedAt)) latest = fetchedAt;
    }
    if (latest) await tx.update(insightConnections).set({ access_state: "ready", reason: "none",
      last_success_at: sql`greatest(${insightConnections.last_success_at}, ${latest})`,
    }).where(and(eq(insightConnections.workspace_id, ref.workspaceId), eq(insightConnections.channel_id, ref.channelId), eq(insightConnections.credential_revision, revision), eq(insightConnections.collection_mode, "on")));
    if (progress && claimToken) await tx.update(insightConnections).set(progress).where(and(eq(insightConnections.workspace_id, ref.workspaceId), eq(insightConnections.channel_id, ref.channelId), eq(insightConnections.claim_token, claimToken)));
    return count;
  });
}

export async function pruneInsights(workspaceId: string, now: Date, limit = 1000): Promise<number> {
  if (!Number.isFinite(now.getTime()) || !Number.isInteger(limit) || limit < 1 || limit > 10000) throw new Error("Invalid insights retention request");
  const cutoff = (days: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - days * 86400000).toISOString().slice(0, 10);
  // The batch is picked once: an IN/USING subquery may be re-run by the plan and exceed the limit.
  const result = await db.execute(sql`DELETE FROM ${insightObservations} WHERE workspace_id = ${workspaceId} AND id = ANY(ARRAY(
    SELECT id FROM ${insightObservations} WHERE workspace_id = ${workspaceId} AND (
      (grain IN ('day','snapshot') AND snapshot_day < ${cutoff(400)}::date) OR
      (grain = 'range' AND fetched_at < ${new Date(now.getTime() - 7 * 86400000)}) OR
      (grain = 'audience_window' AND snapshot_day < ${cutoff(90)}::date)
    ) ORDER BY snapshot_day, id LIMIT ${limit} FOR UPDATE SKIP LOCKED
  )) RETURNING id`);
  const posts = await db.execute(sql`WITH batch AS MATERIALIZED (
    SELECT channel_id, subject_key FROM ${insightPosts} WHERE workspace_id = ${workspaceId} AND last_seen_at < ${cutoff(400)}::date
    ORDER BY last_seen_at LIMIT ${limit} FOR UPDATE SKIP LOCKED
  ) DELETE FROM ${insightPosts} p USING batch WHERE p.workspace_id = ${workspaceId} AND p.channel_id = batch.channel_id AND p.subject_key = batch.subject_key
  RETURNING p.subject_key`);
  return result.rows.length + posts.rows.length + await pruneYouTubeInsights(workspaceId, now);
}

/**
 * YouTube channel data leaves 30 days after the last successful read, and after 6 days when access
 * needs a new sign-in or the channel is removed (the daily run makes that at most 7). A single
 * video leaves 30 days after it was last seen.
 */
async function pruneYouTubeInsights(workspaceId: string, now: Date): Promise<number> {
  // An hour of slack: a run starting seconds earlier than the read must not wait another day.
  const readBefore = (days: number) => new Date(now.getTime() - days * 86400000 + 3600000);
  const lapsed = sql`SELECT i.channel_id FROM ${insightConnections} i JOIN ${channels} c ON c.workspace_id = i.workspace_id AND c.id = i.channel_id
    WHERE i.workspace_id = ${workspaceId} AND i.platform = 'youtube' AND (i.last_success_at < ${readBefore(30)}
      OR ((i.access_state = 'needs_reauth' OR c.status = 'needs_reauth' OR c.deleted_at IS NOT NULL) AND i.last_success_at < ${readBefore(6)}))`;
  let removed = 0;
  for (const table of [insightObservations, insightPosts]) {
    removed += (await db.execute(sql`DELETE FROM ${table} WHERE workspace_id = ${workspaceId} AND channel_id IN (${lapsed})`)).rowCount ?? 0;
  }
  // A video the channel no longer lists leaves with its readings, although the channel is still read.
  const unseen = await db.execute(sql`WITH gone AS (
    DELETE FROM ${insightPosts} WHERE workspace_id = ${workspaceId} AND platform = 'youtube' AND last_seen_at < ${readBefore(30)}
    RETURNING channel_id, subject_key
  ), readings AS (
    DELETE FROM ${insightObservations} o USING gone WHERE o.workspace_id = ${workspaceId} AND o.channel_id = gone.channel_id
      AND o.level = 'post' AND o.subject_key = gone.subject_key RETURNING 1
  ) SELECT 1 FROM gone UNION ALL SELECT 1 FROM readings`);
  return removed + unseen.rows.length;
}
