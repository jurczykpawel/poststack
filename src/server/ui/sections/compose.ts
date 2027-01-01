import { t } from "@/lib/i18n";
import { validateComposeCarousel } from "./compose-media";
import { viaZernio } from "@/lib/channels/capabilities";
import { TIKTOK_COMMENT_MAX } from "@/lib/platforms/tiktok";
import { firstCommenter } from "@/lib/deliveries/first-comment";
import { carouselMaxMessage, carouselMinMessage, photoLimit, photoMaxMessage, photosOnlyMessage } from "@/lib/providers/validate";
import { ApiError } from "@/lib/api/response";
import { getProviderForPlatform, supportsTextOnly } from "@/lib/providers";
import { FACEBOOK_VIDEO_CAROUSEL_HINT } from "@/lib/platforms/facebook-video-carousel";
import { randomUUID } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { html, raw } from "hono/html";
import { textLength } from "@/lib/text-length";
import { z } from "zod";
import { LIMITS } from "@/lib/api/limits";
import { authenticateDashboard, type AuthContext } from "@/lib/auth";
import { env } from "@/lib/env";
import { getConfig } from "@/lib/settings/config";
import { getInstanceLicense } from "@/lib/license/gate";
import { getBrand, listBrands } from "@/lib/brands/service";
import { EDITORIAL_PLATFORMS, resolveBrandSlots } from "@/lib/brands/resolve";
import { lockedBrandKeys } from "@/lib/brands/access";
import { composeContent } from "@/lib/content/compose";
import { getContent } from "@/lib/content/service";
import { publishPosts } from "@/lib/content/publish-batch";
import { resolveFormat } from "@/lib/content/publish";
import { INSTAGRAM_ALT_TEXT_MAX, MEDIA_URL_MSG, VIDEO_TYPES, articleUrlInput, autoReplyInput, instagramPostSettings, mediaUrlInput, publishTimestamp, tiktokPostSettings, youtubePostSettings } from "@/lib/content/schemas";
import { db } from "@/lib/db";
import { mediaMaxBytes } from "@/lib/media/read-capped";
import { DOCUMENT_LINKEDIN_ONLY, DOCUMENT_MAX_BYTES, DOCUMENT_ONE_FILE, UNNAMED_DOCUMENT } from "@/lib/media/kinds";
import { sequences as sequencesTbl, channels } from "@/db/schema";
import { and, desc, eq, isNull } from "drizzle-orm";
import { renderPage } from "../layout";
import { platformLabel, platformColor, platformGlyphString } from "../components/platform";
import { formErrorText } from "../components/form-error";
import { icon } from "../components/icons";
import { tiktokPanel, tiktokPanelScript } from "../components/tiktok-panel";
import { TRIAL_REEL_ALONE } from "../components/instagram-fields";
import { youtubePanel, youtubePanelScript } from "../components/youtube-panel";
import { getTikTokCreatorInfo } from "@/lib/channels/tiktok-creator-info";
import type { CreatorInfoResult } from "@/lib/providers/tiktok-creator-info";
import { resolveChannelForBrandPlatform } from "@/lib/brands/resolve";
import { recordTikTokConsent } from "@/lib/content/tiktok-consent";
import { IG_STORY_WHOLE_MAX_SEC, STORY_CLIP_SEC } from "@/lib/stories/segments";

type Html = ReturnType<typeof html>;

// Read by the page script: Compose entries already stored, so Back does not offer them again.
const STORED_ENTRIES = "ps_compose_stored";

const CONTENT_TYPES = [
  ["video", "Video"],
  ["image", "Image"],
  ["story", "Story"],
  ["article", "LinkedIn article"],
  ["carousel", "Carousel"],
  ["document", "Document (PDF)"],
  ["text", "Text"],
] as const;

const ADD_MEDIA_MSG = "Add media";
const ARTICLE_URL_MSG = "Article URL is required";
const CHOOSE_CHANNEL_MSG = "Choose at least one channel";
const CAPTION_MSG = "Add a caption";
const TEXT_MEDIA_MSG = "Remove the media or change the content type";

export const composeSchema = z.object({
  brand: z.string().trim().min(1, "Brand is required.").max(LIMITS.line),
  title: z.string().trim().min(1, "Title is required.").max(LIMITS.name),
  contentType: z.enum([...CONTENT_TYPES.map(([value]) => value), "reel", "short"], { error: "Choose a valid content type." }).optional(),
  articleUrl: articleUrlInput.optional(),
  mediaUrl: z.union([z.literal(""), mediaUrlInput], { error: MEDIA_URL_MSG }),
  mediaUrls: z.array(mediaUrlInput).max(100).optional(),
  coverUrl: z.union([z.literal(""), mediaUrlInput], { error: MEDIA_URL_MSG }).optional(),
  baseDescription: z.string().max(LIMITS.text).optional(),
  language: z.enum(["pl", "en"]).optional(),
  baseHashtags: z.string().max(LIMITS.hashtags).optional(),
  posts: z
    .array(
      z.object({
        ...tiktokPostSettings.shape,
        ...youtubePostSettings.shape,
        ...instagramPostSettings.shape,
        tiktokConsent: z.boolean().optional(),
        tiktokDisclosure: z.boolean().optional(),
        tiktokChannelId: z.string().uuid().optional(),
        platform: z.enum(EDITORIAL_PLATFORMS, { error: "Choose a valid platform." }),
        description: z.string().max(LIMITS.text).optional(),
        firstComment: z.string().max(LIMITS.text).optional(),
        autoStory: z.boolean().optional(),
        autoStoryMode: z.enum(["card", "media"]).nullish(),
        autoReply: autoReplyInput.optional(),
      }),
    )
    .refine((posts) => new Set(posts.map((p) => p.platform)).size === posts.length, "Choose each platform once"),
  publish: z.discriminatedUnion("mode", [
    z.object({ mode: z.enum(["draft", "now"]).optional(), at: z.string().max(40).optional() }),
    z.object({
      mode: z.literal("schedule"),
      at: publishTimestamp.max(40).refine((at) => Date.parse(at) > Date.now(), "Choose a future date and time."),
    }),
  ]).optional(),
}).superRefine((input, ctx) => {
  const draft = (input.publish?.mode ?? "draft") === "draft";
  if (!draft && !input.posts.length) ctx.addIssue({ code: "custom", path: ["posts"], message: CHOOSE_CHANNEL_MSG });
  if (input.contentType === "article") {
    if (!input.articleUrl && !draft) ctx.addIssue({ code: "custom", path: ["articleUrl"], message: ARTICLE_URL_MSG });
    if (input.posts.some(p => p.platform !== "linkedin")) ctx.addIssue({ code: "custom", path: ["posts"], message: "Articles require LinkedIn" });
    if ((input.mediaUrls?.length ?? 0) > 1) ctx.addIssue({ code: "custom", path: ["mediaUrls"], message: "Article allows one thumbnail" });
  } else if (input.contentType === "text") {
    const unsupported = input.posts.filter(p => !supportsTextOnly(p.platform)).map(p => platformLabel(p.platform));
    if (unsupported.length) ctx.addIssue({ code: "custom", path: ["posts"], params: { fixable: true }, message: `Turn off ${unsupported.join(", ")}: text-only posts are not supported there` });
    if (input.mediaUrl || input.mediaUrls?.length) ctx.addIssue({ code: "custom", path: ["mediaUrl"], message: TEXT_MEDIA_MSG });
    if (!draft && input.posts.some(p => !(p.description?.trim() || input.baseDescription?.trim() || input.baseHashtags?.trim()))) ctx.addIssue({ code: "custom", path: ["baseDescription"], message: CAPTION_MSG });
  } else if (!input.mediaUrl && !draft) ctx.addIssue({ code: "custom", path: ["mediaUrl"], message: ADD_MEDIA_MSG });
  if (input.contentType === "document") {
    const others = input.posts.filter(p => p.platform !== "linkedin").map(p => platformLabel(p.platform));
    if (others.length) ctx.addIssue({ code: "custom", path: ["posts"], params: { fixable: true }, message: `${DOCUMENT_LINKEDIN_ONLY} Turn off ${others.join(", ")}.` });
    if ((input.mediaUrls?.length ?? 0) > 1) ctx.addIssue({ code: "custom", path: ["mediaUrls"], params: { fixable: true }, message: DOCUMENT_ONE_FILE });
  }
  if (input.contentType === "story" && (input.mediaUrls?.length ?? 0) > 1) ctx.addIssue({ code: "custom", path: ["mediaUrls"], message: "Story allows one image or video" });
  if (input.contentType === "story" && input.posts.some(p => !["facebook", "instagram"].includes(p.platform))) ctx.addIssue({ code: "custom", path: ["posts"], message: "Stories require Facebook or Instagram" });
});

async function auth(c: Context): Promise<AuthContext | null> {
  return authenticateDashboard(c.req.raw).catch(() => null);
}

function loadActiveSequences(workspaceId: string): Promise<Array<{ id: string; name: string }>> {
  return db.query.sequences.findMany({
    where: and(eq(sequencesTbl.workspace_id, workspaceId), eq(sequencesTbl.status, "active")),
    orderBy: desc(sequencesTbl.created_at),
    columns: { id: true, name: true },
  });
}

type PlatformOpt = { collaboratorIdeas: string[]; comment: { max: number | null; note: string | null } | null; captionLimits: Record<string, number>; autoStory?: boolean; autoStoryMode?: string; text: boolean; carousel: boolean; carouselMax: number; carouselMaxHint: string; photoMax: number; photosOnlyHint: string; providerId: string; videoCarousel?: boolean; channelId: string; tiktokCreator?: CreatorInfoResult | null; platform: string; name: string; label: string; color: string; glyph: string };
type BrandOpt = { name: string; platforms: PlatformOpt[]; hints: { text: string; href: string }[] };
/** Longest caption per content type on this platform, never past what the composer itself accepts. */
function captionLimits(platform: string): Record<string, number> {
  const caps = getProviderForPlatform(platform).capabilities(platform);
  const max = (format: string) => Math.min(caps.find(c => c.format === format)?.caption?.maxLength ?? LIMITS.text, LIMITS.text);
  const media = (type: string) => max(resolveFormat(platform, type, "").format);
  return { text: max("text"), article: max("article"), carousel: caps.some(c => c.format === "carousel") ? max("carousel") : media("image"),
    ...Object.fromEntries(["image", "video", "reel", "short", "story", "document"].map(type => [type, media(type)])) };
}

async function brandsData(workspaceId: string): Promise<Record<string, BrandOpt>> {
  const brands = await listBrands(workspaceId);
  const channelRows = await db.query.channels.findMany({ where: and(eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)), columns: { id: true, platform: true, username: true, video_carousel: true, default_auto_story: true, default_auto_story_mode: true, publish_target: true, metadata: true } });
  const locked = await lockedBrandKeys(workspaceId);
  const out: Record<string, BrandOpt> = {};
  for (const b of brands) {
    if (locked.has(b.key)) continue;
    const slots = await resolveBrandSlots(workspaceId, b.key);
    // A Telegram bot without a "publish to" target is an inbox-only channel: offer a hint, not a target.
    const noTarget = (s: (typeof slots)[number]) => s.platform === "telegram" && !channelRows.find(c => c.id === s.channel?.id)?.publish_target;
    const carouselMedia = (platform: string) => getProviderForPlatform(platform).capabilities().find(c => c.format === "carousel")?.media;
    out[b.key] = {
      name: b.name,
      hints: slots.filter((s) => s.channel && noTarget(s)).map((s) => ({ text: `Telegram “${s.channel!.label}” can't publish yet — set “Publish to” in its channel settings.`, href: `/channels/${s.channel!.id}` })),
      platforms: slots
        .filter((s) => s.channel && !noTarget(s))
        .map((s) => {
          const photoMax = photoLimit(getProviderForPlatform(s.platform).capabilities());
          const commenter = firstCommenter(s.platform);
          return {
          // Other Instagram accounts of this workspace, offered as collaborators.
          collaboratorIdeas: s.platform === "instagram" ? channelRows.flatMap(c => c.platform === "instagram" && c.id !== s.channel!.id && c.username ? [c.username.replace(/^@/, "").toLowerCase()] : []) : [],
          comment: commenter ? { max: commenter.limit?.max ?? null, note: commenter.note ?? null } : null,
          photoMax,
          photosOnlyHint: photosOnlyMessage(photoMax),
          autoStory: channelRows.find(c => c.id === s.channel!.id)?.default_auto_story,
          autoStoryMode: channelRows.find(c => c.id === s.channel!.id)?.default_auto_story_mode,
          channelId: s.channel!.id,
          text: supportsTextOnly(s.platform),
          captionLimits: captionLimits(s.platform),
          carousel: !!carouselMedia(s.platform),
          carouselMax: carouselMedia(s.platform)?.max ?? photoMax,
          carouselMaxHint: photoMax ? photoMaxMessage(photoMax) : carouselMaxMessage(carouselMedia(s.platform) ?? { max: 0, kinds: [] }),
          providerId: getProviderForPlatform(s.platform).id,
          autoReply: ["facebook", "instagram"].includes(s.platform) || viaZernio(channelRows.find(c => c.id === s.channel!.id)?.metadata),
          videoCarousel: channelRows.find(c => c.id === s.channel!.id)?.video_carousel === "available",
          platform: s.platform,
          name: platformLabel(s.platform),
          label: s.channel!.label,
          color: platformColor(s.platform),
          glyph: platformGlyphString(s.platform, 16),
          };
        }),
    };
  }
  await Promise.all(Object.values(out).flatMap((b) => b.platforms).filter((p) => p.platform === "tiktok").map(async (p) => {
    p.tiktokCreator = await getTikTokCreatorInfo(workspaceId, p.channelId, { refresh: true }).catch(() => null);
  }));
  return out;
}

/** Alpine version of the document chip for the media chosen in the form. */
const docThumb = (url: string) => html`<span class="doc-chip" data-document>${icon("file", "ico", 22)}<span class="doc-name" x-text="docName(${url})"></span></span>`;

function composeScript(): Html {
  return html`<script>
    function psCompose() {
      var data = {};
      try { data = JSON.parse(document.getElementById("ps-compose-data").textContent); } catch (e) {}
      var seqCfg = { canSequence: false, sequences: [], canFirstComment: false, canAutoStory: false, canCollaborators: false };
      try { seqCfg = JSON.parse(document.getElementById("ps-compose-seq").textContent); } catch (e) {}
      return {
        brands: data, articleUrl: "", entry: "", rememberTimer: 0,
        composeState() {
          // Keep unfinished inputs that the submission payload normalizes or omits.
          var pick = (obj, keys) => Object.fromEntries(keys.split(" ").map(k => [k, obj[k]]));
          return JSON.parse(JSON.stringify({
            entry: this.entry,
            ...pick(this, "brand title language articleUrl mediaUrl coverUrl baseDescription baseHashtags"),
            contentType: this.type, mediaUrls: [this.mediaUrl, ...this.extraMedia], publish: { mode: this.publishMode },
            fields: pick(this, "scheduleAt addOpen additionalUrl mediaKinds mediaNames"),
            channels: Object.fromEntries(this.availPlatforms.map(p => [p.platform, { id: p.channelId, input: this.sel[p.platform] }])),
            yt: pick(this.yt, "privacy categoryId tags kids ai license embeddable stats notify language recordingDate chapters localizations"),
            tt: pick(this.tt, "mode privacy allowComment allowDuet allowStitch disclosure brandYourBrand brandedContent"),
          }));
        },
        remember(state = this.composeState()) {
          clearTimeout(this.rememberTimer);
          history.replaceState({ ...history.state, psCompose: state }, "");
        },
        // Leaving events come too late on some reloads and history moves. Browsers limit history writes, so typing is batched.
        rememberSoon() {
          var state = this.composeState();
          clearTimeout(this.rememberTimer);
          this.rememberTimer = setTimeout(() => this.remember(state), 400);
        },
        init() {
          var d = {};
          try { d = JSON.parse(document.getElementById("ps-compose-draft").textContent) || {}; } catch (e) {}
          var saved = window.history?.state?.psCompose;
          // The server lists the entries it has stored; only those may be forgotten.
          if (saved?.entry && document.cookie.includes(saved.entry)) saved = undefined;
          this.entry = saved?.entry || this.$el.querySelector("input[name=entry]").value;
          if (saved) d = saved;
          else if (!d.draftId && (!d.brand || !data[d.brand])) return;
          if (data[d.brand]) { this.brand = d.brand; this.onBrandChange(); }
          this.articleUrl = d.articleUrl || "";
          this.title = d.title || ""; this.type = d.contentType || "video";
          this.mediaUrl = d.mediaUrls?.[0] || d.mediaUrl || ""; this.extraMedia = (d.mediaUrls || []).slice(1); this.coverUrl = d.coverUrl || "";
          this.language = d.language || "";
          if (this.type === "document") this.loadLibrary();
          this.baseDescription = d.baseDescription || ""; this.baseHashtags = d.baseHashtags || "";
          this.publishMode = d.publish?.mode || "draft";
          if (typeof d.publish?.at === "string") {
            var at = new Date(d.publish.at);
            if (Number.isFinite(at.getTime())) this.scheduleAt = new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
          }
          if (saved) {
            Object.assign(this, saved.fields);
            this.availPlatforms.forEach(p => {
              var previous = saved.channels[p.platform];
              if (!previous || previous.id !== p.channelId) { this.sel[p.platform].on = false; return; }
              Object.assign(this.sel[p.platform], previous.input);
              if (p.platform === "youtube") Object.assign(this.yt, saved.yt);
              if (p.platform === "tiktok") Object.assign(this.tt, saved.tt);
            });
            this.pvTab = this.selectedPlatforms()[0]?.platform || "";
          } else if (d.posts) Object.keys(this.sel).forEach(p => { var post = (d.posts || []).find(x => x.platform === p); this.sel[p].on = !!post;
            if (post) Object.assign(this.sel[p], { override: post.description || "", firstComment: post.firstComment || "", autoStory: !!post.autoStory, autoStoryMode: post.autoStoryMode || "" });
            if (post && p === "instagram") { var urls = this.allMedia(); Object.assign(this.sel[p], { collaborators: [0, 1, 2].map(i => post.instagramCollaborators?.[i] || ""), alt: Object.fromEntries((post.instagramAltTexts || []).map((t, i) => [urls[i], t || ""])), trialReel: post.instagramTrialReel || "" }); } });
          else if (this.type === "text") this.availPlatforms.filter(p => !p.text).forEach(p => this.toggleTarget(p.platform));
        },
        tt: window.psTikTokPanel(),
        yt: window.psYouTubePanel(),
        tiktokScheduleText() {
          if (!this.scheduleAt) return "Choose a date and time for automatic publication.";
          var when = window.psScheduleTime(this.scheduleAt).iso;
          if (!when) return "Choose a valid date and time.";
          if (seqCfg.tiktokConfirmAtSend) return "Sending on " + new Date(when).toLocaleString() + " (" + Intl.DateTimeFormat().resolvedOptions().timeZone + ") needs your confirmation in Queue. We will notify you when it is due.";
          return "Publishes automatically on " + new Date(when).toLocaleString() + " (" + Intl.DateTimeFormat().resolvedOptions().timeZone + ") with these settings.";
        },
        tiktokConsentKey() {
          return JSON.stringify([this.brand, this.tt.channelId, this.type, this.mediaUrl, this.coverUrl, this.captionFor("tiktok"), this.title, this.publishMode, this.scheduleAt, this.tt.options()]);
        },
        brandList: Object.keys(data).map(function (k) { return { key: k, name: data[k].name }; }),
        canSequence: seqCfg.canSequence,
        sequences: seqCfg.sequences,
        licFirstComment: seqCfg.canFirstComment,
        licAutoStory: seqCfg.canAutoStory,
        licCollaborators: seqCfg.canCollaborators,
        collaboratorIdeas() { return this.availPlatforms.find(p => p.platform === "instagram")?.collaboratorIdeas || []; },
        igReel() { return this.allMedia().length < 2 && ["video", "reel"].includes(this.type); },
        igAlt(url) { return !this.mediaVideo(url) && (this.mediaImage(url) || ["image", "carousel"].includes(this.type)); },
        igOptions(s) {
          var out = {};
          if (this.type === "story") return out;
          var names = s.collaborators.map(n => n.trim()).filter(Boolean);
          if (this.licCollaborators && names.length) out.instagramCollaborators = names;
          var alts = this.allMedia().slice(0, 10).map(u => (this.igAlt(u) && (s.alt[u] || "").trim()) || null);
          if (alts.some(Boolean)) out.instagramAltTexts = alts;
          if (this.igReel() && s.trialReel) out.instagramTrialReel = s.trialReel;
          return out;
        },
        igClash() { var o = this.igOptions(this.sel.instagram); return !!(o.instagramTrialReel && o.instagramCollaborators); },
        hasSequences() { return this.canSequence && this.sequences.length > 0; },
        videoCarouselHint: seqCfg.videoCarouselHint, carouselMinHint: seqCfg.carouselMinHint,
        extraMedia: [], addOpen: false, additionalUrl: "", library: [], libraryLoaded: false, mediaKinds: {}, mediaNames: {}, mediaNotice: "", mediaBusy: false, slideMenu: -1,
        allMedia() { return [this.mediaUrl.trim(), ...this.extraMedia].filter(Boolean); },
        setMedia(urls) { var chosen = this.type === "carousel" && !this.allMedia().length; this.mediaUrl = urls[0] || ""; this.extraMedia = urls.slice(1); this.slideMenu = -1; if (urls.length > 1) this.type = "carousel"; else if (urls.length === 1 && !chosen) this.type = this.mediaDocument(urls[0]) ? "document" : this.mediaVideo(urls[0]) ? "video" : "image"; },
        mediaLimit() { var targets = this.selectedPlatforms().filter(p => p.carouselMax); return targets.length ? Math.min(...targets.map(p => p.carouselMax)) : 20; },
        addMedia(url, kind, name) {
          if (!url || this.allMedia().length >= this.mediaLimit()) return;
          if (kind) this.mediaKinds[url] = kind;
          if (name) this.mediaNames[url] = name;
          this.setMedia([...this.allMedia(), url.trim()]); this.addOpen = false; this.additionalUrl = ""; this.mediaNotice = "";
          this.suggestTitle(url.trim());
        },
        mediaDocument(url) { return this.mediaKinds[url] ? this.mediaKinds[url] === "document" : /\\.pdf([?#]|$)/i.test(url); },
        urlName(url) { var last = url.split(/[?#]/)[0].split("/").pop(); try { return decodeURIComponent(last); } catch (e) { return last; } },
        docName(url) { return this.mediaNames[url] || ${raw(JSON.stringify(UNNAMED_DOCUMENT))}; },
        suggestTitle(url) {
          if (!url || !this.mediaDocument(url) || this.title.trim()) return;
          var name = this.mediaNames[url] || (/\\.pdf([?#]|$)/i.test(url) ? this.urlName(url) : "");
          this.title = name.replace(/\\.pdf$/i, "").slice(0, 200);
        },
        moveMedia(i, step) { var urls = this.allMedia(), j = i + step; if (j < 0 || j >= urls.length) return; [urls[i], urls[j]] = [urls[j], urls[i]]; this.setMedia(urls); },
        removeMedia(i) { this.setMedia(this.allMedia().filter((_, n) => n !== i)); },
        mediaImage(url) { return this.mediaKinds[url] ? this.mediaKinds[url] === "image" : /\\.(png|jpe?g|gif|webp|avif)(\\?|$)/i.test(url); },
        mediaVideo(url) { return this.mediaKinds[url] ? this.mediaKinds[url] === "video" : /\\.(mp4|mov|webm|m4v)(\\?|$)/i.test(url); },
        videoSec: 0,
        storySplitNotice() {
          var p = this.isOn("instagram") && this.availPlatforms.find(x => x.platform === "instagram"), s = this.sel.instagram;
          var auto = p && this.licAutoStory && (s.autoStory || (p.autoStory && !(this.igReel() && s.trialReel))) && (s.autoStoryMode || p.autoStoryMode) === "media";
          if (!p || this.allMedia().length > 1 || !this.mediaVideo(this.mediaUrl.trim()) || !(this.type === "story" || auto) || !(this.videoSec > ${IG_STORY_WHOLE_MAX_SEC})) return "";
          return "Video is " + Math.round(this.videoSec) + " s \u2014 on Instagram it will be published as " + Math.ceil(this.videoSec / ${STORY_CLIP_SEC}) + " Stories of up to ${STORY_CLIP_SEC} s, one after another.";
        },
        fbVideoBlocked() { return this.allMedia().length > 0 && this.isOn("facebook") && !this.availPlatforms.find(p => p.platform === "facebook")?.videoCarousel; },
        carouselNotice(p) {
          if (this.allMedia().length < 2 && this.type !== "carousel") return "";
          if (p.carouselMax && this.allMedia().length > p.carouselMax) return p.carouselMaxHint;
          if (p.photoMax && this.allMedia().length > 1) return this.allMedia().some(u => this.mediaVideo(u)) ? p.photosOnlyHint : "";
          if (!p.carousel) return "unsupported format 'carousel' for " + p.providerId;
          if (p.platform === "facebook" && !p.videoCarousel && this.allMedia().some(u => this.mediaVideo(u))) return seqCfg.videoCarouselHint;
          return "";
        },
        async loadLibrary() {
          this.mediaBusy = true; this.mediaNotice = "";
          try { var r = await fetch("/api/v1/media"); if (!r.ok) throw new Error("Could not load media library."); var b = await r.json(); this.library = b.data; this.libraryLoaded = true; this.library.forEach(m => { this.mediaKinds[m.url] = m.kind; if (m.fileName) this.mediaNames[m.url] = m.fileName; }); }
          catch (e) { this.mediaNotice = e.message; } finally { this.mediaBusy = false; }
        },
        async deleteLibraryMedia(item) {
          this.mediaBusy = true;
          this.mediaNotice = "";
          try {
            var response = await fetch("/api/v1/media/" + item.id, { method: "DELETE" });
            var result = await response.json().catch(() => ({}));
            if (!response.ok || result?.data?.deleted !== true) throw new Error(result?.error?.message || "Could not delete media.");
            this.library = this.library.filter(m => m.id !== item.id);
            var urls = this.allMedia();
            if (urls.includes(item.url)) this.setMedia(urls.filter(url => url !== item.url));
            if (this.coverUrl.trim() === item.url) this.coverUrl = "";
            this.$store.ui.push("ok", "Media deleted.");
          } catch (e) { this.mediaNotice = e.message; }
          finally {
            this.mediaBusy = false;
            this.$nextTick(() => this.$refs.mediaLibrary.focus());
          }
        },
        async uploadMedia(file) {
          if (!file) return;
          var pdf = file.type === "application/pdf" || /\\.pdf$/i.test(file.name), max = pdf ? seqCfg.documentMaxBytes : seqCfg.mediaMaxBytes;
          if (max && file.size > max) { this.mediaNotice = (pdf ? "A PDF" : "A file") + " can be up to " + Math.floor(max / 1048576) + " MB. This one has " + Math.ceil(file.size / 1048576) + " MB."; return; }
          this.mediaBusy = true; this.mediaNotice = "";
          try { var m = await window.psUpload("/api/v1/media?fileName=" + encodeURIComponent(file.name || ""), file, file.type || "application/octet-stream"); this.addMedia(m.url, m.kind, m.fileName); }
          catch (e) { this.mediaNotice = e.message; } finally { this.mediaBusy = false; }
        },
        brand: "", title: "", language: "", type: "video", mediaUrl: "", coverUrl: "", baseDescription: "", baseHashtags: "",
        sel: {}, publishMode: "draft", sending: false, scheduleAt: "", capTab: "base", pvTab: "",
        minAt() { var d = new Date(Date.now() + 60000); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); },
        get scheduleNotice() { return this.publishMode === "schedule" ? window.psScheduleTime(this.scheduleAt).notice : ""; },
        submitLabel() { if (this.sending) return { now: "Publishing…", schedule: "Scheduling…" }[this.publishMode] || "Creating…"; return this.publishMode === "now" ? "Publish to " + this.selectedPlatforms().length : this.publishMode === "schedule" ? "Schedule" : "Create & open"; },
        get availPlatforms() { return this.brand && this.brands[this.brand] ? this.brands[this.brand].platforms : []; },
        get hasBrands() { return this.brandList.length > 0; },
        STORY: { facebook: true, instagram: true },
        canStory(p) { return !!this.STORY[p]; },
        canAutoReply(p) { return !!this.availPlatforms.find(x => x.platform === p)?.autoReply; },
        commentOpt(p) { return this.availPlatforms.find(x => x.platform === p)?.comment || null; },
        canComment(p) { return !!this.commentOpt(p); },
        commentOver(p) { var max = this.commentOpt(p)?.max; return max && this.licFirstComment ? Math.max(0, this.size(p, ((this.sel[p] && this.sel[p].firstComment) || "").trim()) - max) : 0; },
        hasAutomation(p) { return this.canComment(p) || this.canStory(p) || this.canAutoReply(p); },
        autoTargets() { return this.selectedPlatforms().filter((p) => this.hasAutomation(p.platform)); },
        onBrandChange() {
          var s = {};
          this.availPlatforms.forEach(function (p) {
            s[p.platform] = { on: true, override: "", firstComment: "", autoStory: false, autoStoryMode: "", collaborators: ["", "", ""], alt: {}, trialReel: "", arEnabled: false, arKeyword: "", arDmText: "", arResponse: "dm", arSequenceId: "", arReplyMode: "dm", arCommentText: "" };
          });
          this.sel = s; this.capTab = "base";
          var tik = this.availPlatforms.find((p) => p.platform === "tiktok");
          this.tt = window.psTikTokPanel(tik ? tik.tiktokCreator : null, tik ? tik.channelId : "");
          this.yt = window.psYouTubePanel();
          var first = this.selectedPlatforms()[0];
          this.pvTab = first ? first.platform : "";
        },
        toggleTarget(p) {
          if (!this.sel[p]) return;
          this.sel[p].on = !this.sel[p].on;
          if (p === "tiktok") this.tt.consent = false;
          if (this.capTab === p && !this.sel[p].on) this.capTab = "base";
          var sp = this.selectedPlatforms();
          if (!sp.find((x) => x.platform === this.pvTab)) this.pvTab = sp[0] ? sp[0].platform : "";
        },
        isOn(p) { return !!(this.sel[p] && this.sel[p].on); },
        baseFull() { return [this.baseDescription, this.baseHashtags].filter(Boolean).join("\\n\\n"); },
        captionFor(p) { var o = ((this.sel[p] && this.sel[p].override) || "").trim(); return [o || this.baseDescription.trim(), this.baseHashtags.trim()].filter(Boolean).join("\\n\\n"); },
        limit(p) {
          var limits = this.availPlatforms.find(x => x.platform === p)?.captionLimits || {};
          return limits[this.allMedia().length > 1 ? "carousel" : this.type] || 2200;
        },
        size: ${raw(textLength.toString())},
        count(p) { return this.size(p, this.captionFor(p)); },
        over(p) { return this.count(p) > this.limit(p); },
        capCount() {
          var isBase = this.capTab === "base";
          var t = isBase ? this.baseFull() : ((this.sel[this.capTab] && this.sel[this.capTab].override) || this.baseFull());
          // The shared text reports the channel with the least room left, each counted its own way.
          var targets = isBase ? this.selectedPlatforms().filter(p => !this.hasOverride(p.platform)).map(p => p.platform) : [this.capTab];
          var rows = targets.map(p => ({ n: this.size(p, t), lim: this.limit(p) }));
          var row = rows.sort((a, b) => (a.lim - a.n) - (b.lim - b.n))[0] || { n: t.length, lim: 2200 };
          return { n: row.n, lim: row.lim, over: row.n > row.lim };
        },
        selectedPlatforms() { return this.availPlatforms.filter((p) => this.sel[p.platform] && this.sel[p.platform].on); },
        previewImg() { var first = this.allMedia()[0]; if (this.type === "document") return ""; return this.allMedia().length > 1 ? (this.mediaImage(first) ? first : "") : this.coverUrl || (this.mediaImage(first) ? first : ""); },
        pvPlatform() { var sp = this.selectedPlatforms(); return sp.find((p) => p.platform === this.pvTab) || sp[0]; },
        pvKey() { var pp = this.pvPlatform(); return pp ? pp.platform : ""; },
        hasOverride(p) { return !!(this.sel[p] && (this.sel[p].override || "").length); },
        capSub() {
          if (this.capTab === "base") return "shared by all channels";
          var p = this.selectedPlatforms().find((x) => x.platform === this.capTab);
          return "override for " + (p ? p.name : "");
        },
        pvInitials() {
          var n = this.brand && this.brands[this.brand] ? this.brands[this.brand].name : "";
          var m = n.match(/\\b\\w/g) || [];
          return m.slice(0, 2).join("").toUpperCase();
        },
        autoLabels(p) {
          var l = [];
          if (this.canComment(p)) l.push("first comment");
          if (this.canStory(p)) l.push("story");
          if (this.canAutoReply(p)) l.push("comment\\u2192DM");
          return l.join(" \\u00b7 ");
        },
        blockers() {
          var b = [], draft = this.publishMode === "draft", sp = this.selectedPlatforms(), media = this.allMedia();
          if (!this.brand) b.push("Choose a brand");
          if (!draft) sp.forEach(p => { var over = this.commentOver(p.platform); if (over) b.push("Shorten the " + p.name + " first comment by " + over + (over === 1 ? " character" : " characters")); });
          if (!this.title.trim()) b.push("Add a title");
          if (this.mediaBusy) b.push("Wait for the media upload to finish");
          if (!draft && !["article", "text"].includes(this.type) && !this.mediaUrl.trim()) b.push("Add media");
          if (this.type === "document" || media.some(u => this.mediaDocument(u))) {
            var others = sp.filter(p => p.platform !== "linkedin").map(p => p.name);
            if (others.length) b.push("A PDF works only on LinkedIn. Turn off " + others.join(", "));
            if (media.length > 1) b.push("A document post takes exactly one PDF");
            else if (this.type !== "document") b.push("Set the content type to Document (PDF)");
            else if (media.length && (this.mediaKinds[media[0]] ? !this.mediaDocument(media[0]) : this.mediaImage(media[0]) || this.mediaVideo(media[0]))) b.push("A document post takes one PDF file");
          }
          if (this.type === "text") {
            var unsupported = sp.filter(p => !p.text).map(p => p.name);
            if (unsupported.length) b.push("Turn off " + unsupported.join(", ") + ": text-only posts are not supported there");
            if (media.length) b.push("Remove the media or change the content type");
            if (!draft && sp.some(p => !this.captionFor(p.platform))) b.push("Add a caption");
          }
          if (!draft && !sp.length) b.push("Choose at least one channel");
          if (!draft) sp.forEach(p => { if (p.platform !== "tiktok" && this.over(p.platform)) b.push("Shorten the text for " + p.name + " to " + this.limit(p.platform) + " characters"); });
          if (this.publishMode === "schedule" && !this.scheduleAt) b.push("Pick a date and time");
          if (sp.some(p => this.carouselNotice(p))) b.push("Fix the carousel for the selected channels");
          if (this.type === "carousel" && media.length && media.length < 2) b.push(seqCfg.carouselMinHint);
          if (this.isOn("instagram")) {
            if (!draft && this.igClash()) b.push("A trial reel cannot have collaborators");
            if ((this.igOptions(this.sel.instagram).instagramAltTexts || []).some(t => t && [...t].length > ${INSTAGRAM_ALT_TEXT_MAX})) b.push("Shorten the alt text to ${INSTAGRAM_ALT_TEXT_MAX} characters");
          }
          if (this.type !== "text" && this.isOn("youtube") && !this.yt.valid(!draft)) b.push("Complete the YouTube settings");
          if (this.type !== "text" && this.isOn("tiktok")) {
            if (!["video", "image", "carousel"].includes(this.type) || this.over("tiktok") || (["image", "carousel"].includes(this.type) && this.title.trim().length > 90)) b.push("Adjust the post for TikTok");
            if (!draft && (!this.tt.valid || !this.tt.consent || this.tt.consentKey !== this.tiktokConsentKey())) b.push("Confirm the TikTok settings");
          }
          sp.forEach(p => {
            var s = this.sel[p.platform];
            if (!(this.canAutoReply(p.platform) && s.arEnabled && (s.arKeyword || "").trim())) return;
            if (s.arResponse === "sequence" && this.hasSequences() && p.platform !== "tiktok") return;
            var m = p.platform === "tiktok" ? "comment" : s.arReplyMode, pub = (s.arCommentText || "").trim(), dm = (s.arDmText || "").trim();
            if ((m === "comment" || m === "both") && !pub) b.push("Add the public reply text for " + p.name);
            if (m !== "comment" && !dm) b.push("Add the DM text for " + p.name);
          });
          if (!draft && this.type === "article" && !this.articleUrl.trim()) b.push("Add the article URL");
          if (this.type === "article" && (sp.some(p => p.platform !== "linkedin") || media.length > 1)) b.push("An article takes LinkedIn only and at most one thumbnail");
          if (this.type === "story" && sp.some(p => !["facebook", "instagram"].includes(p.platform))) b.push("Stories go to Facebook or Instagram only");
          return b;
        },
        canSubmit() { return !this.blockers().length; },
        buildPayload() {
          return {
            articleUrl: this.type === "article" ? this.articleUrl.trim() || undefined : undefined,
            brand: this.brand, title: this.title.trim(), contentType: this.allMedia().length > 1 ? "carousel" : this.type,
            mediaUrls: this.allMedia().length > 1 || this.type === "carousel" ? this.allMedia() : undefined,
            mediaUrl: this.mediaUrl.trim(), coverUrl: ["text", "document"].includes(this.type) ? undefined : this.coverUrl.trim() || undefined,
            language: this.language || undefined,
            baseDescription: this.baseDescription || undefined, baseHashtags: this.baseHashtags || undefined,
            posts: this.selectedPlatforms().map((p) => {
              var s = this.sel[p.platform];
              var post = { platform: p.platform, description: (s.override || "").trim() || undefined };
              if (p.platform === "youtube") Object.assign(post, this.yt.options());
              if (p.platform === "instagram") Object.assign(post, this.igOptions(s));
              if (p.platform === "tiktok") Object.assign(post, this.tt.options(), { tiktokDisclosure: this.tt.disclosure, tiktokConsent: this.tt.consent, tiktokChannelId: this.tt.channelId });
              var fc = (s.firstComment || "").trim();
              if (this.canComment(p.platform) && this.licFirstComment && fc) post.firstComment = fc;
              if (this.canStory(p.platform) && this.licAutoStory && s.autoStory) post.autoStory = true;
              if (this.canStory(p.platform) && this.licAutoStory && s.autoStoryMode) post.autoStoryMode = s.autoStoryMode;
              if (this.canAutoReply(p.platform) && s.arEnabled && (s.arKeyword || "").trim()) {
                var kw = [{ value: s.arKeyword.trim(), matchType: "contains" }];
                if (s.arResponse === "sequence" && this.hasSequences() && s.arSequenceId && p.platform !== "tiktok") {
                  post.autoReply = { keywords: kw, responseType: "sequence", sequenceId: s.arSequenceId };
                } else {
                  var ct = (s.arCommentText || "").trim(), dt = (s.arDmText || "").trim();
                  var mode = p.platform === "tiktok" ? "comment" : s.arReplyMode === "comment" || s.arReplyMode === "both" ? s.arReplyMode : "dm";
                  // The API requires dmText even for a public-only reply (it is only a fallback there).
                  if (mode === "comment" && !dt) dt = ct;
                  if (dt) {
                    post.autoReply = { keywords: kw, responseType: "text", dmText: dt, replyMode: mode };
                    if (mode !== "dm") post.autoReply.commentReplyText = ct;
                  }
                }
              }
              return post;
            }),
            publish: { mode: this.publishMode, at: this.publishMode === "schedule" ? window.psScheduleTime(this.scheduleAt).iso : undefined },
          };
        },
        onSubmit(e) {
          if (!this.canSubmit()) { e.preventDefault(); return; }
          this.$refs.payload.value = JSON.stringify(this.buildPayload());
          this.sending = true;
        },
      };
    }
  </script>`;
}

async function composePage(
  data: Awaited<ReturnType<typeof brandsData>>,
  features: Awaited<ReturnType<typeof getInstanceLicense>>["features"],
  products: Awaited<ReturnType<typeof getInstanceLicense>>["products"],
  sequences: Array<{ id: string; name: string }> = [],
  error?: string,
  draft?: unknown,
  mediaError = false,
  draftId?: string,
  entry: string = randomUUID(),
): Promise<Html> {
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  const seqJson = JSON.stringify({
    videoCarouselHint: FACEBOOK_VIDEO_CAROUSEL_HINT,
    carouselMinHint: carouselMinMessage({ min: 2, kinds: ["image", "video"] }),
    mediaMaxBytes: mediaMaxBytes(),
    documentMaxBytes: Math.min(DOCUMENT_MAX_BYTES, mediaMaxBytes()),
    tiktokConfirmAtSend: (await getConfig("TIKTOK_CONFIRM_AT_SEND")) === "true",
    canSequence: features.has("sequences"),
    sequences,
    canFirstComment: features.has("first_comment"),
    canAutoStory: features.has("auto_story"),
    canCollaborators: features.has("instagram_collaborators"),
  }).replace(/</g, "\\u003c");
  const typeOpts = CONTENT_TYPES.map(([v, label]) => v === "carousel" ? html`<option value="carousel" x-text="'Carousel (2–' + mediaLimit() + ' media)'">${label}</option>` : html`<option value="${v}">${label}</option>`);
  const brandOpts = Object.entries(data).map(([key, v]) => html`<option value="${key}">${v.name}</option>`);
  const lockChip = (label: string) => html`<p class="card-hint"><span class="lock-chip">${icon("lock", "ico", 11)}PRO</span> ${label}</p>`;
  // Decorative glyphs the icon registry doesn't carry yet (code brackets / like-heart) — inline SVG, no emoji.
  const codeGlyph = raw('<svg class="ico" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 18 4-6-4-6M8 6l-4 6 4 6M14 4l-4 16"/></svg>');
  const heartGlyph = raw('<svg class="ico" width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 5.5a4.6 4.6 0 0 0-7-1A4.6 4.6 0 0 0 5 5.5C3.5 7.4 4 10 12 16c8-6 8.5-8.6 7-10.5z"/></svg>');

  return renderPage({
    title: "Compose",
    nav: "compose",
    features,
    products,
    breadcrumb: "Create content",
    body: html`${error ? html`<div class="auth-error">${error}</div>` : ""}
      <div class="compose" x-data="psCompose()">
        <form class="compose-form" autocomplete="off" x-effect="rememberSoon()" @beforeunload.window="remember()" @pagehide.window="tt.consent = false; remember()" method="post" action="/compose" @submit="onSubmit($event)" @pageshow.window="sending = false" @ps:not-sent="sending = false">
          <input type="hidden" name="payload" x-ref="payload" />
          <input type="hidden" name="entry" value="${entry}" :value="entry" />
          ${draftId ? html`<input type="hidden" name="draft" value="${draftId}" />` : ""}

          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
            <span class="api-hint">${codeGlyph}<b>Agents:</b> POST /api/v1/content</span>
          </div>

          <section class="panel">
            <div class="panel-head"><h3>Brand &amp; channels</h3><span class="panel-count" x-show="brand" x-text="selectedPlatforms().length + ' selected'"></span></div>
            <div class="compose-body">
              <label class="fld" style="max-width:280px">
                <span>Brand</span>
                <select x-model="brand" @change="onBrandChange()" aria-label="Brand" required>
                  <option value="">— select a brand —</option>
                  ${brandOpts}
                </select>
              </label>
              <template x-if="!hasBrands">
                <div><p class="card-hint">Set up a brand to choose which channels publish your posts.</p><a class="btn btn-primary btn-sm" href="/brands?new=1&amp;compose=1">Set up brand &amp; channels</a></div>
              </template>
              <p class="notice notice-info" role="status" x-show="brand &amp;&amp; availPlatforms.length === 0" x-cloak>This brand has no channels. <a class="btn btn-sm" href="/brands" :href="'/brands?compose=1&amp;open=' + encodeURIComponent(brand)">Assign channels</a></p>
              <template x-for="h in (brand &amp;&amp; brands[brand] ? brands[brand].hints : [])" :key="h.href">
                <p class="notice notice-info" role="status"><span x-text="h.text"></span> <a class="btn btn-sm" :href="h.href">Open channel</a></p>
              </template>
              <div class="targets" x-show="brand" x-cloak>
                <template x-for="p in availPlatforms" :key="p.platform">
                  <div class="target" :class="isOn(p.platform) ? 'on' : ''" @click="toggleTarget(p.platform)" role="button" tabindex="0" @keydown.enter.prevent="toggleTarget(p.platform)" @keydown.space.prevent="toggleTarget(p.platform)">
                    <span class="t-pic" :style="'background:'+p.color" x-html="p.glyph"></span>
                    <span class="t-meta"><span class="t-nm" x-text="p.name"></span><span class="t-hd" x-text="p.label"></span><small class="carousel-notice" x-show="carouselNotice(p)" x-text="carouselNotice(p)"></small></span>
                    <span class="t-tick">${icon("check", "ico", 12)}</span>
                  </div>
                </template>
              </div>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head"><h3>Media</h3><span class="panel-count" x-text="allMedia().length + ' / ' + (selectedPlatforms().some(p => p.photoMax) ? mediaLimit() : 10)" aria-live="polite"></span></div>
            <div class="compose-body">
              <div class="media-row">
                <div x-show="type !== 'text'" class="media-thumb">
                  <template x-if="previewImg()"><img :src="previewImg()" alt="" onerror="this.style.display='none'" /></template>
                  <template x-if="!previewImg() &amp;&amp; !mediaDocument(mediaUrl.trim())">${icon("image", "ico", 22)}</template>
                  <template x-if="!previewImg() &amp;&amp; mediaDocument(mediaUrl.trim())">${docThumb("mediaUrl.trim()")}</template>
                </div>
                <div class="media-fields">
                  <div class="fld-row">
                    <label class="fld" x-show="allMedia().length&lt;2"><span>Type</span><select x-model="type" x-ref="contentType" x-effect="type; $nextTick(() => $refs.contentType.dispatchEvent(new Event('change', {bubbles:true})))" aria-label="Content type">${typeOpts}</select></label>
                    <div class="fld" x-show="allMedia().length>1" x-cloak><span>Type</span><strong x-text="'Carousel (2–' + mediaLimit() + ' media)'"></strong></div>
                    <label class="fld" x-show="type === 'article'"><span>Article URL</span><input type="url" x-model="articleUrl" :required="type === 'article' &amp;&amp; publishMode !== 'draft'" placeholder="https://example.com/article" /></label>
                    <label x-show="type !== 'text'" class="fld grow"><span>Media URL</span><input type="url" x-model="mediaUrl" @change="suggestTitle(mediaUrl.trim())" :disabled="type === 'text'" aria-invalid="${mediaError ? "true" : "false"}" aria-describedby="compose-media-error" placeholder="https://cdn…/reel.mp4" :required="!['article','text'].includes(type) &amp;&amp; publishMode !== 'draft'" />${mediaError ? html`<span id="compose-media-error" role="alert" class="notice-err">${error}</span>` : ""}</label>
                  </div>
                  <label x-show="type !== 'text' &amp;&amp; type !== 'document'" class="fld"><span>Cover URL <small>(optional)</small></span><input type="url" x-model="coverUrl" :disabled="type === 'text'" placeholder="https://cdn…/cover.png" /></label>
                </div>
              </div>
              <div class="carousel-slides" role="list" aria-label="Media order" @keydown.escape.window="slideMenu=-1">
                <template x-for="(url, i) in allMedia()" :key="i">
                  <div class="carousel-slide" role="listitem" data-compose-slide>
                    <span class="media-thumb"><template x-if="mediaImage(url)"><img :src="url" alt="" /></template><template x-if="!mediaImage(url) &amp;&amp; !mediaDocument(url)">${icon("video", "ico", 22)}</template><template x-if="mediaDocument(url)">${icon("file", "ico", 22)}</template></span>
                    <span class="carousel-url"><b x-text="'Media ' + (i+1)"></b><small x-text="mediaDocument(url) ? docName(url) : url"></small></span>
                    <div class="carousel-actions" @click.outside="if (slideMenu===i) slideMenu=-1" :class="slideMenu===i ? 'open' : ''">
                      <button type="button" class="btn btn-sm carousel-more" aria-label="Media actions" :aria-expanded="slideMenu===i" @click="slideMenu=slideMenu===i ? -1 : i">⋯</button>
                      <div class="carousel-controls">
                        <button type="button" class="btn btn-sm" :aria-label="'Move media '+(i+1)+' up'" :disabled="i===0" @click="moveMedia(i,-1)">↑</button>
                        <button type="button" class="btn btn-sm" :aria-label="'Move media '+(i+1)+' down'" :disabled="i===allMedia().length-1" @click="moveMedia(i,1)">↓</button>
                        <button type="button" class="btn btn-sm" :aria-label="'Remove media '+(i+1)" @click="removeMedia(i)">Remove</button>
                      </div>
                    </div>
                  </div>
                </template>
              </div>
              <button type="button" x-show="type !== 'text'" class="btn btn-sm" :disabled="allMedia().length>=mediaLimit() || mediaBusy" @click="addOpen=!addOpen">Add media</button>
              <div x-show="type !== 'text' &amp;&amp; addOpen" x-cloak class="compose-media-add">
                <label class="fld"><span>Additional media URL</span><input type="url" x-model="additionalUrl" /></label>
                <button type="button" class="btn btn-sm" :disabled="!additionalUrl.trim() || mediaBusy" @click="addMedia(additionalUrl)">Add URL</button>
                <label class="fld"><span>Upload media</span><input type="file" :accept="(fbVideoBlocked() ? 'image/*' : 'image/*,video/*') + ',application/pdf,.pdf'" :disabled="mediaBusy" @change="uploadMedia($event.target.files[0]); $event.target.value=''" /></label>
                <button type="button" class="btn btn-sm" x-ref="mediaLibrary" :disabled="mediaBusy" @click="loadLibrary()">Media library</button>
                <p class="card-hint" x-show="fbVideoBlocked()" x-text="videoCarouselHint"></p>
                <p class="card-hint" role="status" x-show="libraryLoaded &amp;&amp; !library.length">No media in your library.</p>
                <div class="carousel-library">
                  <template x-for="m in library" :key="m.id">
                    <div class="carousel-library-item">
                      <button type="button" class="btn btn-sm" data-library-media :disabled="mediaBusy || allMedia().length>=mediaLimit() || (m.kind==='video' &amp;&amp; fbVideoBlocked())" :title="m.kind==='video' &amp;&amp; fbVideoBlocked() ? videoCarouselHint : ''" @click="addMedia(m.url,m.kind)"><span x-text="m.kind + ': ' + (m.kind === 'document' ? docName(m.url) : m.url)"></span></button>
                      <button type="button" class="btn btn-sm btn-danger" :aria-label="'Delete media ' + m.url" :disabled="mediaBusy"
                        @click="$store.ui.ask({ title: 'Delete media?', body: 'Permanently delete this file from your media library?', label: 'Delete media' }, () => deleteLibraryMedia(m))">Delete</button>
                    </div>
                  </template>
                </div>
              </div>
              <p class="card-hint" x-show="type === 'document'" x-cloak>LinkedIn takes one PDF up to 100 MB and 300 pages.</p>
              <p class="notice notice-info" role="status" x-show="mediaBusy" x-cloak>Preparing media…</p>
              <template x-if="mediaVideo(mediaUrl.trim())"><video hidden preload="metadata" :src="mediaUrl.trim()" @loadedmetadata="videoSec = $el.duration" @emptied="videoSec = 0"></video></template>
              <p class="notice notice-info" role="status" data-story-split x-show="storySplitNotice()" x-text="storySplitNotice()" x-cloak></p>
              <p class="notice notice-warn" role="status" x-show="mediaNotice || (type==='carousel' &amp;&amp; allMedia().length&lt;2)" x-text="mediaNotice || carouselMinHint" x-cloak></p>
            </div>
          </section>

          <section class="panel" x-show="brand" x-cloak>
            <div class="panel-head"><h3>Caption</h3><span class="panel-sub" x-text="capSub()"></span></div>
            <div class="compose-body">
              <label class="fld"><span>Title <small x-text="type === 'document' ? '(document title on LinkedIn)' : isOn('tiktok') &amp;&amp; ['image','carousel'].includes(type) ? '(TikTok photo title, max 90)' : '(internal)'">(internal)</small></span><input type="text" x-model="title" maxlength="200" placeholder="Internal title" required /></label>
              <label class="fld"><span>Post language</span><select x-model="language" aria-label="Post language">
                <option value="">Not set</option><option value="pl">Polski</option><option value="en">English</option>
              </select></label>
              <div class="cap-tabs">
                <button type="button" class="cap-tab" :class="capTab==='base' ? 'on' : ''" @click="capTab='base'">Base</button>
                <template x-for="p in selectedPlatforms()" :key="'cap-'+p.platform">
                  <button type="button" class="cap-tab" :class="capTab===p.platform ? 'on' : ''" @click="capTab=p.platform">
                    <span class="cap-glyph" :style="'color:'+p.color" x-html="p.glyph"></span><span x-text="p.name"></span>
                    <span class="cap-ov" x-show="hasOverride(p.platform)"></span>
                  </button>
                </template>
              </div>
              <div class="cap-edit">
                <textarea x-show="capTab==='base'" x-model="baseDescription" rows="4" placeholder="Write the caption every channel shares…"></textarea>
                <template x-for="p in selectedPlatforms()" :key="'ta-'+p.platform">
                  <textarea x-show="capTab===p.platform" x-model="sel[p.platform].override" rows="4" :placeholder="'Override for '+p.name+' — empty uses the base caption'"></textarea>
                </template>
                <div class="cap-foot"><span class="compose-counter" :class="capCount().over ? 'over' : ''"><span x-text="capCount().n"></span> / <span x-text="capCount().lim"></span></span></div>
              </div>
              <label class="fld"><span>Hashtags</span><input type="text" x-model="baseHashtags" placeholder="#ai #automation" /></label>
            </div>
          </section>

          <section class="panel" x-show="brand && autoTargets().length" x-cloak>
            <div class="panel-head"><h3>Automations</h3><span class="panel-sub">fire on publish</span></div>
            <div class="compose-body">
              <template x-for="p in autoTargets()" :key="'auto-'+p.platform">
                <details class="auto">
                  <summary>${icon("chevron", "auto-chev", 14)}<span class="auto-glyph" :style="'color:'+p.color" x-html="p.glyph"></span><span class="auto-t" x-text="p.name"></span><span class="auto-n" x-text="autoLabels(p.platform)"></span></summary>
                  <div class="auto-body">
                    <template x-if="canComment(p.platform) && licFirstComment">
                      <label class="fld"><span>First comment <small>(auto-posted under the post)</small></span><textarea x-model="sel[p.platform].firstComment" rows="2" :placeholder="canAutoReply(p.platform) ? 'e.g. 👇 Comment WORD and I\\'ll DM you the link' : 'e.g. 👇 Full guide: https://example.com'"></textarea>
                        <small class="compose-counter" x-show="commentOpt(p.platform)?.max" :class="commentOver(p.platform) ? 'over' : ''" x-text="size(p.platform, (sel[p.platform].firstComment || '').trim()) + ' / ' + commentOpt(p.platform)?.max"></small>
                        <small class="card-hint" x-show="commentOpt(p.platform)?.note" x-text="commentOpt(p.platform)?.note"></small></label>
                    </template>
                    <template x-if="canComment(p.platform) && !licFirstComment">${lockChip("First comment")}</template>
                    <template x-if="canStory(p.platform) && licAutoStory">
                      <div>
                        <label class="compose-toggle"><input type="checkbox" x-model="sel[p.platform].autoStory" /><span>Auto-Story — reshare this post to your Story on publish</span></label>
                        <label class="fld"><span>Story mode</span><select x-model="sel[p.platform].autoStoryMode" aria-label="Story mode">
                          <option value="">Use channel default</option><option value="card">Generated card</option><option value="media">Post media (first item)</option>
                        </select></label>
                      </div>
                    </template>
                    <template x-if="canStory(p.platform) && !licAutoStory">${lockChip("Auto-Story")}</template>
                    <template x-if="canAutoReply(p.platform) && p.platform !== 'tiktok'">
                      <div class="compose-autoreply">
                        <label class="compose-toggle"><input type="checkbox" x-model="sel[p.platform].arEnabled" /><span>Comment → DM — DM people who comment a keyword</span></label>
                        <template x-if="sel[p.platform].arEnabled">
                          <div class="auto-ar">
                            <label class="fld"><span>Keyword</span><input type="text" x-model="sel[p.platform].arKeyword" maxlength="100" placeholder="LINK" /></label>
                            <template x-if="hasSequences()">
                              <label class="fld"><span>Then</span><select x-model="sel[p.platform].arResponse"><option value="dm">Send a DM</option><option value="sequence">Enroll in a sequence</option></select></label>
                            </template>
                            <template x-if="sel[p.platform].arResponse !== 'sequence' || !hasSequences()">
                              <label class="fld"><span>Reply with</span><select x-model="sel[p.platform].arReplyMode" aria-label="Reply with"><option value="dm">DM only</option><option value="comment">Public reply under the comment</option><option value="both">Public reply + DM</option></select></label>
                            </template>
                            <template x-if="(sel[p.platform].arResponse !== 'sequence' || !hasSequences()) && sel[p.platform].arReplyMode !== 'dm'">
                              <label class="fld grow"><span>Public reply text</span><input type="text" x-model="sel[p.platform].arCommentText" maxlength="2000" placeholder="Sent you a DM 📩" /></label>
                            </template>
                            <template x-if="sel[p.platform].arResponse !== 'sequence' || !hasSequences()">
                              <label class="fld grow"><span>DM to send</span><input type="text" x-model="sel[p.platform].arDmText" maxlength="2000" placeholder="Here's the link you asked for…" /></label>
                            </template>
                            <template x-if="sel[p.platform].arResponse === 'sequence' && hasSequences()">
                              <label class="fld grow"><span>Sequence to enroll into</span>
                                <select x-model="sel[p.platform].arSequenceId">
                                  <option value="">— pick a sequence —</option>
                                  <template x-for="seq in sequences" :key="seq.id"><option :value="seq.id" :selected="seq.id === sel[p.platform].arSequenceId" x-text="seq.name"></option></template>
                                </select>
                              </label>
                            </template>
                          </div>
                        </template>
                      </div>
                    </template>
                    <template x-if="canAutoReply(p.platform) && p.platform === 'tiktok'">
                      <div class="compose-autoreply">
                        <label class="compose-toggle"><input type="checkbox" x-model="sel[p.platform].arEnabled" /><span>Comment → reply — answer people who comment a keyword</span></label>
                        <template x-if="sel[p.platform].arEnabled">
                          <div class="auto-ar">
                            <label class="fld"><span>Keyword</span><input type="text" x-model="sel[p.platform].arKeyword" maxlength="100" placeholder="LINK" /></label>
                            <label class="fld grow"><span>Public reply text</span><input type="text" x-model="sel[p.platform].arCommentText" maxlength="${TIKTOK_COMMENT_MAX}" placeholder="The link is in our bio" /></label>
                            <p class="notice notice-warn" role="status" x-show="!tt.allowComment">Comments are turned off for this video, so there is nothing to reply to until you allow comments in the TikTok settings.</p>
                          </div>
                        </template>
                      </div>
                    </template>
                  </div>
                </details>
              </template>
            </div>
          </section>

          <template x-if="sel.tiktok"><div x-effect="tt.photo = type === 'image' || type === 'carousel'; tt.document = type === 'document' || mediaDocument(mediaUrl.trim())">${tiktokPanel()}</div></template>
          <template x-if="sel.youtube">${youtubePanel()}</template>
          <template x-if="sel.instagram">
            <section class="panel instagram-panel" aria-label="Instagram publishing" x-show="isOn('instagram') &amp;&amp; !['story', 'text'].includes(type)">
              <div class="panel-head"><h3>Instagram</h3></div>
              <div class="compose-body">
                <template x-if="licCollaborators">
                  <fieldset class="ig-fields"><legend>Collaborators (up to 3)</legend>
                    <template x-for="i in [0, 1, 2]" :key="i"><label class="fld"><span x-text="'Collaborator ' + (i + 1)"></span><input type="text" x-model="sel.instagram.collaborators[i]" list="ig-collaborator-ideas" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="username" /></label></template>
                    <datalist id="ig-collaborator-ideas"><template x-for="name in collaboratorIdeas()" :key="name"><option :value="name"></option></template></datalist>
                  </fieldset>
                </template>
                <template x-if="!licCollaborators">${lockChip("Collaborators")}</template>
                <template x-for="(url, i) in allMedia()" :key="url + i">
                  <template x-if="igAlt(url)"><label class="fld"><span x-text="'Alt text for image ' + (i + 1)"></span><textarea x-model="sel.instagram.alt[url]" rows="2" maxlength="${2 * INSTAGRAM_ALT_TEXT_MAX}"></textarea></label></template>
                </template>
                <template x-if="igReel()">
                  <label class="fld"><span>Trial reel</span><select data-ps-raw x-model="sel.instagram.trialReel" aria-label="Trial reel">
                    <option value="">Off</option><option value="manual">Share to followers manually in the Instagram app</option><option value="performance">Share automatically if it performs well</option>
                  </select><small class="card-hint">Instagram requires a minimum number of followers for trial reels.</small></label>
                </template>
                <template x-if="igClash()">
                  <p class="notice notice-warn" role="status">${TRIAL_REEL_ALONE}</p>
                </template>
              </div>
            </section>
          </template>

          <div class="compose-pubbar" x-show="brand" x-cloak>
            <p class="notice notice-warn" role="status" x-show="scheduleNotice" x-text="scheduleNotice" x-cloak></p>
            <div class="seg">
              <button type="button" :class="publishMode==='draft' ? 'on' : ''" @click="publishMode='draft'">Draft</button>
              <button type="button" :class="publishMode==='now' ? 'on' : ''" @click="publishMode='now'">Publish now</button>
              <button type="button" :class="publishMode==='schedule' ? 'on' : ''" @click="publishMode='schedule'">Schedule</button>
            </div>
            <template x-if="publishMode==='schedule'">
              <label class="when">${icon("clock", "ico", 15)}<input type="datetime-local" aria-label="${t("compose.scheduleTime")}" x-model="scheduleAt" :min="minAt()" /></label>
            </template>
            <span class="pubbar-grow"></span>
            <button class="btn btn-primary" type="submit" x-bind:disabled="!canSubmit()" :title="isOn('tiktok') &amp;&amp; publishMode !== 'draft' ? tt.disclosureHint : ''" aria-describedby="compose-blockers"><span x-text="submitLabel()"></span>${icon("chevron", "ico", 14)}</button>
            <p class="muted compose-blockers" id="compose-blockers" role="status" x-show="blockers().length" x-text="'Still needed: ' + blockers().join(' · ')" x-cloak></p>
          </div>
        </form>

        <aside class="compose-preview" x-show="brand" x-cloak>
          <div class="panel-head" style="padding-left:0;padding-right:0;border:0"><h3>Live preview</h3><span class="panel-sub">per channel</span></div>
          <div class="pv-tabs">
            <template x-for="p in selectedPlatforms()" :key="'pv-'+p.platform">
              <button type="button" class="pv-tab" :class="pvKey()===p.platform ? 'on' : ''" :style="pvKey()===p.platform ? ('color:'+p.color) : ''" @click="pvTab=p.platform" :title="p.name" x-html="p.glyph"></button>
            </template>
          </div>
          <div class="device">
            <template x-if="!selectedPlatforms().length">
              <div class="pv-empty">Select at least one channel to preview.</div>
            </template>
            <template x-if="selectedPlatforms().length && pvPlatform()">
              <article class="pv-card">
                <header class="pv-head">
                  <span class="pv-av" :style="'background:'+pvPlatform().color" x-text="pvInitials()"></span>
                  <span class="pv-id"><span class="pv-nm" x-text="brands[brand].name"></span><span class="pv-hd" x-text="pvPlatform().label"></span></span>
                  <span class="pv-plat" x-html="pvPlatform().glyph"></span>
                </header>
                <div class="pv-media" x-show="type !== 'text' || allMedia().length">
                  <template x-if="previewImg()"><img :src="previewImg()" alt="" onerror="this.style.display='none'" /></template>
                  <template x-if="allMedia().length>1 &amp;&amp; mediaVideo(allMedia()[0])"><video :src="allMedia()[0]" controls muted playsinline preload="metadata"></video></template>
                  <template x-if="!previewImg() &amp;&amp; mediaUrl &amp;&amp; !mediaDocument(mediaUrl.trim()) &amp;&amp; !(allMedia().length>1 &amp;&amp; mediaVideo(allMedia()[0]))">${icon("video", "ico", 30)}</template>
                  <template x-if="!previewImg() &amp;&amp; mediaDocument(mediaUrl.trim())">${docThumb("mediaUrl.trim()")}</template>
                  <template x-if="!previewImg() && !mediaUrl">${icon("image", "ico", 30)}</template>
                </div>
                <div class="carousel-preview" x-show="allMedia().length>1"><span data-carousel-count x-text="'1 / ' + allMedia().length"></span><div class="carousel-strip"><template x-for="(url,i) in allMedia()" :key="i"><span class="media-thumb"><template x-if="mediaImage(url)"><img :src="url" alt="" /></template><template x-if="!mediaImage(url) &amp;&amp; !mediaDocument(url)">${icon("video", "ico", 16)}</template><template x-if="mediaDocument(url)">${icon("file", "ico", 16)}</template></span></template></div></div>
                <p class="pv-cap" x-text="captionFor(pvKey()) || 'No caption'"></p>
                <div class="pv-foot">${heartGlyph}${icon("comment", "ico", 17)}${icon("send", "ico", 17)}<span class="compose-counter ct" :class="over(pvKey()) ? 'over' : ''"><span x-text="count(pvKey())"></span> / <span x-text="limit(pvKey())"></span></span></div>
              </article>
            </template>
          </div>
        </aside>
      </div>
      <script id="ps-compose-draft" type="application/json">${raw(JSON.stringify(draftId ? { ...(draft as object), draftId } : draft ?? null).replace(/</g, "\\u003c"))}</script>
      <script id="ps-compose-data" type="application/json">${raw(json)}</script>
      <script id="ps-compose-seq" type="application/json">${raw(seqJson)}</script>
      ${tiktokPanelScript()}
      ${youtubePanelScript()}
      ${composeScript()}`,
  });
}

/** A saved content item of this workspace, by the id from the address or the form. */
async function findDraft(id: string, workspaceId: string) {
  return z.string().uuid().safeParse(id).success ? getContent(id, workspaceId) : undefined;
}

/** The saved draft in the shape of a submitted form, to fill Compose with it. */
function draftPayload(row: NonNullable<Awaited<ReturnType<typeof findDraft>>>) {
  let urls = row.media_urls as string[];
  // A video draft saved with a cover but no video stores the cover alone.
  if (urls.length === 1 && VIDEO_TYPES.has(row.content_type ?? "") && /\.(png|jpe?g|gif|webp|avif)(\?|$)/i.test(urls[0]!)) urls = ["", urls[0]!];
  return {
    brand: row.profile?.trim(), title: row.title, contentType: row.content_type ?? undefined,
    // A single item is stored as [media, cover]; a carousel as its slides.
    ...(row.content_type === "carousel" || urls.length > 2 ? { mediaUrls: urls } : { mediaUrl: urls[0], coverUrl: urls[1] }),
    baseDescription: row.base_description, baseHashtags: row.base_hashtags,
  };
}

export function registerCompose(r: Hono, guard: MiddlewareHandler): void {
  r.get("/compose", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.redirect("/login");
    const lic = await getInstanceLicense();
    const draftId = c.req.query("draft");
    const row = draftId === undefined ? undefined : await findDraft(draftId, a.workspaceId);
    if (draftId !== undefined && !row) return c.text("not found", 404);
    if (row && (row.status !== "draft" || row.posts.length)) return c.redirect(`/content/${row.id}`);
    return c.html(await composePage(await brandsData(a.workspaceId), lic.features, lic.products, await loadActiveSequences(a.workspaceId), undefined, row && draftPayload(row), false, row?.id));
  });

  r.post("/compose", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const form = await c.req.parseBody();
    const lic = await getInstanceLicense();
    const row = form.draft === undefined ? undefined : await findDraft(String(form.draft), a.workspaceId);
    if (form.draft !== undefined && !row) return c.text("not found", 404);
    const draftId = row?.id;
    const entry = z.uuid().safeParse(form.entry).data;
    const show = async (error: string, status: 400 | 409 | 422, filled: unknown, mediaError = false) =>
      c.html(await composePage(await brandsData(a.workspaceId), lic.features, lic.products, await loadActiveSequences(a.workspaceId), error, filled ?? (row && draftPayload(row)), mediaError, draftId, entry), status);
    let json: unknown;
    try { json = JSON.parse(String(form.payload ?? "{}")); } catch { json = null; }
    const result = composeSchema.safeParse(json);
    if (!result.success) {
      const issues = result.error.issues;
      const fixable = issues.every((issue) => {
        const field = issue.path.filter((part) => typeof part === "string").join(".");
        if (field === "publish.at" || issue.code === "too_big" || [MEDIA_URL_MSG, ADD_MEDIA_MSG, ARTICLE_URL_MSG, CHOOSE_CHANNEL_MSG, CAPTION_MSG, TEXT_MEDIA_MSG].includes(issue.message)) return true;
        if (issue.code === "custom" && issue.params?.fixable) return true;
        if (issue.code === "too_small") return field === "title" || field === "brand";
        if (field.startsWith("posts.instagram")) return true;
        return issue.code === "invalid_value" && (field === "contentType" || field === "posts.platform");
      });
      const msg = fixable ? formErrorText({ error: { details: issues } }, "Check the form and try again.") : "Could not read the form — please try again.";
      return show(msg, fixable ? 422 : 400, fixable ? json : undefined, issues.some(i => ["mediaUrl", "mediaUrls"].includes(String(i.path[0]))));
    }
    const parsed = result.data;
    if (!await getBrand(a.workspaceId, parsed.brand)) {
      return show("Choose an existing brand.", 422, parsed);
    }
    try { await validateComposeCarousel(parsed, a.workspaceId); }
    catch (e) {
      if (!(e instanceof ApiError)) throw e;
      return show(e.message, 422, parsed);
    }
    const mode = parsed.publish?.mode ?? "draft";
    const tik = parsed.posts.find((p) => p.platform === "tiktok");
    let consentChannelId: string | undefined;
    if (tik && mode !== "draft") {
      let error = "";
      if (!tik.tiktokConsent) error = "Confirm this TikTok submission before sending.";
      else if (parsed.contentType && !["video", "reel", "short", "image", "carousel"].includes(parsed.contentType)) error = "TikTok requires a video or photos.";
      else {
        const channel = await resolveChannelForBrandPlatform(a.workspaceId, parsed.brand, "tiktok");
        if (!channel || channel.id !== tik.tiktokChannelId) error = "The TikTok channel changed. Review and confirm the current creator.";
        else {
          consentChannelId = channel.id;
          const result = await getTikTokCreatorInfo(a.workspaceId, channel.id).catch(() => null);
          if (!result || result.status !== "available") error = "TikTok cannot accept posts right now. Try again later.";
          else if (tik.tiktokPublishMode === "direct") {
            const info = result.creator_info;
            if (!tik.tiktokPrivacyLevel || !info.privacy_level_options.includes(tik.tiktokPrivacyLevel)) error = "Choose an available TikTok privacy level.";
            else if (tik.tiktokDisclosure && !tik.tiktokBrandContentToggle && !tik.tiktokBrandOrganicToggle) error = "Select at least one disclosure option.";
            else if (tik.tiktokBrandContentToggle && tik.tiktokPrivacyLevel === "SELF_ONLY") error = "Branded content visibility cannot be set to private";
            else if ((info.comment_disabled && tik.tiktokDisableComment === false) || (info.duet_disabled && tik.tiktokDisableDuet === false) || (info.stitch_disabled && tik.tiktokDisableStitch === false)) error = "TikTok interaction settings changed. Review and confirm again.";
          }
        }
      }
      if (error) return show(error, 400, draftId ? parsed : undefined);
    }
    let saved: Awaited<ReturnType<typeof composeContent>>;
    try { saved = await composeContent(parsed, a.workspaceId, draftId); }
    catch (e) {
      if (!(e instanceof ApiError) || (e.status !== 409 && e.status !== 422)) throw e;
      return show(e.message, e.status, parsed);
    }
    const { contentId, postIds } = saved;
    if (entry) {
      const stored = (getCookie(c, STORED_ENTRIES) ?? "").split(".").filter((id) => z.uuid().safeParse(id).success);
      setCookie(c, STORED_ENTRIES, [entry, ...stored].slice(0, 20).join("."), { path: "/compose", sameSite: "Lax", secure: env.APP_URL.startsWith("https://"), maxAge: 30 * 86400 });
    }
    if (consentChannelId && tik) {
      await recordTikTokConsent(a.workspaceId, { type: "user", id: a.userId }, "content", contentId, {
        channelId: consentChannelId, postIds, mode, at: mode === "schedule" ? parsed.publish?.at : null,
        settings: tiktokPostSettings.parse(tik),
      }, parsed);
    }
    if (mode === "now" || mode === "schedule") {
      const when = parsed.publish?.mode === "schedule" ? parsed.publish.at : "now";
      const failed = (await publishPosts(postIds, when, a.workspaceId)).filter((res) => !res.ok).length;
      if (failed) return c.redirect(`/content/${contentId}?failed=${failed}`, 303);
    }
    return c.redirect(`/content/${contentId}`, 303);
  });
}
