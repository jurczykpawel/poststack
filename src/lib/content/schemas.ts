import { z } from "zod";
import { LIMITS } from "@/lib/api/limits";
import { EDITORIAL_PLATFORMS } from "@/lib/brands/platforms";
import { youtubeChaptersSchema } from "@/lib/providers/youtube-chapters";

const iso = z.string().refine((s) => !Number.isNaN(Date.parse(s)), "invalid ISO datetime");
export const publishTimestamp = z.iso.datetime({
  offset: true,
  error: (issue) => issue.input === undefined ? "A date and time are required." : "Use an ISO 8601 date and time with Z or a UTC offset.",
});
export const MEDIA_URL_MSG = "Media URL must be an http(s) address.";
export const mediaUrlInput = z.string().trim().max(LIMITS.url)
  .refine((value) => /^https?:\/\//i.test(value) && !value.includes("\u0000"), MEDIA_URL_MSG)
  .pipe(z.url({ protocol: /^https?$/, error: MEDIA_URL_MSG }));
const urls = z.array(mediaUrlInput).max(LIMITS.arrayLen).optional();

// A single-URL field that is nullable so a PATCH can clear it (send null). Empty/whitespace strings
// are normalized to null at the service layer (mapFields) so a URL column is never stored as "",
// which would otherwise poison the publish media resolver.
const optionalUrl = z.string().max(LIMITS.url).nullish();

// YTMETA1: BCP-47-ish language tag as YouTube accepts it ("pl", "en-US", "zh-Hans").
const languageTag = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "invalid language tag");
const youtubeLocalizations = z
  .record(languageTag, z.object({ title: z.string().trim().min(1).max(100), description: z.string().max(5000).optional() }))
  .refine((l) => Object.keys(l).length <= 50, "at most 50 localizations");

// Instagram logins as Meta takes them: lower case, no leading "@".
const instagramUsername = z.string().max(LIMITS.line)
  .transform((value) => value.trim().replace(/^@/, "").toLowerCase())
  .pipe(z.string().regex(/^[a-z0-9._]{1,30}$/, "Enter an Instagram username: letters, digits, dots and underscores."));
/** Instagram counts whole characters, so an emoji is one; a browser `maxlength` counts it as two. */
export const INSTAGRAM_ALT_TEXT_MAX = 1000;
const instagramCollaborators = z.array(instagramUsername).max(LIMITS.arrayLen)
  .transform((names) => [...new Set(names)])
  .refine((names) => names.length <= 3, "Instagram takes at most 3 collaborators.");

// Content types the publish code understands. Matched ignoring case and surrounding spaces, stored as sent;
// a blank value means "infer from the media". Reading a row never validates it.
export const VIDEO_TYPES = new Set(["video", "reel", "short"]);
export const IMAGE_TYPES = new Set(["image", "photo", "post", "feed_post", "carousel"]);
const SUPPORTED_TYPES = [...VIDEO_TYPES, ...IMAGE_TYPES, "story", "article", "text", "document"];
const supportedTypes = `Supported content types: ${SUPPORTED_TYPES.join(", ")}.`;
const contentType = z.string().max(LIMITS.line)
  .refine((value) => ["", ...SUPPORTED_TYPES].includes(value.trim().toLowerCase()), `Unknown content type. ${supportedTypes}`)
  .meta({ description: `${supportedTypes} Case-insensitive. Publishing a single file is refused (422) when the type contradicts it, e.g. a video sent as post (YouTube accepts that and picks the format; GIFs are not checked).` });

// Other open-set string fields stay free text (doctrine §1) — validated structurally, not as closed enums,
// so values imported from NocoDB are never rejected. Inbound JSON is camelCase.

// PSA8: only client-writable editorial fields are accepted from the public v1 body. System-managed
// lifecycle/provenance — status, approvedAt/approvedBy, lastPublishedAt, published*, postizId,
// assetStatus — is set by the engine/importer (service + direct insert), NOT mass-assignable here,
// so the approval/publish audit trail can't be forged. zod strips any such keys a client sends.
export const contentCreate = z.object({
  title: z.string().trim().min(1).max(LIMITS.name),
  contentType: contentType.optional(),
  script: z.string().max(LIMITS.text).optional(),
  mediaUrls: urls,
  profile: z.string().max(LIMITS.line).optional(),
  evergreen: z.boolean().optional(),
  republishInterval: z.string().max(LIMITS.line).optional(),
  leadMagnet: z.string().max(LIMITS.line).optional(),
  notes: z.string().max(LIMITS.text).optional(),
  baseDescription: z.string().max(LIMITS.text).optional(),
  baseHashtags: z.string().max(LIMITS.hashtags).optional(),
  ideaSource: z.string().max(LIMITS.line).optional(),
  language: z.string().max(LIMITS.line).optional(),
  sourceRef: z.string().max(LIMITS.ref).optional(),
});
export const contentPatch = contentCreate.partial();

// UNIFY P2.2: the user-writable auto-reply attached to a post (system-managed `ruleId`/`status` are
// stamped by the publish loop-back, never accepted here — PSA8 mass-assignment guard).
// SEQTRIGGER1: the comment trigger can either send a DM (`responseType: "text"`, the default) or
// enroll the commenter into a drip sequence (`responseType: "sequence"` + `sequenceId`).
export const autoReplyInput = z
  .object({
    keywords: z
      .array(z.object({ value: z.string().min(1).max(100), matchType: z.enum(["exact", "contains", "starts_with"]).default("contains") }))
      .min(1)
      .max(100),
    responseType: z.enum(["text", "sequence"]).default("text"),
    dmText: z.string().min(1).max(2000).optional(),
    sequenceId: z.string().uuid().optional(),
    commentReplyText: z.string().min(1).max(2000).optional(),
    replyMode: z.enum(["dm", "comment", "both"]).default("dm"),
    cooldownSeconds: z.number().int().min(0).max(86400).optional(),
  })
  .superRefine((d, ctx) => {
    if (d.responseType === "text" && !d.dmText) {
      ctx.addIssue({ code: "custom", path: ["dmText"], message: "dmText is required for a text auto-reply" });
    }
    if (d.responseType === "sequence" && !d.sequenceId) {
      ctx.addIssue({ code: "custom", path: ["sequenceId"], message: "sequenceId is required for a sequence auto-reply" });
    }
  });

export const articleUrlInput = z.string().max(LIMITS.url).url().refine(value => {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
}, "articleUrl must be an http(s) URL without credentials");

// A post's platform is case-insensitive and accepts the older `twitter` name for `x`, so values stored or
// sent before the list was enforced still round-trip (GET → PATCH); anything else is rejected.
const postPlatform = z
  .preprocess((value) => {
    if (typeof value !== "string") return value;
    const platform = value.trim().toLowerCase();
    return platform === "twitter" ? "x" : platform;
  }, z.enum(EDITORIAL_PLATFORMS, { error: `platform must be one of: ${EDITORIAL_PLATFORMS.join(", ")}` }))
  .meta({ type: "string", enum: [...EDITORIAL_PLATFORMS], description: "Case-insensitive; twitter is accepted as x." });

export const postCreate = z.object({
  articleUrl: articleUrlInput.nullish(),
  contentId: z.string().uuid().optional(),
  platform: postPlatform,
  // Per-post title (required by YouTube / LinkedIn articles at publish; falls back to content.title).
  title: z.string().max(LIMITS.name).nullish(),
  autoReply: autoReplyInput.nullish(),
  // COMPOSE1: per-post automation overrides (null/absent = inherit the channel default).
  firstComment: z.string().max(LIMITS.text).nullish(),
  autoStory: z.boolean().nullish(),
  autoStoryMode: z.enum(["card", "media"]).nullish(),
  description: z.string().max(LIMITS.text).optional(),
  hashtags: z.string().max(LIMITS.hashtags).optional(),
  ctaType: z.string().max(LIMITS.line).optional(),
  scheduledDate: iso.optional(),
  notes: z.string().max(LIMITS.text).optional(),
  language: z.string().max(LIMITS.line).optional(),
  mediaUrl: optionalUrl,
  videoUrl: optionalUrl,
  coverUrl: optionalUrl,
  mediaUrls: urls,
  assetNotes: z.string().max(LIMITS.text).optional(),
  sourceRef: z.string().max(LIMITS.ref).optional(),
  // TikTok-specific choices. Null clears a choice; Direct Post validates against current creator info.
  tiktokPublishMode: z.enum(["inbox", "direct"]).nullish(),
  tiktokPrivacyLevel: z.enum(["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]).nullish(),
  tiktokDisableComment: z.boolean().nullish(),
  tiktokDisableDuet: z.boolean().nullish(),
  tiktokDisableStitch: z.boolean().nullish(),
  tiktokBrandContentToggle: z.boolean().nullish(),
  tiktokBrandOrganicToggle: z.boolean().nullish(),
  tiktokCoverTimestampMs: z.number().int().min(0).max(2147483647).nullish(),
  // Instagram-only options, stored and ignored elsewhere. Alt texts follow the order of the post's files.
  instagramCollaborators: instagramCollaborators.nullish(),
  instagramAltTexts: z.array(z.string().max(INSTAGRAM_ALT_TEXT_MAX, `Alt text must be at most ${INSTAGRAM_ALT_TEXT_MAX} characters`).nullable()).max(10).nullish(),
  instagramTrialReel: z.enum(["manual", "performance"]).nullish(),
  // YTOPTS1: YouTube-specific publish options. All nullish so a PATCH can clear them back to "inherit
  // the provider's own safe defaults" (private, no tags, no category, madeForKids=false).
  youtubePrivacy: z.enum(["private", "unlisted", "public"]).nullish(),
  // YouTube caps total tag length at 500 chars (its own limit, not ours — hence the refinement instead
  // of a flat LIMITS entry) and rejects empty tags; 50 is a generous ceiling under LIMITS.arrayLen.
  youtubeTags: z
    .array(z.string().min(1).max(LIMITS.line))
    .max(50)
    .nullish()
    .refine((tags) => !tags || tags.join("").length <= 500, "youtubeTags: combined tag length must not exceed 500 characters"),
  youtubeCategoryId: z.string().regex(/^\d+$/, "youtubeCategoryId must be digits only").max(10).nullish(),
  youtubeMadeForKids: z.boolean().nullish(),
  // YTMETA1: chapters (rendered into the description at publish) and the remaining videos.insert fields.
  youtubeChapters: youtubeChaptersSchema.nullish(),
  youtubeLicense: z.enum(["youtube", "creativeCommon"]).nullish(),
  youtubeEmbeddable: z.boolean().nullish(),
  youtubePublicStatsViewable: z.boolean().nullish(),
  youtubeNotifySubscribers: z.boolean().nullish(),
  youtubeDefaultLanguage: languageTag.nullish(),
  youtubeRecordingDate: iso.nullish(),
  youtubeLocalizations: youtubeLocalizations.nullish(),
  // AIDISC1: the declared AI level (EU AI Act Art. 50) + an optional in-content note override. The
  // engine-written audit trail (`ai_disclosure_sent`) is deliberately NOT here — see PSA8 note above.
  // Nullish, not just optional: null clears it back to "nothing set on this post", which is what a
  // future per-channel default would fill in. Distinct from an explicit "none" ("no AI here").
  aiDisclosure: z.enum(["none", "ai_assisted", "ai_generated"]).nullish(),
  aiDisclosureNote: z.string().max(LIMITS.line).nullish(),
});
export const tiktokPostSettings = postCreate.pick({
  tiktokPublishMode: true, tiktokPrivacyLevel: true,
  tiktokDisableComment: true, tiktokDisableDuet: true, tiktokDisableStitch: true,
  tiktokBrandContentToggle: true, tiktokBrandOrganicToggle: true, tiktokCoverTimestampMs: true,
});
export type TikTokPostSettings = z.infer<typeof tiktokPostSettings>;
export const instagramPostSettings = postCreate.pick({ instagramCollaborators: true, instagramAltTexts: true, instagramTrialReel: true });
export type InstagramPostSettings = z.infer<typeof instagramPostSettings>;
export const youtubePostSettings = postCreate.pick({
  youtubePrivacy: true, youtubeTags: true, youtubeCategoryId: true, youtubeMadeForKids: true, aiDisclosure: true,
  youtubeChapters: true, youtubeLicense: true, youtubeEmbeddable: true, youtubePublicStatsViewable: true,
  youtubeNotifySubscribers: true, youtubeDefaultLanguage: true, youtubeRecordingDate: true, youtubeLocalizations: true,
});
export type YouTubePostSettings = z.infer<typeof youtubePostSettings>;
export const postPatch = postCreate.partial();

// Request bodies of the REST API refuse unknown fields, also inside fixed-shape objects.
// The panel and stored settings keep reading through the lenient schemas above.
const autoReplyBody = autoReplyInput
  .safeExtend({ keywords: z.array(autoReplyInput.shape.keywords.element.strict()).min(1).max(100) })
  .strict();
export const postCreateBody = postCreate.extend({
  autoReply: autoReplyBody.nullish(),
  youtubeChapters: z.clone(youtubeChaptersSchema, { ...youtubeChaptersSchema.def, element: youtubeChaptersSchema.element.strict() }).nullish(),
  youtubeLocalizations: z.clone(youtubeLocalizations, { ...youtubeLocalizations.def, valueType: youtubeLocalizations.def.valueType.strict() }).nullish(),
}).strict();
export const postPatchBody = postCreateBody.partial().extend({
  tiktokConsent: z.boolean().optional().describe("Required true when the change alters the files, settings, AI label or publish mode of a scheduled or held TikTok Direct Post. Set it only after the creator explicitly confirmed this post with its new settings and agreed to TikTok Music Usage Confirmation and, for branded content, Branded Content Policy. Not saved on the post."),
});
export const contentCreateBody = contentCreate.strict();
export const contentPatchBody = contentPatch.strict();

export type ContentCreate = z.infer<typeof contentCreate>;
export type ContentPatch = z.infer<typeof contentPatch>;
export type AutoReplyInput = z.infer<typeof autoReplyInput>;
export type PostCreate = z.infer<typeof postCreate>;
export type PostPatch = z.infer<typeof postPatch>;

// Service-layer writable shapes: the narrow public fields PLUS the system-managed lifecycle/provenance
// fields that ONLY the engine/importer may set (never the public route, which validates with the
// narrow schemas above). The route's parsed value is assignable to these (the extras are optional).
export type ContentWritable = ContentCreate & {
  status?: string;
  lastPublishedAt?: string;
  approvedAt?: string;
  approvedBy?: string;
};
export type PostWritable = PostCreate & {
  status?: string;
  postizId?: string;
  publishedUrl?: string;
  publishedAt?: string;
  assetStatus?: string;
};
