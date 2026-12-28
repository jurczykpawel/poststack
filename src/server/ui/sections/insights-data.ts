import { INSIGHT_RANGES, providerToday, shiftInsightDay } from "@/lib/insights/calendar";
export { INSIGHT_RANGES } from "@/lib/insights/calendar";
import { and, asc, eq, isNull } from "drizzle-orm";
import { channels, platform as platformEnum, type Platform } from "@/db/schema";
import { ApiError } from "@/lib/api/response";
import { db } from "@/lib/db";
import { getInsightsConnector } from "@/lib/insights/catalog";
import { readAccountReport, readPostReport, type AccountReport, type PostReport } from "@/lib/insights/service";
import type { ChannelRef } from "@/lib/insights/types";
import { hasFeature } from "@/lib/license/gate";
import { PLATFORM_LABELS } from "../components/platform";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type InsightRange = (typeof INSIGHT_RANGES)[number];

export type InsightChannelOption = { id: string; platform: Platform; label: string; brandKey: string | null; connection_mode: typeof channels.$inferSelect.connection_mode };
/** Normalized URL state of the screen: everything the page needs is in the query string. */
export type InsightsQuery = { brand: string; channel: string; range: InsightRange; metric: string; view: "" | "posts"; sort: string; cursor: string };
const QUERY_KEYS = ["brand", "channel", "range", "metric", "view", "sort", "cursor"] as const;

export function readInsightsQuery(params: URLSearchParams): InsightsQuery {
  const clip = (name: string, max: number) => (params.get(name) ?? "").trim().slice(0, max);
  const channel = clip("channel", 36);
  return {
    brand: clip("brand", 64),
    channel: UUID_RE.test(channel) ? channel : channel ? "invalid" : "",
    range: params.get("range") === "30" ? 30 : 7,
    metric: clip("metric", 128),
    view: params.get("view") === "posts" ? "posts" : "",
    sort: clip("sort", 128),
    // One past the service's limit, so an oversized cursor stays invalid instead of being cut to a shorter one.
    cursor: clip("cursor", 1025),
  };
}

/** Query string for the screen; empty values are left out so URLs stay short. */
export function insightsHref(q: Partial<InsightsQuery>, path = "/insights"): string {
  const params = new URLSearchParams();
  for (const key of QUERY_KEYS) {
    const value = q[key];
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}

/** Labels of every platform with an insights connector, for the "connect a channel" state. */
export function insightPlatforms(): string[] {
  return platformEnum.enumValues.filter((p) => getInsightsConnector(p)).map((p) => PLATFORM_LABELS[p] ?? p);
}

/** Workspace channels whose platform has the insights capability, regardless of current access. */
async function insightChannels(workspaceId: string): Promise<InsightChannelOption[]> {
  const rows = await db.select({ id: channels.id, platform: channels.platform, display_name: channels.display_name, username: channels.username, platform_id: channels.platform_id, brand_key: channels.brand_key, connection_mode: channels.connection_mode })
    .from(channels).where(and(eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at))).orderBy(asc(channels.created_at), asc(channels.id));
  return rows.map((r) => ({
    id: r.id, platform: r.platform, brandKey: r.brand_key, connection_mode: r.connection_mode,
    label: `${PLATFORM_LABELS[r.platform] ?? r.platform} · ${r.display_name ?? r.username ?? r.platform_id}`,
  }));
}

/** A sort or cursor the list cannot use opens the default first page instead of an error. */
async function loadPosts(ref: ChannelRef, { sort, cursor }: InsightsQuery): Promise<{ report: PostReport; cursor: string }> {
  try {
    return { report: await readPostReport(ref, { sort: sort || undefined, cursor: cursor || undefined }), cursor };
  } catch (e) {
    if (e instanceof ApiError && e.status === 400) return { report: await readPostReport(ref), cursor: "" };
    throw e;
  }
}

/**
 * Everything the account screen renders. A requested channel outside the (brand-filtered) list is
 * reported as missing (`selected: null`), never silently swapped for the first channel. Reads only
 * the local database; the provider is never contacted while rendering.
 */
export async function loadInsightsPage(workspaceId: string, params: URLSearchParams): Promise<{
  channels: InsightChannelOption[]; selected: ChannelRef | null; report: AccountReport | null; query: InsightsQuery;
  hasUnsupported: boolean; unsupported?: Platform; hasPosts: boolean; posts: PostReport | null;
  /** Same-length period ending one day earlier; read only when a unique total is still missing. */
  earlier: AccountReport | null;
}> {
  const query = readInsightsQuery(params);
  const all = await insightChannels(workspaceId);
  const scoped = query.brand ? all.filter((c) => c.brandKey === query.brand) : all;
  const options = scoped.filter((c) => getInsightsConnector(c.platform));
  const hasUnsupported = options.length < scoped.length;
  const chosen = query.channel ? options.find((c) => c.id === query.channel) : options[0];
  const selected = chosen ? { workspaceId, channelId: chosen.id } : null;
  if (!chosen || !selected || !(await hasFeature("insights"))) return { hasUnsupported, unsupported: !chosen ? scoped.find((c) => c.id === query.channel)?.platform : undefined, channels: options, selected, report: null, query, hasPosts: false, posts: null, earlier: null };
  const connector = getInsightsConnector(chosen.platform);
  const hasPosts = !!connector?.posts;
  const view = hasPosts ? query.view : "";
  const to = providerToday(connector?.dayTimeZone);
  const report = await readAccountReport(selected, { from: shiftInsightDay(to, -query.range), to });
  const posts = view === "posts" ? await loadPosts(selected, query) : null;
  const pending = !posts && report.summary.some((s) => s.aggregation === "unique_range" && s.value === null);
  const earlier = pending ? await readAccountReport(selected, { from: shiftInsightDay(to, -query.range - 1), to: shiftInsightDay(to, -1) }) : null;
  return { hasUnsupported, channels: options, selected, report, query: { ...query, view, cursor: posts?.cursor ?? "" }, hasPosts, posts: posts?.report ?? null, earlier };
}
