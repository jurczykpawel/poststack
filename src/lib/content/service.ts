import { createHash } from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { TIKTOK_COMMENT_TOO_LONG, repliesPublicly, tiktokRuleReplyTooLong } from "@/lib/platforms/tiktok";
import type { PgColumn } from "drizzle-orm/pg-core";
import { db } from "@/lib/db";
import { autoReplyRules, channels, content as contentTable, posts, deliveries } from "@/db/schema";
import { assertDeliveryChannel, cancelPendingDelivery, rescheduleDelivery, validateDeliveryRequest, EDITABLE_STATUSES, type DbTx, type DeliveryRow } from "@/lib/deliveries/service";
import { assertFirstCommentFits } from "@/lib/deliveries/first-comment";
import { requireFeature } from "@/lib/license/gate";
import { assertImageCover, lockDeliveryMedia } from "@/lib/media/service";
import { POST_OPTIONS, TIKTOK_CONSENT_REQUIRED, preparePublishRequest, postPublishOptions } from "./publish";
import { recordTikTokConsent } from "./tiktok-consent";
import type { AuditActor } from "@/lib/audit";
import { validate } from "@/lib/providers/validate";
import { getProviderForPlatform } from "@/lib/providers";
import type { PublishRequest } from "@/lib/providers/types";
import { parseScheduledAt } from "@/lib/deliveries/schedule";
import { ApiError } from "@/lib/api/response";
import { assertSameRequest } from "@/lib/api/idempotency-key";
import { ruleHasPendingApprovals, RULE_PENDING_APPROVALS_MESSAGE } from "@/lib/rules/pending-approvals";
import { encodeCursor, decodeCursor } from "@/lib/api/pagination";
import { parseSort } from "@/lib/api/sort";
import type { ContentWritable, PostWritable } from "./schemas";

export type ContentRow = typeof contentTable.$inferSelect;
export type PostRow = typeof posts.$inferSelect;

interface ListResult<T> {
  items: T[];
  nextCursor: string | null;
}

const CONTENT_MAP: Record<string, string> = {
  title: "title", contentType: "content_type", script: "script", mediaUrls: "media_urls",
  profile: "profile", status: "status", evergreen: "evergreen", republishInterval: "republish_interval",
  lastPublishedAt: "last_published_at", approvedAt: "approved_at", approvedBy: "approved_by",
  leadMagnet: "lead_magnet", notes: "notes", baseDescription: "base_description",
  baseHashtags: "base_hashtags", ideaSource: "idea_source", language: "language", sourceRef: "source_ref",
};
const CONTENT_DATES = new Set(["lastPublishedAt", "approvedAt"]);

const POST_MAP: Record<string, string> = {
  articleUrl: "article_url",
  contentId: "content_id", platform: "platform", title: "title", description: "description", hashtags: "hashtags",
  ctaType: "cta_type", scheduledDate: "scheduled_date", status: "status", postizId: "postiz_id",
  publishedUrl: "published_url", publishedAt: "published_at", notes: "notes", language: "language",
  mediaUrl: "media_url", videoUrl: "video_url", coverUrl: "cover_url", mediaUrls: "media_urls",
  assetStatus: "asset_status", assetNotes: "asset_notes", sourceRef: "source_ref",
  autoReply: "auto_reply", firstComment: "first_comment", autoStory: "auto_story", autoStoryMode: "auto_story_mode",
  tiktokPublishMode: "tiktok_publish_mode",
  tiktokPrivacyLevel: "tiktok_privacy_level",
  tiktokDisableComment: "tiktok_disable_comment",
  tiktokDisableDuet: "tiktok_disable_duet",
  tiktokDisableStitch: "tiktok_disable_stitch",
  tiktokBrandContentToggle: "tiktok_brand_content_toggle",
  tiktokBrandOrganicToggle: "tiktok_brand_organic_toggle",
  tiktokCoverTimestampMs: "tiktok_cover_timestamp_ms",
  instagramCollaborators: "instagram_collaborators", instagramAltTexts: "instagram_alt_texts", instagramTrialReel: "instagram_trial_reel",
  youtubePrivacy: "youtube_privacy", youtubeTags: "youtube_tags", youtubeCategoryId: "youtube_category_id",
  youtubeMadeForKids: "youtube_made_for_kids", youtubeChapters: "youtube_chapters", youtubeLicense: "youtube_license",
  youtubeEmbeddable: "youtube_embeddable", youtubePublicStatsViewable: "youtube_public_stats_viewable",
  youtubeNotifySubscribers: "youtube_notify_subscribers", youtubeDefaultLanguage: "youtube_default_language",
  youtubeRecordingDate: "youtube_recording_date", youtubeLocalizations: "youtube_localizations", aiDisclosure: "ai_disclosure", aiDisclosureNote: "ai_disclosure_note",
};
const POST_DATES = new Set(["scheduledDate", "publishedAt", "youtubeRecordingDate"]);
// URL fields normalized "" / whitespace → null on write, so a blank never gets stored (which would
// poison the publish media resolver) — APIFIX3.
const POST_BLANK_TO_NULL = new Set(["mediaUrl", "videoUrl", "coverUrl"]);

function mapFields(
  input: Record<string, unknown>,
  map: Record<string, string>,
  dates: Set<string>,
  blankToNull: Set<string> = new Set(),
) {
  const out: Record<string, unknown> = {};
  for (const [camel, col] of Object.entries(map)) {
    let v = input[camel];
    if (v === undefined) continue;
    if (blankToNull.has(camel) && typeof v === "string" && v.trim() === "") v = null;
    out[col] = dates.has(camel) && typeof v === "string" ? new Date(v) : v;
  }
  return out;
}

/** Keyset page on (created_at, id), millisecond-truncated to match the cursor's JS-Date precision. */
function keyset(args: { cursor?: string; sort?: string; createdAt: PgColumn; id: PgColumn }) {
  const dir = parseSort(args.sort, ["created_at"])[0]?.dir ?? "desc";
  const cur = args.cursor ? decodeCursor(args.cursor) : null;
  if (args.cursor && !cur) throw new ApiError("validation_error", "Invalid cursor", 422, [{ path: "cursor", message: "Invalid cursor" }]);
  const ts = sql`date_trunc('milliseconds', ${args.createdAt})`;
  const where: SQL | undefined = cur
    ? dir === "desc"
      ? sql`(${ts}, ${args.id}) < (${cur.createdAt}::timestamptz, ${cur.id}::uuid)`
      : sql`(${ts}, ${args.id}) > (${cur.createdAt}::timestamptz, ${cur.id}::uuid)`
    : undefined;
  const orderBy = dir === "desc" ? [sql`${ts} desc`, desc(args.id)] : [sql`${ts} asc`, asc(args.id)];
  return { where, orderBy };
}

function page<T extends { created_at: Date; id: string }>(rows: T[], limit: number): ListResult<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.created_at.toISOString(), id: last.id }) : null,
  };
}

// ── content (workspace-scoped) ──────────────────────────────────────────────────

// The status the dashboard shows and filters by: a draft follows its posts (delivery state first), any
// other stored value stays. Posts and deliveries are plain SQL, because the relational query builder
// re-aliases every Drizzle column of a filter to the content table.
export const shownStatus = sql<string>`case when content.status = 'draft' then (
  select case
    when bool_or(coalesce(d.status::text, p.status) in ('failed', 'held', 'unknown', 'needs_attention')) then 'needs_attention'
    when bool_or(coalesce(d.status::text, p.status) in ('scheduled', 'sending', 'processing', 'publishing')) then 'scheduled'
    when bool_or(coalesce(d.status::text, p.status) in ('sent', 'published', 'published_external')) then 'published'
    else 'draft'
  end
  from posts p left join deliveries d on d.id = p.delivery_id and d.workspace_id = p.workspace_id
  where p.content_id = content.id and p.workspace_id = content.workspace_id
) else content.status end`;

export async function createContent(input: ContentWritable, workspaceId: string, idempotencyKey?: string, requestHash?: string): Promise<ContentRow> {
  const values = mapFields(input, CONTENT_MAP, CONTENT_DATES) as typeof contentTable.$inferInsert;
  values.workspace_id = workspaceId;
  if (idempotencyKey) Object.assign(values, { idempotency_key: idempotencyKey, idempotency_hash: requestHash });
  // PSA43: DO NOTHING on any unique conflict (idempotency_key OR source_ref, per workspace), then re-select.
  const [row] = await db.insert(contentTable).values(values).onConflictDoNothing().returning();
  if (row) return row;
  if (idempotencyKey) {
    const r = await db.query.content.findFirst({ where: and(eq(contentTable.workspace_id, workspaceId), eq(contentTable.idempotency_key, idempotencyKey)) });
    if (r) {
      assertSameRequest(r.idempotency_hash, requestHash);
      return r;
    }
  }
  if (values.source_ref) {
    const r = await db.query.content.findFirst({ where: and(eq(contentTable.workspace_id, workspaceId), eq(contentTable.source_ref, values.source_ref)) });
    if (r) return r;
  }
  throw new ApiError("conflict", "Content already exists but could not be resolved", 409);
}

export async function listContent(args: {
  workspaceId: string;
  limit: number;
  cursor?: string;
  sort?: string;
  status?: string;
  shownStatus?: string;
  profile?: string;
  contentType?: string;
  q?: string;
}): Promise<ListResult<ContentRow>> {
  const ks = keyset({ cursor: args.cursor, sort: args.sort, createdAt: contentTable.created_at, id: contentTable.id });
  const filters = [
    eq(contentTable.workspace_id, args.workspaceId),
    ks.where,
    args.status ? eq(contentTable.status, args.status) : undefined,
    args.shownStatus ? eq(shownStatus, args.shownStatus) : undefined,
    args.profile ? eq(contentTable.profile, args.profile) : undefined,
    args.contentType ? eq(contentTable.content_type, args.contentType) : undefined,
    args.q ? ilike(contentTable.title, `%${args.q}%`) : undefined,
  ].filter((x): x is NonNullable<typeof x> => x !== undefined);
  const rows = await db.query.content.findMany({ where: and(...filters), orderBy: ks.orderBy, limit: args.limit + 1 });
  return page(rows, args.limit);
}

export async function getContent(id: string, workspaceId: string): Promise<(ContentRow & { posts: PostRow[] }) | undefined> {
  return db.query.content.findFirst({
    where: and(eq(contentTable.id, id), eq(contentTable.workspace_id, workspaceId)),
    with: { posts: { where: eq(posts.workspace_id, workspaceId) } },
  });
}

export async function patchContent(id: string, workspaceId: string, patch: Partial<ContentWritable>): Promise<ContentRow | undefined> {
  const values = mapFields(patch, CONTENT_MAP, CONTENT_DATES);
  const [row] = await db
    .update(contentTable)
    .set({ ...values, updated_at: new Date() })
    .where(and(eq(contentTable.id, id), eq(contentTable.workspace_id, workspaceId)))
    .returning();
  return row;
}

export async function deleteContent(id: string, workspaceId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Reschedule, cancel and delete lock content if needed (NO KEY UPDATE allows FK checks),
    // then affected posts by id, then deliveries. Only upgrade to DELETE after locking the posts.
    const target = and(eq(contentTable.id, id), eq(contentTable.workspace_id, workspaceId));
    const [parent] = await tx.select({ id: contentTable.id }).from(contentTable).where(target).for("no key update");
    if (!parent) return false;
    await tx.select({ id: posts.id }).from(posts)
      .where(and(eq(posts.workspace_id, workspaceId), eq(posts.content_id, id))).orderBy(posts.id).for("update");
    await tx.delete(contentTable).where(target);
    return true;
  });
}

// ── editorial posts (workspace-scoped) ────────────────────────────────────────────

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

async function assertContentWorkspace(contentId: string | null | undefined, workspaceId: string, tx: Executor): Promise<void> {
  if (contentId == null) return;
  const row = await tx.query.content.findFirst({
    where: and(eq(contentTable.id, contentId), eq(contentTable.workspace_id, workspaceId)),
    columns: { id: true },
  });
  if (!row) throw new ApiError("not_found", "Content not found", 404);
}

function assertReplyFits(platform: string, reply: PostWritable["autoReply"]): void {
  if (platform === "tiktok" && reply && repliesPublicly(reply.responseType, { reply_mode: reply.replyMode }) && tiktokRuleReplyTooLong({ comment_reply_text: reply.commentReplyText, text: reply.dmText })) throw new ApiError("invalid_request", TIKTOK_COMMENT_TOO_LONG, 422);
}

export async function assertCollaboratorsLicensed(logins: string[] | null | undefined): Promise<void> {
  if (logins?.length) await requireFeature("instagram_collaborators");
}

export async function createPost(input: PostWritable, workspaceId: string, idempotencyKey?: string, tx: Executor = db, requestHash?: string): Promise<PostRow> {
  await assertContentWorkspace(input.contentId, workspaceId, tx);
  await assertCollaboratorsLicensed(input.instagramCollaborators);
  const values = mapFields(input, POST_MAP, POST_DATES, POST_BLANK_TO_NULL) as typeof posts.$inferInsert;
  values.workspace_id = workspaceId;
  await assertImageCover(tx, workspaceId, values.cover_url);
  assertReplyFits(input.platform, input.autoReply);
  if (idempotencyKey) Object.assign(values, { idempotency_key: idempotencyKey, idempotency_hash: requestHash });
  const [row] = await tx.insert(posts).values(values).onConflictDoNothing().returning();
  if (row) return row;
  if (idempotencyKey) {
    const r = await db.query.posts.findFirst({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.idempotency_key, idempotencyKey)) });
    if (r) {
      assertSameRequest(r.idempotency_hash, requestHash);
      return r;
    }
  }
  if (values.source_ref) {
    const r = await db.query.posts.findFirst({ where: and(eq(posts.workspace_id, workspaceId), eq(posts.source_ref, values.source_ref)) });
    if (r) return r;
  }
  throw new ApiError("conflict", "Post already exists but could not be resolved", 409);
}

export async function listPosts(args: {
  workspaceId: string;
  limit: number;
  cursor?: string;
  sort?: string;
  contentId?: string;
  platform?: string;
  status?: string;
  q?: string;
}): Promise<ListResult<PostRow>> {
  const ks = keyset({ cursor: args.cursor, sort: args.sort, createdAt: posts.created_at, id: posts.id });
  const filters = [
    eq(posts.workspace_id, args.workspaceId),
    ks.where,
    args.contentId ? eq(posts.content_id, args.contentId) : undefined,
    args.platform ? eq(posts.platform, args.platform) : undefined,
    args.status ? eq(posts.status, args.status) : undefined,
    args.q ? ilike(posts.description, `%${args.q}%`) : undefined,
  ].filter((x): x is NonNullable<typeof x> => x !== undefined);
  const rows = await db.query.posts.findMany({ where: and(...filters), orderBy: ks.orderBy, limit: args.limit + 1 });
  return page(rows, args.limit);
}

export async function getPost(id: string, workspaceId: string): Promise<PostRow | undefined> {
  return db.query.posts.findFirst({ where: and(eq(posts.id, id), eq(posts.workspace_id, workspaceId)) });
}

const NOT_PENDING = "Delivery is already publishing or finished; only scheduled, held or failed deliveries can be edited";
export const UPLOAD_STARTED = "The upload to YouTube has already started, so this post cannot be changed. Check your YouTube channel. If the video is not there, cancel the post in Queue and publish it again.";
const TIKTOK_CONSENT = "A TikTok Direct Post needs the creator's consent to a new file or new settings. Cancel the delivery, change the post and publish it again with tiktokConsent.";
const STORY_PUBLISHED = "Part of this Story is already published, so its files cannot be changed.";

function assertContentEditable(delivery: DeliveryRow | undefined): asserts delivery is DeliveryRow {
  if (!delivery || !EDITABLE_STATUSES.includes(delivery.status)) throw new ApiError("conflict", NOT_PENDING, 409);
  // The video may already exist on YouTube; a new upload could create a second one.
  if ((delivery.payload as Record<string, unknown>)._youtubeUploadSession) throw new ApiError("conflict", UPLOAD_STARTED, 409);
}

/** The files a post publishes, whichever of its fields holds them. */
function postFiles(post: PostRow): string {
  const urls = Array.isArray(post.media_urls) ? post.media_urls as unknown[] : [];
  return JSON.stringify([post.video_url || post.media_url || urls[0], urls.length > 1 ? urls : []]);
}

/** A failed delivery keeps the time it failed. */
const editedAt = (delivery: DeliveryRow) => delivery.status === "failed" ? delivery.updated_at : new Date();

/** Locks a post together with every post sharing its delivery, by id: the one order all writers use. */
async function lockPost(id: string, workspaceId: string, tx: DbTx): Promise<PostRow | undefined> {
  const [seen] = await tx.select({ deliveryId: posts.delivery_id }).from(posts)
    .where(and(eq(posts.id, id), eq(posts.workspace_id, workspaceId)));
  if (!seen) return undefined;
  const locked = await tx.select().from(posts)
    .where(and(eq(posts.workspace_id, workspaceId), or(eq(posts.id, id), seen.deliveryId ? eq(posts.delivery_id, seen.deliveryId) : undefined)))
    .orderBy(posts.id).for("update");
  return locked.find((p) => p.id === id.toLowerCase()); // an id may arrive in capitals
}

/** Who is changing the post and whether the creator agreed to the new TikTok submission. */
export interface PatchConsent { actor: AuditActor; tiktokConsent?: boolean }

export const TEXT_CHANGED = "This post changed in the meantime. Your text was not saved.";
export const textMarker = (text: string) => createHash("sha256").update(text).digest("hex");

export function postMarker(post: PostRow, fields: string): string {
  return fields + "." + textMarker(JSON.stringify([
    post.description, post.language, fields.includes("url") && post.article_url,
    fields.includes("collab") && post.instagram_collaborators,
    fields.includes("alt") && post.instagram_alt_texts,
    fields.includes("trial") && post.instagram_trial_reel,
  ]));
}

function checkMarker(seen: string, current: string) {
  if (seen !== current) throw new ApiError("conflict", TEXT_CHANGED, 409);
}

async function patchPostTx(id: string, workspaceId: string, patch: Partial<PostWritable>, tx: DbTx, consent?: PatchConsent, seenText?: string): Promise<PostRow | undefined> {
  const existing = await lockPost(id, workspaceId, tx);
  if (!existing) return undefined;
  if (seenText !== undefined) checkMarker(seenText, postMarker(existing, seenText.split(".")[0]!));
  assertReplyFits(patch.platform ?? existing.platform, patch.autoReply);
  await assertCollaboratorsLicensed(patch.instagramCollaborators);
  if (patch.scheduledDate !== undefined && existing.delivery_id) {
    if (!patch.scheduledDate) throw new ApiError("conflict", "A pending delivery requires a schedule; cancel it to remove the schedule", 409);
    await rescheduleDelivery(existing.delivery_id, workspaceId, patch.scheduledDate, tx);
  }
  const values = mapFields(patch, POST_MAP, POST_DATES, POST_BLANK_TO_NULL);
  await assertImageCover(tx, workspaceId, values.cover_url);
  const editorialOnly = new Set(["scheduledDate", "status", "notes", "assetStatus", "assetNotes", "sourceRef", "publishedUrl", "publishedAt", "postizId"]);
  if (existing.delivery_id && Object.keys(patch).some((key) => !editorialOnly.has(key))) {
    const [delivery] = await tx.select().from(deliveries).where(and(
      eq(deliveries.id, existing.delivery_id), eq(deliveries.workspace_id, workspaceId),
    )).for("update");
    assertContentEditable(delivery);
    await assertDeliveryChannel(delivery.id, workspaceId, tx);
    const updated = { ...existing, ...values } as PostRow;
    const previous = delivery.payload as PublishRequest & { _storyClipHandles?: string[]; _retriedAtAttempt?: number; _publishRetry?: number };
    // A new send after a refusal has its own key; without it the platform would answer for the refused one.
    const { _storyClipHandles, _retriedAtAttempt, _publishRetry } = previous;
    const publishedClips = !!_storyClipHandles?.length;
    const newFiles = postFiles(updated) !== postFiles(existing);
    if (publishedClips && newFiles) throw new ApiError("conflict", STORY_PUBLISHED, 409);
    // Consent to a Direct Post covers its file and settings.
    const reconfirm = updated.platform === "tiktok" && updated.tiktok_publish_mode === "direct"
      && (newFiles || updated.ai_disclosure !== existing.ai_disclosure || JSON.stringify(postPublishOptions(updated)) !== JSON.stringify(postPublishOptions(existing)));
    if (reconfirm && delivery.status === "failed") throw new ApiError("conflict", TIKTOK_CONSENT, 409);
    if (reconfirm && !consent?.tiktokConsent) throw new ApiError("invalid_request", TIKTOK_CONSENT_REQUIRED, 422);
    const mediaChanged = !publishedClips && ["mediaUrl", "videoUrl", "mediaUrls"].some((key) => key in patch);
    let next = 0; // unchanged files keep their own handle, so each one is still checked as its own kind
    const deps = !mediaChanged && previous.media?.[0]
      ? { registerMedia: async () => ({ id: (previous.media[next++] ?? previous.media[0]!).mediaId }) } : undefined;
    const request = await preparePublishRequest(updated, delivery.channel_id, workspaceId, deps, newFiles ? undefined : delivery.format);
    if (!mediaChanged) request.media = previous.media;
    if (updated.platform === "youtube" && request.options?.localizations && !request.options.defaultLanguage) throw new ApiError("invalid_request", "YouTube translations need a default language", 422);
    // What a post can choose comes from the post alone, so a cleared option must not survive.
    const kept = { ...previous.options };
    for (const name of POST_OPTIONS) delete kept[name];
    const payload = { ...request, options: { ...kept, ...request.options }, _storyClipHandles, _retriedAtAttempt, _publishRetry };
    if (patch.articleUrl !== undefined && !updated.article_url) delete payload.options.articleUrl;
    if (patch.coverUrl !== undefined && !updated.cover_url) delete payload.options.coverUrl;
    if (payload.format === "carousel") {
      const channel = await tx.query.channels.findFirst({ where: and(eq(channels.id, delivery.channel_id), eq(channels.workspace_id, workspaceId)) });
      await validateDeliveryRequest(payload, workspaceId, updated.platform, true, channel);
    } else {
      const checked = validate(getProviderForPlatform(updated.platform), payload, { platform: updated.platform });
      if (!checked.ok) throw new ApiError("invalid_request", checked.errors.join("; "), 422);
      if ("firstComment" in patch) await assertFirstCommentFits(updated.platform, payload.firstComment);
    }
    await lockDeliveryMedia(tx, workspaceId, payload.media.map(m => m.mediaId), payload.options.coverUrl);
    await tx.update(deliveries).set({ payload, format: payload.format, updated_at: editedAt(delivery) })
      .where(and(eq(deliveries.id, delivery.id), eq(deliveries.workspace_id, workspaceId)));
    if (reconfirm) await recordTikTokConsent(workspaceId, consent!.actor, "post", existing.id, {
      channelId: delivery.channel_id, postIds: [existing.id], mode: "schedule",
      at: (patch.scheduledDate ? new Date(patch.scheduledDate) : delivery.scheduled_at).toISOString(), settings: postPublishOptions(updated),
    }, payload, tx);
  }
  const [row] = await tx.update(posts).set({ ...values, updated_at: new Date() })
    .where(and(eq(posts.id, id), eq(posts.workspace_id, workspaceId))).returning();
  return row;
}

export async function patchPost(id: string, workspaceId: string, patch: Partial<PostWritable>, consent?: PatchConsent, seenText?: string): Promise<PostRow | undefined> {
  await assertContentWorkspace(patch.contentId, workspaceId, db);
  return db.transaction((tx) => patchPostTx(id, workspaceId, patch, tx, consent, seenText));
}

/** Change what an unsent delivery will publish. A linked editorial post stays the source of its caption. */
export async function editDeliveryText(id: string, workspaceId: string, text: string, seenText?: string): Promise<void> {
  const value = text.trim();
  await db.transaction(async (tx) => {
    const linked = await tx.select({ id: posts.id, description: posts.description }).from(posts)
      .where(and(eq(posts.workspace_id, workspaceId), eq(posts.delivery_id, id))).orderBy(posts.id).for("update");
    const [delivery] = await tx.select().from(deliveries)
      .where(and(eq(deliveries.id, id), eq(deliveries.workspace_id, workspaceId))).for("update");
    if (!delivery) throw new ApiError("not_found", "Delivery not found", 404);
    if (delivery.tiktok_confirmation === "required") throw new ApiError("conflict", "Review the TikTok settings to change this post", 409);
    assertContentEditable(delivery);
    await assertDeliveryChannel(id, workspaceId, tx);
    if (seenText !== undefined) {
      const current = linked.length ? linked[0]!.description : (delivery.payload as PublishRequest).caption;
      checkMarker(seenText, textMarker(current ?? ""));
    }
    if (linked.length) {
      for (const post of linked) await patchPostTx(post.id, workspaceId, { description: value }, tx);
      return;
    }
    const [channel] = await tx.select({ platform: channels.platform }).from(channels)
      .where(and(eq(channels.id, delivery.channel_id), eq(channels.workspace_id, workspaceId)));
    const payload = { ...(delivery.payload as PublishRequest), caption: value || undefined };
    const checked = validate(getProviderForPlatform(channel!.platform), payload, { platform: channel!.platform });
    if (!checked.ok) throw new ApiError("invalid_request", checked.errors.join("; "), 422);
    await tx.update(deliveries).set({ payload, updated_at: editedAt(delivery) })
      .where(and(eq(deliveries.id, id), eq(deliveries.workspace_id, workspaceId)));
  });
}

/** Reschedule the pending cross-platform plan as one operation. */
export async function rescheduleContent(contentId: string, workspaceId: string, scheduledAt: string): Promise<void> {
  parseScheduledAt(scheduledAt);
  await db.transaction(async (tx) => {
    const [parent] = await tx.select({ id: contentTable.id }).from(contentTable)
      // Posts updated elsewhere take a key-share lock on their content, so this one must allow it.
      .where(and(eq(contentTable.id, contentId), eq(contentTable.workspace_id, workspaceId))).for("no key update");
    if (!parent) throw new ApiError("not_found", "Content not found", 404);
    // Posts outside this content that share a delivery move with it, so they are locked in the same order.
    const own = and(eq(posts.content_id, contentId), eq(posts.workspace_id, workspaceId));
    const rows = await tx.select().from(posts)
      .where(and(eq(posts.workspace_id, workspaceId), or(own, inArray(posts.delivery_id, tx.select({ id: posts.delivery_id }).from(posts).where(own)))))
      .orderBy(posts.id).for("update");
    // While waiting for the locks an own post can be deleted, which leaves only the outside ones.
    const linked = rows.filter((p) => p.delivery_id && p.content_id === parent.id);
    if (!linked.length) throw new ApiError("conflict", "Content has no scheduled deliveries", 409);
    for (const post of linked) await patchPostTx(post.id, workspaceId, { scheduledDate: scheduledAt }, tx);
  });
}

/** Locks the post and cancels its delivery, unless another post still uses that delivery. */
async function stopPostDelivery(id: string, workspaceId: string, tx: DbTx): Promise<void> {
  // Same lock order as cancelDelivery: every post of the delivery by id, then the delivery.
  const deliveryId = (await lockPost(id, workspaceId, tx))?.delivery_id;
  if (!deliveryId) return;
  const linked = await tx.select({ id: posts.id }).from(posts)
    .where(and(eq(posts.workspace_id, workspaceId), eq(posts.delivery_id, deliveryId)));
  if (linked.length > 1) return;
  const [delivery] = await tx.select({ status: deliveries.status }).from(deliveries)
    .where(and(eq(deliveries.id, deliveryId), eq(deliveries.workspace_id, workspaceId))).for("update");
  if (delivery?.status === "sending" || delivery?.status === "processing") throw new ApiError("conflict", "This post is being published. Try again when it finishes.", 409);
  await cancelPendingDelivery(deliveryId, workspaceId, tx, true);
}

export async function deletePost(id: string, workspaceId: string): Promise<boolean> {
  return db.transaction((tx) => deletePostTx(id, workspaceId, tx));
}

/** Removes an unconfirmed publication from PostStack: every post sharing it, then the publication itself. */
export async function deleteUnknownPublication(deliveryId: string, workspaceId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const linked = await tx.select({ id: posts.id }).from(posts)
      .where(and(eq(posts.workspace_id, workspaceId), eq(posts.delivery_id, deliveryId))).orderBy(posts.id).for("update");
    const [delivery] = await tx.select({ status: deliveries.status }).from(deliveries)
      .where(and(eq(deliveries.id, deliveryId), eq(deliveries.workspace_id, workspaceId))).for("update");
    if (!delivery) throw new ApiError("not_found", "Delivery not found", 404);
    if (delivery.status !== "unknown") throw new ApiError("conflict", "Only a post with an unconfirmed publication can be deleted here.", 409);
    for (const post of linked) await deletePostTx(post.id, workspaceId, tx);
    await cancelPendingDelivery(deliveryId, workspaceId, tx, true);
  });
}

async function deletePostTx(id: string, workspaceId: string, tx: DbTx): Promise<boolean> {
  // The post's auto-reply blob carries the id of the `comment_keyword` rule provisioned from it
  // (autoreply/provision.ts). Delete that rule with the post so it stops answering comments and
  // does not linger in the rules list. Workspace-scoped on both deletes.
  await stopPostDelivery(id, workspaceId, tx);
  const rows = await tx.delete(posts).where(and(eq(posts.id, id), eq(posts.workspace_id, workspaceId))).returning({ autoReply: posts.auto_reply });
  if (rows.length === 0) return false;
  const ruleId = (rows[0].autoReply as { ruleId?: unknown } | null)?.ruleId;
  if (typeof ruleId === "string") {
    if (await ruleHasPendingApprovals(ruleId, workspaceId, tx)) throw new ApiError("conflict", RULE_PENDING_APPROVALS_MESSAGE, 409);
    await tx.delete(autoReplyRules).where(and(eq(autoReplyRules.id, ruleId), eq(autoReplyRules.workspace_id, workspaceId)));
  }
  return true;
}
