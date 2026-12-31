// Workspace-scoped channel read/aggregation + mutation service for the unified Channels admin
// section (UNIFY1 Phase 3 Task 1). This is the ONE read/aggregation layer the channels UI calls;
// it WRAPS the existing trunk primitives (upsert, drain, health, rate-limit, providers) rather than
// duplicating their logic, and EVERY function takes `workspaceId` and scopes by it.
//
// PublicChannel is the UI-facing projection of a channel row. It exposes `provider_account_id`
// (= the row's `platform_id`) so the ported PostStack section markup reads naturally; capabilities
// are computed (never stored) via channels/capabilities.
import { viaZernio } from "./capabilities";
import { repairZernioSubscription, unsubscribeZernio } from "./zernio-webhook";
import { and, asc, desc, eq, inArray, isNull, isNotNull, ilike, ne, or } from "drizzle-orm";
import { db, isUniqueViolation } from "@/lib/db";
import { addJobTx } from "@/lib/queue/client";
import { channels, channelRateState, insightConnections, type Platform } from "@/db/schema";
import { getProvider } from "@/lib/platforms/registry";
import type { TelegramProvider } from "@/lib/platforms/telegram";
import { telegramWebhookUrl } from "@/lib/channels/telegram-webhook";
import { messagingTokenAllowsRecovery } from "@/lib/platforms/instagram-login";
import { MetaTokenError, inspectMetaToken } from "@/lib/platforms/meta-token";
import { decryptTokens } from "@/lib/crypto";
import { revokeGoogleToken } from "@/lib/youtube/client";
import { parsePublishTarget, resolvePublishTarget } from "@/lib/providers/telegram";
import { ProviderError, RateLimitedError } from "@/lib/providers/errors";
import { upsertChannels, assertChannelsAllowed, lockChannelAccount } from "@/lib/channels/upsert";
import { markChannelHealthy, markChannelNeedsReauth } from "@/lib/channels/health";
import { checkProviderHealth, isZernioChannel } from "@/lib/channels/health-sweep";
import { reconcileChannelSubscription, isSubscribablePlatform } from "@/lib/channels/subscription-status";
import { messagingConnection, type MessagingConnection } from "@/lib/channels/ig-connection";
import { recordGrantedScopes } from "./granted-scopes";
import { ApiError } from "@/lib/api/response";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { errorText } from "@/lib/redact";
import { firstCommentTooLong } from "@/lib/deliveries/first-comment";

const META_HEALTH_PLATFORMS = new Set(["facebook", "instagram"]);

export type ChannelStatus = "active" | "needs_reauth" | "paused" | "disabled";
const CHANNEL_STATUSES: ChannelStatus[] = ["active", "needs_reauth", "paused", "disabled"];

export type ChannelSort = "recent" | "name" | "status" | "platform";
const CHANNEL_SORTS: ChannelSort[] = ["recent", "name", "status", "platform"];
export function isChannelSort(v: string | undefined): v is ChannelSort {
  return !!v && (CHANNEL_SORTS as string[]).includes(v);
}

/** UI projection of a channel. `provider_account_id` aliases the row's `platform_id`. */
export interface PublicChannel {
  id: string;
  platform: string;
  video_carousel?: "unknown" | "unavailable" | "available";
  provider_account_id: string;
  display_name: string | null;
  username: string | null;
  profile_picture: string | null;
  status: ChannelStatus;
  connection_mode: "oauth" | "manual_token" | "derived";
  brand_key: string | null;
  source_id: string | null;
  token_expires_at: Date | null;
  data_access_expires_at: Date | null;
  needs_reauth_reason: string | null;
  hidden_at: Date | null;
  /** FIRSTCOMMENT1: default first-comment text auto-posted under posts published to this channel. */
  default_first_comment: string | null;
  default_ai_disclosure: "none" | "ai_assisted" | "ai_generated" | null;
  default_ai_disclosure_note: string | null;
  default_auto_story: boolean;
  default_auto_story_mode: "card" | "media";
  /** Telegram: where posts are published (@username or chat id); null = not set. */
  publish_target: string | null;
  metadata: Record<string, unknown> | null;
  created_at: Date;
  /** Gmail-channel ingest filter (raw Gmail query string). NULL = use default "in:inbox". */
  gmail_query: string | null;
  /** Last error recorded against this channel (e.g. token/health failure), or null. */
  last_error: string | null;
  /** IGML3: Instagram-Login messaging token expiry (set only on IG-Login channels), or null. */
  messaging_token_expires_at: Date | null;
  /** Derived IG messaging credential shape (instagram_login / facebook_only); null for non-IG. */
  messaging_connection: MessagingConnection | null;
  /** ADPROMPT3: when true, the inbound pipeline drafts an AI reply to a genuine DM. */
  ai_draft_dm_enabled: boolean;
  /** ADPROMPT3: when true, the inbound pipeline drafts an AI reply to a public comment (a comment
   *  with ONLY this on replies publicly; with ONLY the DM one on, it replies privately instead —
   *  the "comment SŁOWO, get a link on priv" pattern; both on replies both ways). */
  ai_draft_public_enabled: boolean;
  /** ADPROMPT2: per-channel DM-reply prompt override; null inherits the workspace default. */
  ai_draft_prompt_dm: string | null;
  /** ADPROMPT2: per-channel public-comment-reply prompt override; null inherits the workspace default. */
  ai_draft_prompt_public: string | null;
  /** AIDRAFT1: send a high-confidence DM draft without manual approval (advanced). */
  ai_draft_autosend_dm: boolean;
  /** AIDRAFT1: send a high-confidence public-comment draft without manual approval (advanced). */
  ai_draft_autosend_public: boolean;
}

type ChannelRow = typeof channels.$inferSelect;
export function toPublic(r: ChannelRow): PublicChannel {
  return {
    id: r.id,
    platform: r.platform,
    video_carousel: r.video_carousel,
    provider_account_id: r.platform_id,
    display_name: r.display_name,
    username: r.username,
    profile_picture: r.profile_picture,
    status: r.status as ChannelStatus,
    connection_mode: r.connection_mode,
    brand_key: r.brand_key,
    source_id: r.source_id,
    token_expires_at: r.token_expires_at,
    data_access_expires_at: r.data_access_expires_at,
    needs_reauth_reason: r.needs_reauth_reason,
    hidden_at: r.hidden_at,
    default_first_comment: r.default_first_comment,
    default_ai_disclosure: r.default_ai_disclosure,
    default_ai_disclosure_note: r.default_ai_disclosure_note,
    default_auto_story: r.default_auto_story,
    default_auto_story_mode: r.default_auto_story_mode,
    publish_target: r.publish_target,
    metadata: (r.metadata as Record<string, unknown> | null) ?? null,
    created_at: r.created_at,
    gmail_query: r.gmail_query,
    last_error: r.last_error ?? null,
    messaging_token_expires_at: r.messaging_token_expires_at ?? null,
    messaging_connection: messagingConnection({ platform: r.platform, messaging_token_expires_at: r.messaging_token_expires_at ?? null }),
    ai_draft_dm_enabled: r.ai_draft_dm_enabled,
    ai_draft_public_enabled: r.ai_draft_public_enabled,
    ai_draft_prompt_dm: r.ai_draft_prompt_dm,
    ai_draft_prompt_public: r.ai_draft_prompt_public,
    ai_draft_autosend_dm: r.ai_draft_autosend_dm,
    ai_draft_autosend_public: r.ai_draft_autosend_public,
  };
}

export interface ListChannelsArgs {
  workspaceId: string;
  limit?: number;
  platform?: string;
  /** Reserved for Meta subKind filtering; RS stores facebook/instagram as distinct platforms,
   *  so this is accepted for API parity but folded into `platform` when present. */
  subKind?: string;
  status?: ChannelStatus;
  q?: string;
  sort?: ChannelSort;
  sourceId?: string;
  showHidden?: boolean;
}

export interface ListChannelsResult {
  items: PublicChannel[];
  countsByPlatform: Record<string, number>;
  countsByStatus: Record<ChannelStatus, number>;
  hiddenCount: number;
}

const ORDER = {
  recent: desc(channels.created_at),
  name: asc(channels.display_name),
  status: asc(channels.status),
  platform: asc(channels.platform),
} as const;

/**
 * List a workspace's channels with the filters + the counts headers the UI needs. The status/
 * platform counts and hiddenCount are computed over the workspace's NON-deleted channels (ignoring
 * the status/platform/q filters) so the chips always show the full breakdown to filter BY.
 */
export async function listChannels(args: ListChannelsArgs): Promise<ListChannelsResult> {
  const { workspaceId } = args;
  // `subKind` (facebook_page / instagram) maps onto the RS platform column when no explicit platform.
  let platform = args.platform;
  if (!platform && args.subKind === "facebook_page") platform = "facebook";
  if (!platform && args.subKind === "instagram") platform = "instagram";

  const base = [eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)];

  // Counts over all non-deleted channels in the workspace (independent of the row filters).
  const allRows = await db.query.channels.findMany({
    where: and(...base),
    columns: { platform: true, status: true, hidden_at: true },
  });
  const countsByStatus = { active: 0, needs_reauth: 0, paused: 0, disabled: 0 } as Record<ChannelStatus, number>;
  const countsByPlatform: Record<string, number> = {};
  let hiddenCount = 0;
  for (const r of allRows) {
    countsByStatus[r.status as ChannelStatus]++;
    countsByPlatform[r.platform] = (countsByPlatform[r.platform] ?? 0) + 1;
    if (r.hidden_at) hiddenCount++;
  }

  const where = [...base];
  // The "Hidden" chip is a filter like status/platform: showHidden lists ONLY hidden channels;
  // the default list shows only non-hidden ones.
  where.push(args.showHidden ? isNotNull(channels.hidden_at) : isNull(channels.hidden_at));
  if (platform) where.push(eq(channels.platform, platform as Platform));
  if (args.status) where.push(eq(channels.status, args.status));
  if (args.sourceId) where.push(eq(channels.source_id, args.sourceId));
  if (args.q) {
    const like = `%${args.q}%`;
    where.push(or(ilike(channels.display_name, like), ilike(channels.platform_id, like), ilike(channels.username, like))!);
  }

  const sort = args.sort && isChannelSort(args.sort) ? args.sort : "recent";
  const rows = await db.query.channels.findMany({
    where: and(...where),
    orderBy: ORDER[sort],
    limit: args.limit ?? 100,
  });

  return { items: rows.map(toPublic), countsByPlatform, countsByStatus, hiddenCount };
}

/** A single channel by id, scoped to the workspace (non-deleted). */
export async function getChannel(workspaceId: string, id: string): Promise<PublicChannel | undefined> {
  const r = await db.query.channels.findFirst({
    where: and(eq(channels.id, id), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)),
  });
  return r ? toPublic(r) : undefined;
}

/** The channel's rate-limit bucket state (tokens left + last refill), or undefined if untracked. */
export async function getChannelRateState(
  workspaceId: string,
  id: string,
): Promise<{ tokens: number; updatedAt: Date } | undefined> {
  // Scope the bucket lookup through the owning channel so a cross-workspace id can't read it.
  const ch = await db.query.channels.findFirst({
    where: and(eq(channels.id, id), eq(channels.workspace_id, workspaceId)),
    columns: { id: true },
  });
  if (!ch) return undefined;
  const rate = await db.query.channelRateState.findFirst({ where: eq(channelRateState.channel_id, id) });
  return rate ? { tokens: rate.tokens, updatedAt: rate.updated_at } : undefined;
}

// ── mutations (all workspace-scoped) ──────────────────────────────────────────────────────────

/** Resolve a workspace-owned, non-deleted channel id or throw 404 (so mutations never touch another
 *  workspace's row). */
async function ownChannelOr404(workspaceId: string, id: string): Promise<ChannelRow> {
  const r = await db.query.channels.findFirst({
    where: and(eq(channels.id, id), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)),
  });
  if (!r) throw new ApiError("not_found", "Channel not found", 404);
  return r;
}

/** Connect a channel (or several, for Meta) from a pasted long-lived / System User token. */
export async function connectManualToken(
  workspaceId: string,
  input: { platform: string; token: string },
  reconnectPlatformId?: string,
): Promise<{ connected: number }> {
  if (input.platform !== "facebook" && input.platform !== "instagram") {
    throw new ApiError("invalid_request", "Manual token connect supports facebook / instagram", 400);
  }
  const provider = getProvider(input.platform as Platform);
  if (!provider.connectWithToken) {
    throw new ApiError("invalid_request", "Platform does not support manual token connection", 400);
  }
  let accounts;
  try {
    accounts = await provider.connectWithToken(input.token);
  } catch (err) {
    if (err instanceof MetaTokenError) throw new ApiError("invalid_request", err.message, 400);
    throw new ApiError("invalid_request", "Token validation failed — check the token and its permissions", 400);
  }
  if (accounts.length === 0) throw new ApiError("invalid_request", "No pages or accounts are accessible with this token", 400);
  await assertChannelsAllowed(workspaceId, input.platform as Platform, accounts);
  await upsertChannels(workspaceId, input.platform as Platform, accounts, { connectionMode: "manual_token", reconnectPlatformId });
  return { connected: accounts.length };
}

/** Reconnect a manual-token channel by pasting a fresh token (re-validates + re-upserts). */
export async function reconnectManualToken(workspaceId: string, id: string, token: string): Promise<void> {
  const ch = await ownChannelOr404(workspaceId, id);
  if (ch.connection_mode !== "manual_token") {
    throw new ApiError("invalid_request", "This channel does not reconnect via a pasted token", 400);
  }
  await connectManualToken(workspaceId, { platform: ch.platform, token }, ch.platform_id);
}

/** Apply settings or a status change to a channel; shared by the API and the dashboard. */
export async function updateChannel(
  workspaceId: string,
  id: string,
  data: Partial<Pick<typeof channels.$inferInsert, "publish_target" | "display_name" | "status" | "default_auto_story" | "default_auto_story_mode">>,
) {
  const existing = await ownChannelOr404(workspaceId, id);
  try {
    // Apply the change AND, when this resumes the channel (→ active from paused/needs_reauth),
    // enqueue the drain that flushes anything parked while it was off — in ONE transaction (a
    // transactional outbox). A failed enqueue rolls the status flip back, so the next retry
    // still sees a non-active channel and re-drains, rather than stranding held messages behind
    // an already-active channel (same fix as markChannelHealthy).
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .update(channels)
        .set(data)
        // workspace_id alongside the PK keeps the update tenant-scoped.
        .where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)))
        .returning({
          default_auto_story: channels.default_auto_story,
          default_auto_story_mode: channels.default_auto_story_mode,
          publish_target: channels.publish_target,
          id: channels.id,
          platform: channels.platform,
          platform_id: channels.platform_id,
          display_name: channels.display_name,
          username: channels.username,
          profile_picture: channels.profile_picture,
          status: channels.status,
          last_error: channels.last_error,
          last_health_at: channels.last_health_at,
          created_at: channels.created_at,
        });
      if (!row) throw new ApiError("not_found", "Channel not found", 404);
      if (row.status === "active" && existing.status !== "active") {
        await addJobTx(tx, "drain-channel", { channelId: id }, { jobKey: `drain-channel:${id}` });
        // Resuming a PAUSED channel also resumes any drip steps deferred by the pause, at once,
        // instead of waiting for the 30-min poll. Enqueue a single background job (like the
        // drain above) rather than fanning out an enqueue per enrollment inside THIS transaction —
        // a channel can have tens of thousands of active enrollments, which would OOM/lock-timeout
        // the unpause at scale. The worker keyset-pages them. (needs_reauth deferral goes via
        // held/drain, not the pause path, so only `paused` is relevant here.)
        if (existing.status === "paused") {
          await addJobTx(tx, "resume-channel-enrollments", { channelId: id }, { jobKey: `resume-channel:${id}` });
        }
      }
      return row;
    });
  } catch (err) {
    // Reactivating an account that is already active in another workspace hits the
    // active-channel uniqueness index. The DB correctly rejects it (one live channel
    // per account) — surface that as a clean conflict, not a 500.
    if (isUniqueViolation(err)) {
      throw new ApiError("conflict", "This account is already connected and active in another workspace", 409);
    }
    throw err;
  }
}

/** Set a channel's operational status (paused / active / disabled). */
export async function setChannelStatus(workspaceId: string, id: string, status: ChannelStatus): Promise<void> {
  await updateChannel(workspaceId, id, { status });
}

/** Rename a channel (display name only). */
export async function setChannelDisplayName(workspaceId: string, id: string, displayName: string): Promise<void> {
  await ownChannelOr404(workspaceId, id);
  const name = displayName.trim().slice(0, 200);
  await db.update(channels).set({ display_name: name || null }).where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId)));
}

/** FIRSTCOMMENT1: set (or clear) the default first-comment auto-posted under this channel's posts.
 *  Empty / whitespace clears it (NULL = off). Capped to keep within platform comment limits. */
export async function setChannelDefaultFirstComment(workspaceId: string, id: string, text: string): Promise<void> {
  const channel = await ownChannelOr404(workspaceId, id);
  const trimmed = text.trim().slice(0, 2000);
  const tooLong = firstCommentTooLong(channel.platform, trimmed);
  if (tooLong) throw new ApiError("invalid_request", tooLong, 422);
  await db
    .update(channels)
    .set({ default_first_comment: trimmed || null })
    .where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId)));
}

/**
 * AIDISC2: the channel's default AI declaration — the middle layer of the post → channel → brand
 * cascade, for the case where one platform's output genuinely differs from the rest of the brand's.
 * `null` level = this channel adds nothing and the brand's default (if any) applies. A blank note falls
 * back to the built-in wording for the level rather than suppressing the line; suppressing it is a
 * per-post decision.
 */
export async function setChannelDefaultAiDisclosure(
  workspaceId: string,
  id: string,
  level: "none" | "ai_assisted" | "ai_generated" | null,
  note: string,
): Promise<void> {
  await ownChannelOr404(workspaceId, id);
  const trimmed = note.trim().slice(0, 255);
  await db
    .update(channels)
    .set({ default_ai_disclosure: level, default_ai_disclosure_note: trimmed || null })
    .where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId)));
}

/** Telegram: check that the bot may post to `input` and return its stored form; blank/null clears (null). */
export async function resolveChannelPublishTarget(workspaceId: string, id: string, input: string | null): Promise<string | null> {
  const ch = await ownChannelOr404(workspaceId, id);
  if (ch.platform !== "telegram") throw new ApiError("invalid_request", "Only Telegram channels have a publish target", 400);
  if (!input?.trim()) return null;
  try { parsePublishTarget(input); } catch (err) { throw new ApiError("validation_error", (err as Error).message, 422); }
  const blob = decryptTokens(ch.token_encrypted, [`ws:${ch.workspace_id}`, "channels.token_encrypted", ch.platform, ch.platform_id]);
  try { return await resolvePublishTarget(blob.access_token, input); }
  catch (err) {
    if (err instanceof RateLimitedError) {
      const wait = `${err.retryAfterSeconds} second${err.retryAfterSeconds === 1 ? "" : "s"}`;
      throw new ApiError("validation_error", `Telegram is limiting requests. Try again in ${wait}.`, 422);
    }
    if (err instanceof ProviderError && err.kind !== "transient") throw new ApiError("validation_error", err.message, 422);
    throw new ApiError("upstream_unavailable", "Telegram could not be reached — try again", 502);
  }
}

export async function setChannelPublishTarget(workspaceId: string, id: string, input: string | null): Promise<void> {
  const target = await resolveChannelPublishTarget(workspaceId, id, input);
  await db.update(channels).set({ publish_target: target }).where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId)));
}

export async function setChannelDefaultAutoStory(workspaceId: string, id: string, enabled?: boolean, mode?: "card" | "media"): Promise<void> {
  await ownChannelOr404(workspaceId, id);
  await db
    .update(channels)
    .set({ default_auto_story: enabled, default_auto_story_mode: mode })
    .where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId)));
}

/** AIDRAFT1/ADPROMPT2/ADPROMPT3: per-channel AI-draft settings. Workspace-scoped (404 on a foreign
 *  id). `dmEnabled`/`publicEnabled` independently gate each reply surface (replaces the old single
 *  enabled+target pair). A blank prompt override stores NULL (= inherit the matching workspace
 *  default). The two auto-send flags bypass approval. */
export interface AiDraftChannelSettings {
  dmEnabled: boolean;
  publicEnabled: boolean;
  promptDm: string;
  promptPublic: string;
  autosendDm: boolean;
  autosendPublic: boolean;
}
export async function setChannelAiDraftSettings(
  workspaceId: string,
  id: string,
  settings: AiDraftChannelSettings,
): Promise<void> {
  await ownChannelOr404(workspaceId, id);
  await db
    .update(channels)
    .set({
      ai_draft_dm_enabled: settings.dmEnabled,
      ai_draft_public_enabled: settings.publicEnabled,
      ai_draft_prompt_dm: settings.promptDm.trim().slice(0, 4000) || null,
      ai_draft_prompt_public: settings.promptPublic.trim().slice(0, 4000) || null,
      ai_draft_autosend_dm: settings.autosendDm,
      ai_draft_autosend_public: settings.autosendPublic,
    })
    .where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId)));
}

/** Hide / unhide a channel (stays connected, filtered out of the default list). */
export async function setChannelHidden(workspaceId: string, id: string, hidden: boolean): Promise<void> {
  await ownChannelOr404(workspaceId, id);
  await db.update(channels).set({ hidden_at: hidden ? new Date() : null }).where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId)));
}

/**
 * Save the Gmail ingest filter for a Gmail channel; returns null when the channel is not in the workspace
 * (or was deleted). The query is trimmed; an unchanged query is a no-op. A real change on a channel the
 * sweep polls first polls once with the OLD filter (mail of the last minutes is ingested); if that poll
 * fails nothing changes and the save errors (502), so no mail is dropped. Then ingestion restarts from
 * now: cursor = now, seen ids = NULL, so the next poll only marks what already matches as seen instead
 * of backfilling it. A paused channel is reset without polling.
 */
export async function applyGmailQuery(workspaceId: string, id: string, query: string): Promise<{ id: string; gmail_query: string | null } | null> {
  const next = query.trim() || null;
  const own = and(eq(channels.id, id), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at));
  const [row] = await db.select({ id: channels.id, gmail_query: channels.gmail_query, gmail_sync_cursor: channels.gmail_sync_cursor })
    .from(channels).where(own);
  if (!row) return null;
  if ((row.gmail_query || null) === next) return { id: row.id, gmail_query: row.gmail_query || null };
  if (row.gmail_sync_cursor) {
    const { pollEmailChannel, pollableEmailChannel } = await import("@/lib/email/poll");
    const [pollable] = await db.select({ id: channels.id }).from(channels).where(and(own, pollableEmailChannel()));
    if (pollable) {
      try {
        await pollEmailChannel(id);
      } catch (err) {
        console.error(`[gmail-filter] last poll with the old filter failed for channel ${id}: ${sanitizeForLog(errorText(err))}`);
        throw new ApiError("bad_gateway", "Gmail did not answer; the filter was not changed. Try again.", 502);
      }
    }
  }
  const [updated] = await db.update(channels)
    .set({ gmail_query: next, gmail_sync_cursor: String(Date.now()), gmail_seen_ids: null })
    .where(own)
    .returning({ id: channels.id, gmail_query: channels.gmail_query });
  return updated ?? null;
}

/** Dashboard wrapper: 404 when the channel is not in the workspace. */
export async function setChannelGmailQuery(workspaceId: string, id: string, query: string): Promise<void> {
  if (!(await applyGmailQuery(workspaceId, id, query))) throw new ApiError("not_found", "Channel not found", 404);
}

/** Disconnect a channel while retaining its history. */
export async function deleteChannel(workspaceId: string, id: string): Promise<void> {
  const removed = await db.transaction(async (tx) => {
    const [previous] = await tx.select({ platform: channels.platform, platform_id: channels.platform_id, token_encrypted: channels.token_encrypted, google_account_id: channels.google_account_id, metadata: channels.metadata })
      .from(channels).where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at))).for("update");
    const [removed] = await tx.update(channels).set({
      deleted_at: new Date(), status: "disabled", token_encrypted: "", google_account_id: null,
      token_expires_at: null, messaging_token_expires_at: null, data_access_expires_at: null,
    }).where(and(eq(channels.id, id), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)))
      .returning({ id: channels.id });
    if (!removed) throw new ApiError("not_found", "Channel not found", 404);
    await tx.update(insightConnections).set({
      collection_mode: "off", reason: "collection_off", claim_token: null, claim_until: null,
    }).where(and(eq(insightConnections.channel_id, id), eq(insightConnections.workspace_id, workspaceId)));
    return previous;
  });
  if (removed.platform === "tiktok" && viaZernio(removed.metadata)) await unsubscribeZernio(workspaceId, removed);
  if (removed.platform === "telegram") await removeTelegramWebhook(workspaceId, id, removed);
  if (removed.platform === "youtube") await revokeGoogleAccess(workspaceId, id, removed);
}

/**
 * Google revokes access for the whole account. Keep it if the same YouTube channel or Google account
 * remains connected, or if the removed channel or any live YouTube or Gmail channel on the instance
 * has an unknown Google account. Revocation is best effort and never blocks removal.
 */
async function revokeGoogleAccess(workspaceId: string, id: string, channel: { platform_id: string; token_encrypted: string; google_account_id: string | null }) {
  const account = channel.google_account_id;
  if (!account) {
    console.log(`Kept the Google access of removed channel ${id}: its Google account is unknown`);
    return;
  }
  let token = "";
  try {
    token = String(decryptTokens(channel.token_encrypted, [`ws:${workspaceId}`, "channels.token_encrypted", "youtube", channel.platform_id]).refresh_token ?? "");
    if (!token) return;
    // Held until Google answers: a connection of this account waits, then finds its token withdrawn.
    await db.transaction(async (tx) => {
      await lockChannelAccount(tx, "youtube", channel.platform_id, account);
      const inUse = await tx.query.channels.findFirst({
        where: and(isNull(channels.deleted_at), or(
          and(eq(channels.platform, "youtube"), eq(channels.platform_id, channel.platform_id)),
          eq(channels.google_account_id, account),
          and(inArray(channels.platform, ["youtube", "gmail"]), or(isNull(channels.google_account_id), eq(channels.google_account_id, ""))),
        )),
        columns: { platform: true, platform_id: true, google_account_id: true },
      });
      if (inUse) {
        const reason = inUse.platform === "youtube" && inUse.platform_id === channel.platform_id ? "the same YouTube channel is still connected"
          : inUse.google_account_id === account ? "the same Google account is still connected"
          : "a connected channel’s Google account is unknown";
        console.log(`Kept the Google access of removed channel ${id}: ${reason}`);
        return;
      }
      await revokeGoogleToken(token);
    });
  } catch (error) {
    const message = errorText(error).replaceAll(token || "\0", "[token]");
    console.warn(`Could not revoke the Google access of removed channel ${id}: ${sanitizeForLog(message)}`);
  }
}

/**
 * A Telegram bot keeps POSTing updates to the last webhook it was given, so a removed channel would keep
 * sending customer messages here. The webhook is removed only while it points at this instance: the bot
 * may have been connected to another one since. Best effort: a Telegram error is logged and never blocks
 * the removal.
 */
async function removeTelegramWebhook(workspaceId: string, id: string, channel: { platform_id: string; token_encrypted: string }) {
  let token = "";
  try {
    token = decryptTokens(channel.token_encrypted, [`ws:${workspaceId}`, "channels.token_encrypted", "telegram", channel.platform_id]).access_token;
    if (!token) return;
    // The bot may have been connected again (in any workspace) since: its webhook is in use then.
    const reconnected = await db.query.channels.findFirst({
      where: and(eq(channels.platform, "telegram"), eq(channels.platform_id, channel.platform_id), isNull(channels.deleted_at), ne(channels.status, "disabled")),
      columns: { id: true },
    });
    if (reconnected) return;
    const provider = getProvider("telegram") as TelegramProvider;
    if (await provider.getWebhookUrl(token) !== telegramWebhookUrl()) {
      console.warn(`Kept the Telegram webhook of removed channel ${id}: it does not point at this instance`);
      return;
    }
    await provider.deleteWebhook(token);
  } catch (error) {
    const message = errorText(error).replaceAll(token || "\0", "[token]");
    console.warn(`Could not remove the Telegram webhook of removed channel ${id}: ${message}`);
  }
}

/**
 * Run an on-demand health check for a channel: validate the stored Meta token via debug_token and
 * flip the channel healthy / needs_reauth on a CONFIRMED bad token. A transient/inconclusive result
 * (network hiccup, no app creds) leaves the channel as-is — never flips a healthy channel down.
 * Threads, LinkedIn and Discord use their provider health checks. Returns the resulting status.
 * Mirrors `sweepChannelHealth`, scoped to one workspace-owned channel.
 */
export async function runHealthCheck(workspaceId: string, id: string): Promise<ChannelStatus> {
  const ch = await ownChannelOr404(workspaceId, id);
  const currentStatus = async () => (await ownChannelOr404(workspaceId, id)).status;
  if (ch.status === "paused" || ch.status === "disabled") return ch.status;
  if (["threads", "linkedin", "discord"].includes(ch.platform) || isZernioChannel(ch)) {
    const reason = await checkProviderHealth(ch);
    if (reason === null) return currentStatus();
    if (reason) {
      if (await markChannelNeedsReauth(id, reason, undefined, ch.token_encrypted) === false) return currentStatus();
      return "needs_reauth";
    }
  } else if (ch.status !== "active" && !META_HEALTH_PLATFORMS.has(ch.platform)) {
    return ch.status;
  }
  if (!META_HEALTH_PLATFORMS.has(ch.platform)) {
    if (await markChannelHealthy(id, undefined, undefined, ch.token_encrypted, ch.status) === false) return currentStatus();
    if (isZernioChannel(ch)) await repairZernioSubscription(ch);
    return "active";
  }
  try {
    const blob = decryptTokens(ch.token_encrypted, [`ws:${ch.workspace_id}`, "channels.token_encrypted", ch.platform, ch.platform_id]);
    const token = blob.access_token;
    // Instagram Login alone has no Facebook token to inspect.
    const info = token ? await inspectMetaToken(token) : null;
    if (!info?.isValid && ch.status !== "active") return currentStatus();
    if (!await messagingTokenAllowsRecovery(ch, blob.messaging_token)) return currentStatus();
    if (token) await recordGrantedScopes(id, info?.scopes, workspaceId, ch.token_encrypted).catch(() => {});
    if (await markChannelHealthy(id, undefined, undefined, ch.token_encrypted, ch.status) === false) return currentStatus();
    // WEBHOOKSUB1: keep the inbound subscription auto-configured to the complete field set on every
    // healthy check, so a self-hosted instance never silently drifts to a partial subscription.
    if (isSubscribablePlatform(ch.platform)) {
      await reconcileChannelSubscription(workspaceId, id).catch(() => {});
    }
    return currentStatus();
  } catch (err) {
    if (err instanceof MetaTokenError) {
      if (await markChannelNeedsReauth(id, err.message, undefined, ch.token_encrypted) === false) return currentStatus();
      return "needs_reauth";
    }
    // Transient / decrypt error → don't flip; report the current status.
    return currentStatus();
  }
}

export { CHANNEL_STATUSES, CHANNEL_SORTS };
