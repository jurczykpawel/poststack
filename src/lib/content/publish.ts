import { parseScheduledAt } from "@/lib/deliveries/schedule";
import { IMAGE_TYPES, VIDEO_TYPES } from "./schemas";
import { and, eq, isNull, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { posts, content as contentTable, channels, deliveries, brands, media } from "@/db/schema";
import { ApiError } from "@/lib/api/response";
import { createDelivery } from "@/lib/deliveries/service";
import { channelMatchesPlatform } from "@/lib/channels/platform-match";
import { enqueueIngest } from "@/lib/media/async-ingest";
import { getMedia } from "@/lib/media/service";
import type { PublishRequest } from "@/lib/providers/types";
import { getProviderForPlatform, providerIdForPlatform, supportsTextOnly } from "@/lib/providers";
import { carouselMaxMessage, photoLimit, photoListError } from "@/lib/providers/validate";
import { disclosureFlag } from "@/lib/ai-disclosure/mapping";
import { appendChapters, type YouTubeChapter } from "@/lib/providers/youtube-chapters";
import { resolveDisclosure, type ResolvedDisclosure } from "@/lib/ai-disclosure/resolve";
import { DOCUMENT_ONE_FILE, documentProblem, PDF_RE, type MediaKind } from "@/lib/media/kinds";
import { resolveAutoStoryMode } from "@/lib/stories/media";
import { recordTikTokConsent } from "./tiktok-consent";
import type { AuditActor } from "@/lib/audit";
import { storySegmentCount } from "@/lib/stories/segments";

/** description + hashtags → a single caption (blank-line separated). */
export function buildCaption(description?: string | null, hashtags?: string | null): string | undefined {
  const parts = [description?.trim(), hashtags?.trim()].filter((s): s is string => !!s);
  return parts.length ? parts.join("\n\n") : undefined;
}

/**
 * AIDISC1: put the in-content disclosure note at the TOP of the caption, on its own line.
 *
 * Leading, not trailing, on purpose. The Commission's Code of Practice wants the label "immediately
 * perceivable without requiring user interaction" and, for text, near the top — and Instagram/TikTok
 * collapse long captions behind a "more" tap, so a note appended after the hashtags is precisely the
 * placement that would NOT be seen. Costs a little polish at the start of a caption; that is the trade
 * this feature exists to make. An operator who wants it elsewhere writes it into the description
 * themselves and sets `ai_disclosure_note` to an empty string to suppress this one.
 *
 * `note` absent → caption returned unchanged (no stray blank line); caption absent → the note stands alone.
 */
export function prependDisclosureNote(caption: string | undefined, note: string | null): string | undefined {
  if (!note) return caption;
  return caption ? `${note}\n\n${caption}` : note;
}

const VIDEO_RE = /\.(mp4|mov|webm|m4v)(\?|$)/i;
const IMAGE_RE = /\.(png|jpe?g|webp|avif)(\?|$)/i;
const GIF_RE = /\.gif(\?|$)/i;

/**
 * Refuses a content type that contradicts the single file (its library kind, else its extension), only
 * where the platform would fail on it: YouTube picks the format of a video itself, and a GIF is left alone.
 */
function assertTypeFitsFile(platform: string, contentType: string | null | undefined, file: { kind: string; mime: string | null } | undefined, url: string): void {
  if (file?.mime === "image/gif" || GIF_RE.test(url)) return;
  const type = (contentType ?? "").trim().toLowerCase();
  if (file?.kind === "document" || PDF_RE.test(url) || type === "document") {
    const problem = documentProblem(platform, type || "document", [file?.kind || (PDF_RE.test(url) ? "document" : "")]);
    if (problem) throw new ApiError("invalid_request", problem, 422);
    return;
  }
  const kind = file?.kind || (VIDEO_RE.test(url) ? "video" : IMAGE_RE.test(url) ? "image" : undefined);
  if (kind === "video" && platform !== "youtube" && type !== "carousel" && IMAGE_TYPES.has(type)) throw new ApiError("invalid_request", 'This is a video. Set contentType to "video" or "reel".', 422);
  if (kind === "image" && VIDEO_TYPES.has(type)) throw new ApiError("invalid_request", 'This is an image. Set contentType to "image".', 422);
}

/** Delivery format: explicit override > content_type > inferred from the media URL. */
export function deriveFormat(opts: { contentType?: string | null; override?: string; mediaUrl: string }): string {
  if (opts.override) return opts.override;
  const ct = (opts.contentType ?? "").trim().toLowerCase();
  if (ct) return ct === "short" ? "reel" : ct;
  return VIDEO_RE.test(opts.mediaUrl) ? "reel" : "image";
}

/** Is the asset a video or an image — from the content type, falling back to the media URL. */
export function mediaKind(contentType: string | null | undefined, mediaUrl: string): MediaKind {
  const ct = (contentType ?? "").trim().toLowerCase();
  if (ct === "document" || (!ct && PDF_RE.test(mediaUrl))) return "document";
  if (IMAGE_TYPES.has(ct)) return "image";
  if (VIDEO_TYPES.has(ct)) return "video";
  return VIDEO_RE.test(mediaUrl) ? "video" : "image";
}

// Each provider names the same intent differently — vertical short video is a "reel" on Meta, a
// "short" on YouTube, a "video" on TikTok/X/Threads/LinkedIn. A single content targets many platforms,
// so the delivery format MUST be resolved per platform. Keyed by publish provider: posts say "x", channels "twitter".
const PROVIDER_FORMAT: Record<string, { video: string; image: string }> = {
  meta: { video: "reel", image: "feed_post" },
  youtube: { video: "video", image: "short" },
  tiktok: { video: "video", image: "image" },
  threads: { video: "video", image: "image" },
  x: { video: "video", image: "image" },
  linkedin: { video: "video", image: "image" },
  discord: { video: "video", image: "image" },
  telegram: { video: "video", image: "image" },
};

/** The provider `format` + media `kind` for an editorial post on `platform`. */
export function resolveFormat(
  platform: string,
  contentType: string | null | undefined,
  mediaUrl: string,
): { format: string; kind: MediaKind } {
  const kind = mediaKind(contentType, mediaUrl);
  const map = PROVIDER_FORMAT[providerIdForPlatform(platform.trim().toLowerCase())];
  const format = kind === "document" ? "document" : contentType === "story" && ["facebook", "instagram"].includes(platform) ? "story" : map ? map[kind] : kind === "video" ? "reel" : "image";
  return { format, kind };
}

/** Every option a post can set through `postPublishOptions` and `disclosureOptions`. */
export const POST_OPTIONS = [
  "collaborators", "altTexts", "trialReel", "aiDisclosed", "aiDisclosure",
  "publishMode", "privacyLevel", "disableComment", "disableDuet", "disableStitch", "brandContentToggle", "brandOrganicToggle", "coverTimestampMs",
  "privacyStatus", "tags", "categoryId", "madeForKids", "license", "embeddable", "publicStatsViewable", "notifySubscribers",
  "defaultLanguage", "recordingDate", "localizations",
];

/**
 * Saved YouTube and TikTok choices contributed to a publish request. Every field is
 * omitted when its source column is null (or, for `youtube_tags`, not an array), so a post with them all
 * null contributes an empty object. Option names
 * are a FIXED CONTRACT the publish providers read.
 */
export function postPublishOptions(post: {
  platform?: string;
  instagram_collaborators?: unknown;
  instagram_alt_texts?: unknown;
  instagram_trial_reel?: string | null;
  tiktok_publish_mode?: string | null;
  tiktok_privacy_level?: string | null;
  tiktok_disable_comment?: boolean | null;
  tiktok_disable_duet?: boolean | null;
  tiktok_disable_stitch?: boolean | null;
  tiktok_brand_content_toggle?: boolean | null;
  tiktok_brand_organic_toggle?: boolean | null;
  tiktok_cover_timestamp_ms?: number | null;
  youtube_privacy: string | null;
  youtube_tags: unknown;
  youtube_category_id: string | null;
  youtube_made_for_kids: boolean | null;
  youtube_license?: string | null;
  youtube_embeddable?: boolean | null;
  youtube_public_stats_viewable?: boolean | null;
  youtube_notify_subscribers?: boolean | null;
  youtube_default_language?: string | null;
  youtube_recording_date?: Date | null;
  youtube_localizations?: unknown;
}): Record<string, unknown> {
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const instagram = post.platform === "instagram";
  return {
    ...(instagram && list(post.instagram_collaborators).length ? { collaborators: post.instagram_collaborators } : {}),
    ...(instagram && list(post.instagram_alt_texts).some(Boolean) ? { altTexts: post.instagram_alt_texts } : {}),
    ...(instagram && post.instagram_trial_reel ? { trialReel: post.instagram_trial_reel } : {}),
    ...(post.tiktok_publish_mode != null ? { publishMode: post.tiktok_publish_mode } : {}),
    ...(post.tiktok_privacy_level != null ? { privacyLevel: post.tiktok_privacy_level } : {}),
    ...(post.tiktok_disable_comment != null ? { disableComment: post.tiktok_disable_comment } : {}),
    ...(post.tiktok_disable_duet != null ? { disableDuet: post.tiktok_disable_duet } : {}),
    ...(post.tiktok_disable_stitch != null ? { disableStitch: post.tiktok_disable_stitch } : {}),
    ...(post.tiktok_brand_content_toggle != null ? { brandContentToggle: post.tiktok_brand_content_toggle } : {}),
    ...(post.tiktok_brand_organic_toggle != null ? { brandOrganicToggle: post.tiktok_brand_organic_toggle } : {}),
    ...(post.tiktok_cover_timestamp_ms != null ? { coverTimestampMs: post.tiktok_cover_timestamp_ms } : {}),
    ...(post.youtube_privacy ? { privacyStatus: post.youtube_privacy } : {}),
    ...(Array.isArray(post.youtube_tags) ? { tags: post.youtube_tags } : {}),
    ...(post.youtube_category_id ? { categoryId: post.youtube_category_id } : {}),
    ...(post.youtube_made_for_kids != null ? { madeForKids: post.youtube_made_for_kids } : {}),
    ...(post.youtube_license ? { license: post.youtube_license } : {}),
    ...(post.youtube_embeddable != null ? { embeddable: post.youtube_embeddable } : {}),
    ...(post.youtube_public_stats_viewable != null ? { publicStatsViewable: post.youtube_public_stats_viewable } : {}),
    ...(post.youtube_notify_subscribers != null ? { notifySubscribers: post.youtube_notify_subscribers } : {}),
    ...(post.youtube_default_language ? { defaultLanguage: post.youtube_default_language } : {}),
    ...(post.youtube_recording_date ? { recordingDate: post.youtube_recording_date.toISOString() } : {}),
    ...(post.youtube_localizations && typeof post.youtube_localizations === "object" ? { localizations: post.youtube_localizations } : {}),
  };
}

/**
 * AIDISC1/2: what a resolved declaration contributes to a publish request.
 *
 *  - `aiDisclosed` — the normalized boolean each provider translates into its own vendor field. Absent
 *    when the platform has no such field, or when nothing was declared.
 *  - `aiDisclosure` — the full resolution (level + note + where each came from), carried so the publish
 *    worker can record the audit trail from the payload it actually sent instead of recomputing it from
 *    the post afterwards. Omitted entirely at level `none`, which keeps a post that declares nothing
 *    byte-identical to the pre-feature request shape.
 */
export function disclosureOptions(platform: string, resolved: ResolvedDisclosure): Record<string, unknown> {
  const aiDisclosed = disclosureFlag(platform, resolved.level);
  return {
    ...(aiDisclosed !== undefined ? { aiDisclosed } : {}),
    ...(resolved.level === "none"
      ? {}
      : {
          aiDisclosure: {
            level: resolved.level,
            levelSource: resolved.levelSource,
            note: resolved.note,
            noteSource: resolved.noteSource,
          },
        }),
  };
}

export interface PublishPostInput {
  postId: string;
  tiktokConsent?: boolean;
  /** `channelId:updatedAt` of what the creator saw when they confirmed. */
  consentSeen?: string;
  actor?: AuditActor;
  channelId: string;
  when: "now" | string; // "now" or an ISO timestamp (future)
  format?: string;
}

export interface PublishPostDeps {
  /** Reuse or queue a media URL → returns its workspace-scoped handle. */
  registerMedia: (url: string, workspaceId: string) => Promise<{ id: string }>;
}

const libraryFile = (url: string, workspaceId: string) => db.query.media.findFirst({ where: and(eq(media.workspace_id, workspaceId),
  eq(media.status, "ready"), or(eq(media.url, url), eq(media.source_url, url))) });

const defaultDeps: PublishPostDeps = {
  registerMedia: async (url, workspaceId) => await libraryFile(url, workspaceId) ?? enqueueIngest(url, workspaceId),
};

function publishConflict(status: string): ApiError {
  const message = status === "scheduled" ? "Post already scheduled"
    : status === "published" ? "Post already published" : "Post already has a delivery";
  return new ApiError("conflict", message, 409);
}

export const TIKTOK_CONSENT_REQUIRED = "TikTok Direct Post requires tiktokConsent: true confirming the creator agreed to send this post and to TikTok Music Usage Confirmation / Branded Content Policy.";
export const TIKTOK_CONSENT_STALE = "This post or its TikTok channel changed. Review the post and confirm again.";
export const consentKey = (channelId: string, post: { updated_at: Date }) => `${channelId}:${post.updated_at.getTime()}`;

export const POST_CHANGED_WHILE_PUBLISHING = "This post changed while it was being published. Check it and publish it again.";

/**
 * Publish (or schedule) an editorial post through the delivery engine, scoped to a workspace. Atomic:
 * locks the editorial post row, guards against double-publish, creates the delivery on the same
 * transaction, and links it back. Remote media handles are committed before the delivery transaction.
 */
export async function publishPost(
  input: PublishPostInput,
  workspaceId: string,
  deps: PublishPostDeps = defaultDeps,
): Promise<{ delivery: typeof deliveries.$inferSelect; post: typeof posts.$inferSelect } & StorySegmentInfo> {
  const post = await db.query.posts.findFirst({
    where: and(eq(posts.id, input.postId), eq(posts.workspace_id, workspaceId)),
  });
  if (!post) throw new ApiError("not_found", "Post not found", 404);
  if (post.delivery_id || post.status === "published") {
    throw publishConflict(post.status);
  }

  const directConsent = input.actor && post.platform === "tiktok" && post.tiktok_publish_mode === "direct";
  if (directConsent && input.tiktokConsent !== true) throw new ApiError("invalid_request", TIKTOK_CONSENT_REQUIRED, 422);
  if (directConsent && input.consentSeen !== undefined && input.consentSeen !== consentKey(input.channelId, post)) throw new ApiError("conflict", TIKTOK_CONSENT_STALE, 409);
  const requestedTime = input.when === "now" ? undefined : parseScheduledAt(input.when);
  const request = await preparePublishRequest(post, input.channelId, workspaceId, deps, input.format);
  const scheduledAt = (requestedTime ?? new Date()).toISOString();


  const delivery = await db.transaction(async (tx) => {
    const [row] = await tx.select({ delivery_id: posts.delivery_id, status: posts.status, updated_at: posts.updated_at }).from(posts)
      .where(and(eq(posts.id, input.postId), eq(posts.workspace_id, workspaceId))).for("update");
    if (!row) throw new ApiError("not_found", "Post not found", 404);
    if (row.delivery_id || row.status === "published") {
      throw publishConflict(row.status);
    }
    // The request above was built from the first read.
    if (row.updated_at.getTime() !== post.updated_at.getTime()) throw new ApiError("conflict", POST_CHANGED_WHILE_PUBLISHING, 409);
    const d = await createDelivery({ channelId: input.channelId, scheduledAt, request, waitForMedia: true }, workspaceId, tx);
    await tx
      .update(posts)
      .set({
        delivery_id: d.id, status: "scheduled", updated_at: new Date(),
        ...(input.when !== "now" && Date.parse(scheduledAt) > Date.now() ? { scheduled_date: new Date(scheduledAt) } : {}),
      })
      .where(and(eq(posts.id, input.postId), eq(posts.workspace_id, workspaceId)));
    if (directConsent) await recordTikTokConsent(workspaceId, input.actor!, "post", post.id, {
      channelId: input.channelId, postIds: [post.id], mode: input.when === "now" ? "now" : "schedule",
      at: input.when === "now" ? null : scheduledAt, settings: postPublishOptions(post),
    }, request, tx);
    return d;
  });

  const updated = await db.query.posts.findFirst({ where: and(eq(posts.id, input.postId), eq(posts.workspace_id, workspaceId)) });
  return { delivery, post: updated!, ...(await storySegmentInfo(request, input.channelId, workspaceId)) };
}

/** The post's own choice, else the channel default; a default never shows a trial reel to followers. */
export function wantsAutoStory(request: PublishRequest, channelDefault: boolean | undefined): boolean {
  return request.autoStory ?? (!request.options?.trialReel && !!channelDefault);
}

export type StorySegmentInfo = { storySegments: number | null; storySegmentsPending: boolean };

/**
 * How many Instagram Stories a Story video (format `story`, or auto-Story in `media` mode) goes out
 * as — over 60 s it is split into consecutive clips. `storySegments` is null when no Instagram Story
 * video is involved or its length is not known yet; `storySegmentsPending` is true while a media URL
 * is still being ingested (the count appears on the post once ingest has measured the video).
 */
export async function storySegmentInfo(request: PublishRequest, channelId: string, workspaceId: string): Promise<StorySegmentInfo> {
  const none = { storySegments: null, storySegmentsPending: false };
  const channel = await db.query.channels.findFirst({ where: and(eq(channels.id, channelId), eq(channels.workspace_id, workspaceId)), columns: { platform: true, default_auto_story: true, default_auto_story_mode: true } });
  const autoStory = wantsAutoStory(request, channel?.default_auto_story) && resolveAutoStoryMode(request.autoStoryMode, channel?.default_auto_story_mode) === "media";
  const first = request.media?.[0];
  if (channel?.platform !== "instagram" || !first || !(request.format === "story" || autoStory)) return none;
  const asset = await getMedia(first.mediaId, workspaceId); // follows the CAS handle once ingest finished
  if (asset?.status === "ingesting") return { storySegments: null, storySegmentsPending: true };
  return asset?.kind === "video" && asset.duration_sec != null ? { storySegments: storySegmentCount(asset.duration_sec), storySegmentsPending: false } : none;
}

export async function preparePublishRequest(
  post: typeof posts.$inferSelect, channelId: string, workspaceId: string,
  deps: PublishPostDeps = defaultDeps, format?: string,
): Promise<PublishRequest> {
  // PSA44: enforce the post↔channel platform match in the service (the raw API can pass any channelId).
  const channel = await db.query.channels.findFirst({
    where: and(eq(channels.id, channelId), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)),
  });
  if (!channel) throw new ApiError("not_found", "Channel not found", 404);
  if (!channelMatchesPlatform(post.platform, channel)) {
    throw new ApiError("invalid_request", "Channel platform does not match the post", 422);
  }

  const urls = Array.isArray(post.media_urls) ? (post.media_urls as unknown[]) : [];
  // Blank-aware: treat "" / whitespace as absent so a legacy row with an empty video_url doesn't win
  // the coalesce and mask a real media_url / media_urls entry (APIFIX3).
  const pickUrl = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
  const mediaUrl = pickUrl(post.video_url) ?? pickUrl(post.media_url) ?? pickUrl(urls[0]);

  const content = post.content_id
    ? await db.query.content.findFirst({ where: and(eq(contentTable.id, post.content_id), eq(contentTable.workspace_id, workspaceId)) })
    : undefined;

  format ??= post.article_url || content?.content_type === "article" ? "article" : undefined;
  if (format === "article" && urls.length > 1) throw new ApiError("invalid_request", "Article allows one thumbnail", 422);

  if (content?.content_type?.trim().toLowerCase() === "document" && urls.length > 1) throw new ApiError("invalid_request", DOCUMENT_ONE_FILE, 422);

  const capabilities = getProviderForPlatform(post.platform).capabilities();
  const carouselCap = capabilities.find((c) => c.format === "carousel");
  const carousel = !!carouselCap && urls.length > 1;
  const photoMax = !format || format === "image" ? photoLimit(capabilities) : 0;
  const photoUrls = photoMax ? urls.map(pickUrl).filter((url): url is string => !!url) : [];
  const photos = photoUrls.length > 1;
  const assertPhotos = (kinds: string[]) => {
    const error = photoListError(photoMax, kinds);
    if (error) throw new ApiError("invalid_request", error, 422);
  };
  const publishUrls = photos ? photoUrls : carousel ? urls.map(value => {
    const url = pickUrl(value);
    if (!url) throw new ApiError("invalid_request", "Carousel media URLs must not be blank", 422);
    return url;
  }) : mediaUrl ? [mediaUrl] : [];
  if (carousel && urls.length > carouselCap.media.max) throw new ApiError("invalid_request", carouselMaxMessage(carouselCap.media), 422);

  // AIDISC2: resolve the declaration down the post → channel → brand cascade. The brand row is only
  // fetched when the channel is actually assigned to one, so the common unbranded case adds no query.
  const brand = channel.brand_key
    ? await db.query.brands.findFirst({
        where: and(eq(brands.workspace_id, workspaceId), eq(brands.key, channel.brand_key)),
      })
    : undefined;
  const disclosure = resolveDisclosure({ post, channel, brand });
  // AIDISC1: the in-content disclosure line (if any) goes into the caption BEFORE the request is built,
  // so it reaches every platform — including the three with no native disclosure field at all, where it
  // is the only disclosure the audience ever sees.
  // YTMETA1: YouTube builds chapters from timestamps in the description, so they are rendered here, before
  // the capability check measures the caption.
  const chapters = post.platform === "youtube" && Array.isArray(post.youtube_chapters) ? (post.youtube_chapters as YouTubeChapter[]) : null;
  const caption = appendChapters(prependDisclosureNote(buildCaption(post.description, post.hashtags), disclosure.note) ?? "", chapters) || undefined;
  // Title for publish targets that require one (YouTube / LinkedIn article): the post's own title
  // wins, else the linked content's (APIFIX4). Blank normalizes to absent.
  const title = [post.title, content?.title].map((t) => t?.trim()).find((t) => !!t);
  const extraOptions = { ...(post.article_url ? { articleUrl: post.article_url } : {}), ...postPublishOptions(post), ...disclosureOptions(post.platform, disclosure) };
  // COMPOSE1: per-post automation overrides. Only set when explicitly chosen on the post — a null
  // column leaves the field absent so the publish-worker falls back to the channel default.
  const overrides = {
    ...(post.first_comment != null ? { firstComment: post.first_comment } : {}),
    ...(post.auto_story != null ? { autoStory: post.auto_story } : {}),
    ...(post.auto_story_mode != null ? { autoStoryMode: post.auto_story_mode } : {}),
  };

  let request: PublishRequest;
  if (publishUrls.length) {
    // Checked before registering, so a refused post leaves no new file. A new file has no kind yet, only its URL.
    if (photos) assertPhotos(await Promise.all(publishUrls.map(async url => (await libraryFile(url, workspaceId))?.kind || mediaKind(null, url))));
    // An explicit format (publish override, or a pending delivery keeping its media) decides by itself.
    if (!format && publishUrls.length === 1) assertTypeFitsFile(post.platform, content?.content_type, await libraryFile(publishUrls[0]!, workspaceId), publishUrls[0]!);
    // Register media BEFORE the tx — createDelivery validates media on a separate connection.
    const media = [];
    for (const url of publishUrls) media.push(await deps.registerMedia(url, workspaceId));
    const resolved = photos ? { format: "image", kind: "image" as const } : resolveFormat(post.platform, content?.content_type, publishUrls[0]!);
    request = {
      format: format ?? (carousel ? "carousel" : resolved.format),
      media: media.map(m => ({ mediaId: m.id })),
      ...(title ? { title } : {}),
      ...(caption ? { caption } : {}),
      options: { ...(post.platform === "youtube" && !format ? { youtubeFormatMode: "auto" } : {}), mediaKind: resolved.kind, ...(post.cover_url ? { coverUrl: post.cover_url } : {}), ...extraOptions },
      ...overrides,
    };
  } else {
    // LIPUB1: no media file. Allowed only when the target provider advertises a text format that needs
    // no media; media-only platforms (IG/YouTube/TikTok) still 422 here. Facebook takes text alone, but
    // a post typed as media has most likely lost its file.
    // The rest of the capability rules (incl. "caption required") are enforced downstream by validate().
    const kind = format || content?.content_type?.trim().toLowerCase() || "text";
    if (!supportsTextOnly(post.platform) || kind === "document" || (post.platform === "facebook" && kind !== "text")) throw new ApiError("invalid_request", "Post has no media to publish", 422);
    request = {
      format: format ?? "text",
      media: [],
      ...(title ? { title } : {}),
      ...(caption ? { caption } : {}),
      options: { ...extraOptions },
      ...overrides,
    };
  }
  if (post.platform === "instagram") await assertInstagramOptions(request, workspaceId, content?.content_type);
  return request;
}

/** Combinations Instagram does not take, refused before anything is sent. */
async function assertInstagramOptions(request: PublishRequest, workspaceId: string, contentType: string | null | undefined): Promise<void> {
  const { collaborators, altTexts, trialReel } = request.options ?? {};
  const refuse = (message: string) => { throw new ApiError("invalid_request", message, 422); };
  if (collaborators && request.format === "story") refuse("A Story cannot have collaborators.");
  if (trialReel && request.format !== "reel") refuse("Only a reel can be a trial reel.");
  if (trialReel && collaborators) refuse("A trial reel cannot have collaborators.");
  for (const [index, text] of ((altTexts ?? []) as (string | null)[]).entries()) {
    if (!text) continue;
    const file = request.media[index];
    const asset = file && await getMedia(file.mediaId, workspaceId);
    // A file still downloading has no kind yet; the content type is then all there is.
    if (!asset || (asset.kind || mediaKind(contentType, "")) !== "image") refuse(`Alt text works only on images: remove it from media ${index + 1}.`);
  }
}
