import { classifyHttp } from "./http";
import { beforeSend } from "@/lib/platforms/errors";
import { instagramInsightsConnector } from "@/lib/insights/instagram/transport";
import { FACEBOOK_VIDEO_CAROUSEL_HINT } from "@/lib/platforms/facebook-video-carousel";
import type { TokenSet } from "./types";
import type {
  AccountInfo,
  FormatCapability,
  Provider,
  PublishHandle,
  SourceInfo,
  SubAccount,
} from "./types";
import { PermanentError, TokenInvalidError, TransientError, UnconfirmedPublishError, type PublishPhase } from "./errors";
import { GRAPH_API_BASE, IG_GRAPH_BASE } from "@/lib/platforms/constants";
import { getConfig } from "@/lib/settings/config";
import { safeFetch } from "@/lib/media/ssrf";
import { assertAllowedHost } from "./follow";
import { readProviderCover } from "./download";
import { asString, pagePostHandle } from "./util";

// PSA50: hosts Meta returns for paging + resumable uploads (graph.facebook.com, rupload.facebook.com, …).
const META_HOSTS = ["facebook.com", "fbcdn.net"];

/**
 * PSA10: debug_token MUST use this app's token (`app_id|app_secret`), never the master token itself.
 * Without app creds the only option would be to echo the master token, and then debug_token merely
 * confirms it's *a* valid Meta token — ANY Meta token from ANY app would pass and PostStack would mint
 * + persist Page tokens from it. So we hard-require app creds for the managed connection.
 */
async function debugTokenAccessToken(): Promise<string> {
  const id = await getConfig("META_APP_ID");
  const secret = await getConfig("META_APP_SECRET");
  if (!id || !secret) {
    throw new TokenInvalidError("Meta managed connection requires META_APP_ID + META_APP_SECRET");
  }
  return `${id}|${secret}`;
}

export function classifyMetaError(
  status: number,
  error?: { code?: number; message?: string; error_subcode?: number; error_user_msg?: string },
  phase: PublishPhase = "commit_uncertain", // PSA36
  response?: Response,
) {
  // Instagram refusals of a collaborator or a trial reel: its own sentence says what to change, and
  // code 10 here is about the account's size, not a missing permission.
  if (error?.error_user_msg && [2207018, 2207081].includes(error.error_subcode!)) return new PermanentError(`Instagram: ${error.error_user_msg}`);
  return classifyHttp(status, error?.message, phase, { provider: "meta", body: { error }, headers: response?.headers });
}

/** A publishing step's failure. A 2xx that neither names a result nor says no may still be live, and so may a 503. */
function commitError(network: "Facebook" | "Instagram", res: Response, body: { success?: boolean; error?: { code?: number; message?: string } }) {
  return res.status === 503 || (res.ok && body.success !== false && !body.error?.code && !body.error?.message)
    ? new UnconfirmedPublishError(network, res.status)
    : classifyMetaError(res.status, body.error, "commit_uncertain", res);
}

// Single source of truth for the Graph API version (constants.ts). The publishing layer MUST stay in
// lockstep with the inbound/messaging layer — a divergent hardcoded version is exactly the drift the
// version-bump probe (VPROBE1) exists to catch.
const GRAPH = GRAPH_API_BASE;

/**
 * IGFU1: choose the Instagram publish transport. A channel connected ONLY via Instagram Business
 * Login carries an IG-Login token (`messagingToken`) and an EMPTY Facebook page token — publish via
 * `graph.instagram.com` (IG_GRAPH_BASE) with that token, exactly the way IGML4's `messagingTransport`
 * routes the messaging surface. Any channel that still has a Facebook page token keeps publishing on
 * `graph.facebook.com` with that token, byte-for-byte unchanged (the managed / FB-login path). Only
 * the Instagram media-container flow uses this — the Facebook-Page branch above is never affected.
 */
function igPublishTransport(tokens: TokenSet): { base: string; token: string } {
  if (tokens.messagingToken && !tokens.accessToken) {
    return { base: IG_GRAPH_BASE, token: tokens.messagingToken };
  }
  return { base: GRAPH, token: tokens.accessToken };
}

const CAPABILITIES: FormatCapability[] = [
  {
    format: "reel",
    media: { min: 1, max: 1, kinds: ["video"] },
    video: { maxDurationSec: 90, aspectRatios: ["9:16"] },
    caption: { maxLength: 2200, required: false },
    mediaIngestion: "pull_url",
  },
  {
    format: "feed_post",
    media: { min: 1, max: 1, kinds: ["image", "video"] },
    caption: { maxLength: 2200, required: false },
    mediaIngestion: "pull_url",
  },
  {
    format: "story",
    media: { min: 1, max: 1, kinds: ["image", "video"] },
    mediaIngestion: "pull_url",
  },
  {
    format: "carousel",
    media: { min: 2, max: 10, kinds: ["image", "video"] },
    caption: { maxLength: 2200, required: false },
    mediaIngestion: "pull_url",
  },
];

/** A Page takes longer descriptions than Instagram, and posts of text alone. Reels keep the shared limit. */
const FACEBOOK_CAPTION_MAX = 63_206;
const FACEBOOK_CAPABILITIES: FormatCapability[] = [
  ...CAPABILITIES.map(cap => cap.format === "feed_post" || cap.format === "carousel"
    ? { ...cap, caption: { maxLength: FACEBOOK_CAPTION_MAX, required: false } } : cap),
  { format: "text", media: { min: 0, max: 0, kinds: [] }, caption: { maxLength: FACEBOOK_CAPTION_MAX, required: true }, mediaIngestion: "pull_url" },
];

/** The first http(s) address of a message, without the punctuation that ends a sentence or bracket around it. */
function firstLink(text: string): string | undefined {
  let link = /https?:\/\/[^\s<>"]+/i.exec(text)?.[0];
  // A ")" that closes a "(" inside the address belongs to it.
  while (link && /[.,;:!?'”“’»…)\]}]$/.test(link) && !(link.endsWith(")") && link.split("(").length >= link.split(")").length)) link = link.slice(0, -1);
  return link && URL.canParse(link) ? link : undefined;
}

/** Set a custom FB video thumbnail (best-effort — video is already created). */
async function setFacebookThumbnail(
  videoId: string,
  coverUrl: string | undefined,
  accessToken: string,
): Promise<void> {
  if (!coverUrl) return;
  try {
    const img = await safeFetch(coverUrl); // SSRF guard — coverUrl is caller-supplied
    if (!img.ok) {
      await img.body?.cancel().catch(() => {}); // release the streamed socket — body is never read here
      return;
    }
    const form = new FormData();
    const bytes = await readProviderCover(img); // PSA52: cap the cover download
    form.set("source", new Blob([bytes]));
    form.set("is_preferred", "true");
    form.set("access_token", accessToken);
    await fetch(`${GRAPH}/${videoId}/thumbnails`, { method: "POST", body: form });
  } catch {
    /* best-effort */
  }
}

/** A /videos upload returns the video id, but comment webhooks (and so auto-reply rules) carry the
 *  video's Page post `<page>_<post>`; Graph has `post_id` right after the upload (recorded 0.8 s).
 *  Best-effort: the video is already created, so a failed lookup keeps the (commentable) video id. */
async function facebookVideoPostHandle(pageId: string, videoId: string, encodedToken: string): Promise<string> {
  try {
    const res = await fetch(`${GRAPH}/${videoId}?fields=post_id&access_token=${encodedToken}`);
    const postId = res.ok ? asString(((await res.json().catch(() => ({}))) as { post_id?: unknown }).post_id) : undefined;
    return postId ? pagePostHandle(pageId, postId) : videoId;
  } catch {
    return videoId;
  }
}

/** Poll an IG media container until it reports FINISHED (images resolve fast; bounded by env). Throws
 *  PermanentError on ERROR and TransientError if it's still processing after the window (pre_commit —
 *  nothing is public until media_publish, so the caller may safely re-run). */
async function pollContainerFinished(containerId: string, encodedToken: string, base: string = GRAPH): Promise<void> {
  const attempts = Number(process.env.META_PUBLISH_POLL_ATTEMPTS ?? 60);
  const delayMs = Number(process.env.META_PUBLISH_POLL_DELAY_MS ?? 3000);
  for (let i = 0; i < attempts; i++) {
    const st = await fetch(`${base}/${containerId}?fields=status_code&access_token=${encodedToken}`);
    const stj = (await st.json().catch(() => ({}))) as { status_code?: string; error?: { code?: number; message?: string } };
    if (!st.ok) throw classifyMetaError(st.status, stj.error, "pre_commit", st);
    if (stj.status_code === "FINISHED") return;
    if (stj.status_code === "ERROR" || stj.status_code === "EXPIRED") throw new PermanentError("Meta container processing failed");
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new TransientError("Meta container still processing after poll window", "pre_commit");
}

async function pollFacebookVideo(id: string, token: string, uploadOnly = false): Promise<void> {
  const attempts = Number(process.env.META_PUBLISH_POLL_ATTEMPTS ?? 60);
  const delayMs = Number(process.env.META_PUBLISH_POLL_DELAY_MS ?? 3000);
  for (let i = 0; i < attempts; i++) {
    const res = await fetch(`${GRAPH}/${id}?fields=status&access_token=${encodeURIComponent(token)}`, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    const data = (await res.json().catch(() => ({}))) as { status?: { video_status?: string; uploading_phase?: { status?: string } }; error?: { code?: number; message?: string } };
    if (!res.ok) throw classifyMetaError(res.status, data.error, "pre_commit", res);
    if (uploadOnly ? data.status?.uploading_phase?.status === "complete" : data.status?.video_status === "ready") return;
    if (data.status?.video_status === "error" || data.status?.uploading_phase?.status === "error") throw new PermanentError("Meta video processing failed");
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  throw new TransientError("Meta video still processing after poll window", "pre_commit");
}

/** Container parameters for the saved Instagram options; empty without them. `index` = the file's position. */
function igOptions(options: Record<string, unknown> | undefined, on: { post?: boolean; index?: number; reel?: boolean }): Record<string, string> {
  const logins = options?.collaborators;
  const alt = on.index === undefined ? undefined : (options?.altTexts as (string | null)[] | undefined)?.[on.index];
  const trial = on.reel ? options?.trialReel : undefined;
  return {
    ...(on.post && Array.isArray(logins) && logins.length ? { collaborators: JSON.stringify(logins) } : {}),
    ...(alt ? { alt_text: alt } : {}),
    ...(trial ? { trial_params: JSON.stringify({ graduation_strategy: trial === "performance" ? "SS_PERFORMANCE" : "MANUAL" }) } : {}),
  };
}

/** Children remain unpublished until the final call; Instagram containers expire automatically. */
async function publishCarousel(args: Parameters<Provider["publish"]>[0], facebook: boolean): Promise<PublishHandle> {
  const { request, mediaUrls, mediaKinds, accountId, tokens } = args;
  if (mediaUrls.length < 2 || mediaUrls.length > 10 || request.media.length !== mediaUrls.length) {
    throw new PermanentError("Meta carousel requires 2–10 media items");
  }
  if (mediaKinds?.length !== mediaUrls.length || mediaKinds.some(kind => kind !== "image" && kind !== "video")) {
    throw new PermanentError("Meta carousel requires a registry kind for every media item");
  }
  if (facebook && mediaKinds.includes("video") && args.channelMetadata?.video_carousel !== "available") throw new PermanentError(FACEBOOK_VIDEO_CAROUSEL_HINT);
  const { base, token } = facebook ? { base: GRAPH, token: tokens.accessToken } : igPublishTransport(tokens);
  const ids: string[] = [];
  const cleanup = async () => {
    if (!facebook) return;
    for (const id of ids) {
      try {
        const res = await fetch(`${base}/${id}`, { method: "DELETE", body: new URLSearchParams({ access_token: token }) });
        await res.body?.cancel();
      } catch { /* Unpublished photos also expire automatically. */ }
    }
  };
  const create = async (path: string, values: Record<string, string>, phase: PublishPhase): Promise<string> => {
    const res = await fetch(`${base}/${path}`, { method: "POST", body: new URLSearchParams({ ...values, access_token: token }) });
    const data = (await res.json().catch(() => null) ?? {}) as { id?: unknown; error?: { code?: number; message?: string } };
    const id = asString(data.id);
    if (phase === "commit_uncertain" && (!res.ok || !id)) throw commitError(facebook ? "Facebook" : "Instagram", res, data);
    if (!res.ok) throw classifyMetaError(res.status, data.error, phase, res);
    if (!id) throw new TransientError("Meta carousel returned no id", phase);
    return id;
  };
  let parent: string | undefined;
  try {
    for (const [index, url] of mediaUrls.entries()) {
      const id = await create(`${accountId}/${facebook ? (mediaKinds[index] === "video" ? "videos" : "photos") : "media"}`, facebook
        ? { ...(mediaKinds[index] === "video" ? { file_url: url } : { url }), published: "false" }
        : { is_carousel_item: "true", ...(mediaKinds[index] === "video" ? { media_type: "VIDEO", video_url: url } : { image_url: url, ...igOptions(request.options, { index }) }) }, "pre_commit");
      ids.push(id);
      if (facebook && mediaKinds[index] === "video") await pollFacebookVideo(id, token);
      if (!facebook) await pollContainerFinished(id, encodeURIComponent(token), base);
    }
    if (!facebook) {
      parent = await create(`${accountId}/media`, {
        media_type: "CAROUSEL", children: ids.join(","),
        ...(request.caption ? { caption: request.caption } : {}),
        ...(typeof request.options?.aiDisclosed === "boolean" ? { is_ai_generated: String(request.options.aiDisclosed) } : {}),
        ...igOptions(request.options, { post: true }),
      }, "pre_commit");
      await pollContainerFinished(parent, encodeURIComponent(token), base);
    }
  } catch (error) {
    await cleanup();
    if (error instanceof PermanentError || error instanceof TokenInvalidError || error instanceof TransientError) throw error;
    throw new TransientError("Meta carousel preparation interrupted", "pre_commit");
  }
  let handle: string;
  try {
    handle = await create(`${accountId}/${facebook ? "feed" : "media_publish"}`, facebook
      ? { attached_media: JSON.stringify(ids.map(id => ({ media_fbid: id }))), published: String(request.options?.published !== false), ...(request.caption ? { message: request.caption } : {}) }
      : { creation_id: parent! }, "commit_uncertain");
  } catch (error) {
    // Keep attachments after an uncertain commit; deleting them could alter an accepted post.
    if (error instanceof PermanentError || error instanceof TokenInvalidError) await cleanup();
    throw error;
  }
  if (facebook) return { providerHandle: pagePostHandle(accountId, handle) };
  let url: string | undefined;
  try {
    const res = await fetch(`${base}/${handle}?fields=permalink&access_token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(10_000) });
    const data = (await res.json().catch(() => ({}))) as { permalink?: unknown };
    if (res.ok && typeof data.permalink === "string" && /^https?:\/\//i.test(data.permalink)) url = data.permalink;
  } catch { /* Publication already succeeded. */ }
  return { providerHandle: handle, ...(url ? { url } : {}) };
}

export const metaProvider: Provider = {
  insights: (platform) => platform === "instagram" ? instagramInsightsConnector : undefined,
  id: "meta",
  label: "Meta (Facebook / Instagram)",
  capabilities: (platform, channel) => (platform === "facebook" ? FACEBOOK_CAPABILITIES : CAPABILITIES).map(cap => platform === "facebook" && channel?.video_carousel !== "available" && cap.format === "carousel"
    ? { ...cap, media: { ...cap.media, kinds: ["image"] } } : cap),
  connectionModes: () => ["manual_token", "oauth"],
  // Meta long-lived / System User tokens are not refreshed via a grant; reconnect instead.
  requiresTokenRefresh: () => false,

  async healthCheck(tokens: TokenSet): Promise<AccountInfo> {
    const res = await fetch(
      `${GRAPH}/me?fields=id,name,picture.width(96).height(96)&access_token=${encodeURIComponent(tokens.accessToken)}`,
    );
    if (res.ok) {
      const data = (await res.json()) as { id?: unknown; name?: string; picture?: { data?: { url?: string } } };
      const accountId = asString(data.id); // PSA51
      if (!accountId) throw new PermanentError("Meta health-check returned no account id");
      return { accountId, displayName: data.name, avatarUrl: data.picture?.data?.url };
    }
    const body = (await res.json().catch(() => ({}))) as {
      error?: { code?: number; message?: string };
    };
    const code = body.error?.code;
    if (res.status === 400 || res.status === 401 || code === 190 || code === 102 || code === 467) {
      throw new TokenInvalidError(`Meta token invalid: ${body.error?.message ?? res.status}`);
    }
    throw new TransientError(`Meta health-check transient failure: ${res.status}`);
  },

  // Plan 05+: Meta tokens are not refreshable; reconnect is required.
  async refreshToken(): Promise<TokenSet> {
    throw new TokenInvalidError("Meta tokens are not refreshable — reconnect required");
  },

  // Plan 10: managed connection — one master token mints + manages per-Page tokens.
  supportsSources: () => true,

  async inspectSource(master: TokenSet): Promise<SourceInfo> {
    const at = encodeURIComponent(await debugTokenAccessToken()); // throws unless app creds are configured
    const res = await fetch(
      `${GRAPH}/debug_token?input_token=${encodeURIComponent(master.accessToken)}&access_token=${at}`,
    );
    const body = (await res.json().catch(() => ({}))) as {
      data?: {
        app_id?: string;
        type?: string;
        user_id?: string;
        data_access_expires_at?: number;
        scopes?: string[];
        is_valid?: boolean;
      };
      error?: { code?: number; message?: string };
    };
    if (!res.ok || !body.data || body.data.is_valid === false) {
      if (res.ok) throw new TokenInvalidError("Meta master token is not valid");
      throw classifyMetaError(res.status, body.error, "commit_uncertain", res);
    }
    // PSA10: the token must belong to THIS app, else a foreign-app token could mint our Page tokens.
    if (body.data.app_id !== process.env.META_APP_ID) {
      throw new TokenInvalidError("Meta token belongs to a different app");
    }
    const dae = body.data.data_access_expires_at;
    return {
      providerAccountId: body.data.user_id ?? "",
      type: body.data.type,
      dataAccessExpiresAt: dae && dae > 0 ? new Date(dae * 1000).toISOString() : undefined,
      scopes: body.data.scopes,
    };
  },

  async enumerateSubAccounts(master: TokenSet): Promise<SubAccount[]> {
    const token = encodeURIComponent(master.accessToken);
    let next: string | undefined = `${GRAPH}/me/accounts?fields=name,access_token,instagram_business_account%7Bid,username%7D&limit=100&access_token=${token}`;
    const subs: SubAccount[] = [];
    for (let guard = 0; next && guard < 20; guard++) {
      assertAllowedHost(next, META_HOSTS); // PSA50: the paging URL carries the token in its query
      const res = await fetch(next);
      const body = (await res.json().catch(() => ({}))) as {
        data?: Array<{
          id?: unknown;
          name?: string;
          access_token?: string;
          instagram_business_account?: { id?: unknown; username?: string };
        }>;
        paging?: { next?: string };
        error?: { code?: number; message?: string };
      };
      if (!res.ok || !body.data) throw classifyMetaError(res.status, body.error, "commit_uncertain", res);
      for (const p of body.data) {
        if (!p.access_token) continue;
        const pageId = asString(p.id); // PSA55 (PSA51 class): skip a malformed page entry
        if (!pageId) continue;
        const pageToken: TokenSet = { accessToken: p.access_token };
        subs.push({
          platform: "meta",
          providerAccountId: pageId,
          displayName: p.name,
          token: pageToken,
          metadata: { subKind: "facebook_page" },
        });
        const igId = asString(p.instagram_business_account?.id);
        if (igId) {
          subs.push({
            platform: "meta",
            providerAccountId: igId,
            displayName: p.instagram_business_account?.username ?? p.name,
            token: pageToken, // IG publishes with its linked Page's token
            metadata: { subKind: "instagram" },
          });
        }
      }
      next = body.paging?.next;
    }
    return subs;
  },

  async publish(args): Promise<PublishHandle> {
    const { tokens, accountId, request, mediaUrls } = args;
    const token = encodeURIComponent(tokens.accessToken);
    const url = mediaUrls[0];

    // Facebook Page (METAPUB1): route by channelMetadata.subKind, or options.target override.
    // FB pulls from file_url (no domain verification). published=false = unpublished (library).
    const sub = args.channelMetadata?.subKind;
    const isFacebook =
      sub === "facebook_page" ||
      request.options?.target === "facebook" ||
      request.options?.target === "facebook_page";
    if (request.format === "story") {
      const kind = args.mediaKinds?.[0] ?? request.options?.mediaKind ?? "image";
      if (request.media.length !== 1 || mediaUrls.length !== 1 || !url || (kind !== "image" && kind !== "video")) throw new PermanentError("meta: Story requires one image or video");
      return metaProvider.publishStory!({ tokens, accountId, mediaUrl: url, mediaKind: kind,
        channelMetadata: { ...args.channelMetadata, subKind: isFacebook ? "facebook_page" : "instagram" } });
    }
    if (request.format === "carousel") return publishCarousel(args, isFacebook);
    if (isFacebook) {
      const published = request.options?.published !== false; // default true
      const coverUrl = typeof request.options?.coverUrl === "string" ? request.options.coverUrl : undefined;

      if (request.format === "text") {
        const message = request.caption ?? "";
        const link = firstLink(message);
        const body = new URLSearchParams({ message, ...(link ? { link } : {}), published: String(published), access_token: tokens.accessToken });
        const res = await fetch(`${GRAPH}/${accountId}/feed`, { method: "POST", body });
        const j = (await res.json().catch(() => null) ?? {}) as { id?: unknown; error?: { code?: number; message?: string } };
        const handle = asString(j.id);
        if (!res.ok || !handle) throw commitError("Facebook", res, j);
        return { providerHandle: handle };
      }

      if (request.format === "reel") {
        // FB Reels: start -> upload (file_url) -> finish
        const start = await fetch(
          `${GRAPH}/${accountId}/video_reels?upload_phase=start&access_token=${token}`,
          { method: "POST" },
        );
        const sj = (await start.json().catch(() => ({}))) as {
          video_id?: string;
          upload_url?: string;
          error?: { code?: number; message?: string };
        };
        if (!start.ok || !sj.video_id || !sj.upload_url) throw classifyMetaError(start.status, sj.error, "commit_uncertain", start);
        assertAllowedHost(sj.upload_url, META_HOSTS); // PSA50: don't send the OAuth token to a non-Meta host
        const up = await fetch(sj.upload_url, {
          method: "POST",
          headers: { authorization: `OAuth ${tokens.accessToken}`, file_url: url ?? "" },
        });
        if (!up.ok) throw classifyMetaError(up.status, undefined, "commit_uncertain", up);
        const finUrl =
          `${GRAPH}/${accountId}/video_reels?upload_phase=finish&video_id=${sj.video_id}` +
          `&video_state=${published ? "PUBLISHED" : "DRAFT"}` +
          `${request.caption ? `&description=${encodeURIComponent(request.caption)}` : ""}` +
          `&access_token=${token}`;
        const fin = await fetch(finUrl, { method: "POST" });
        const fj = (await fin.json().catch(() => ({}))) as {
          success?: boolean;
          post_id?: unknown;
          error?: { code?: number; message?: string };
        };
        if (!fin.ok || fj.success === false) throw classifyMetaError(fin.status, fj.error, "commit_uncertain", fin);
        const reelPost = asString(fj.post_id);
        const handle = reelPost ? pagePostHandle(accountId, reelPost) : asString(sj.video_id); // PSA51
        if (!handle) throw classifyMetaError(fin.status, fj.error, "commit_uncertain", fin);
        await setFacebookThumbnail(sj.video_id, coverUrl, tokens.accessToken);
        return { providerHandle: handle };
      }

      if (request.format === "feed_post" && request.options?.mediaKind === "image") {
        const body = new URLSearchParams({
          url: url ?? "",
          ...(request.caption ? { caption: request.caption } : {}),
          published: String(published),
          access_token: tokens.accessToken,
        });
        const res = await fetch(`${GRAPH}/${accountId}/photos`, { method: "POST", body });
        const j = (await res.json().catch(() => null) ?? {}) as {
          id?: unknown;
          post_id?: unknown;
          error?: { code?: number; message?: string };
        };
        const handle = asString(j.post_id) ?? asString(j.id); // PSA51
        if (!res.ok || !handle) throw commitError("Facebook", res, j);
        return { providerHandle: handle };
      }

      // default FB: video via file_url
      const body = new URLSearchParams({
        file_url: url ?? "",
        ...(request.caption ? { description: request.caption } : {}),
        published: String(published),
        access_token: tokens.accessToken,
      });
      const res = await fetch(`${GRAPH}/${accountId}/videos`, { method: "POST", body });
      const j = (await res.json().catch(() => null) ?? {}) as {
        id?: unknown;
        error?: { code?: number; message?: string };
      };
      const videoId = asString(j.id); // PSA51
      if (!res.ok || !videoId) throw commitError("Facebook", res, j);
      await setFacebookThumbnail(videoId, coverUrl, tokens.accessToken); // best-effort cover
      return { providerHandle: await facebookVideoPostHandle(accountId, videoId, token) };
    }

    if (request.format === "reel" || request.format === "feed_post") {
      const isReel = request.format === "reel";
      // IGFU1: route the IG container flow to graph.instagram.com with the IG-Login token when the
      // channel has no Facebook page token; otherwise stay on graph.facebook.com with the FB token.
      const { base: igBase, token: igRawToken } = igPublishTransport(tokens);
      const igToken = encodeURIComponent(igRawToken);
      // Cover/thumbnail (reels): cover_url (public image) wins over thumb_offset (frame ms).
      const coverUrl = typeof request.options?.coverUrl === "string" ? request.options.coverUrl : undefined;
      const thumbOffset =
        typeof request.options?.thumbOffset === "number" ? request.options.thumbOffset : undefined;
      // 1) create media container. IG image feed posts take `image_url` (Meta rejects a bare `url`
      // with #100 "The parameter image_url is required" — same param the Story path uses); reels take
      // `video_url` with media_type REELS.
      // AIDISC1: Instagram's self-disclosure field, published-worker-normalized to one boolean (see
      // lib/ai-disclosure/mapping.ts). Facebook Page publishing has no equivalent field, so this only
      // ever runs on the IG branch below. Carousel disclosure is set on its parent container.
      const aiDisclosed =
        typeof request.options?.aiDisclosed === "boolean" ? request.options.aiDisclosed : undefined;
      const createBody = new URLSearchParams({
        ...(isReel ? { media_type: "REELS", video_url: url ?? "" } : { image_url: url ?? "" }),
        ...(request.caption ? { caption: request.caption } : {}),
        ...(isReel && coverUrl ? { cover_url: coverUrl } : {}),
        ...(isReel && !coverUrl && thumbOffset !== undefined ? { thumb_offset: String(thumbOffset) } : {}),
        ...(aiDisclosed !== undefined ? { is_ai_generated: String(aiDisclosed) } : {}),
        ...igOptions(request.options, { post: true, reel: isReel, index: isReel ? undefined : 0 }),
        access_token: igRawToken,
      });
      const create = await fetch(`${igBase}/${accountId}/media`, { method: "POST", body: createBody });
      const created = (await create.json().catch(() => ({}))) as {
        id?: unknown;
        error?: { code?: number; message?: string };
      };
      // PSA36: container-create is pre-commit — nothing is public until step 3, so a transient here is safe to retry.
      const containerId = asString(created.id); // PSA51: a non-string id would coerce to "[object Object]" downstream
      if (!create.ok || !containerId) throw classifyMetaError(create.status, created.error, "pre_commit", create);

      // 2) poll container status until FINISHED (IG processes async — observed ~60-90s for a reel).
      const attempts = Number(process.env.META_PUBLISH_POLL_ATTEMPTS ?? 60);
      const delayMs = Number(process.env.META_PUBLISH_POLL_DELAY_MS ?? 3000);
      let finished = false;
      for (let i = 0; i < attempts; i++) {
        const st = await fetch(`${igBase}/${containerId}?fields=status_code&access_token=${igToken}`);
        const stj = (await st.json().catch(() => ({}))) as { status_code?: string };
        if (stj.status_code === "FINISHED") {
          finished = true;
          break;
        }
        if (stj.status_code === "ERROR") throw new PermanentError("Meta container processing failed");
        await new Promise((r) => setTimeout(r, delayMs)); // back off; don't hammer
      }
      // Never publish a half-processed container — make the worker retry later instead. Pre-commit
      // (we never reached step 3), so the retry can safely re-run the whole publish (PSA36).
      if (!finished) throw new TransientError("Meta container still processing after poll window", "pre_commit");

      // 3) publish the container
      const pub = await fetch(`${igBase}/${accountId}/media_publish`, {
        method: "POST",
        body: new URLSearchParams({ creation_id: containerId, access_token: igRawToken }),
      });
      const pubj = (await pub.json().catch(() => null) ?? {}) as {
        id?: unknown;
        error?: { code?: number; message?: string };
      };
      const handle = asString(pubj.id); // PSA51
      if (!pub.ok || !handle) throw commitError("Instagram", pub, pubj);
      return { providerHandle: handle };
    }

    throw new PermanentError(`meta.publish does not support format '${request.format}' yet`);
  },

  // STORY1: publish a pre-rendered 9:16 image as a Story. The image lives at a public URL (our CAS
  // bucket); the platform pulls it. No interactive overlays are possible via the API — the card is
  // composed server-side (StoryRenderer) and published flat.
  async publishStory(args): Promise<PublishHandle> {
    const { tokens, accountId, mediaUrl } = args;
    const isFacebook = args.channelMetadata?.subKind === "facebook_page";

    if (isFacebook && args.mediaKind === "video") {
      const edge = `${GRAPH}/${accountId}/video_stories`;
      const start = await beforeSend(fetch(`${edge}?upload_phase=start&access_token=${encodeURIComponent(tokens.accessToken)}`, { method: "POST" }));
      const init = await start.json().catch(() => ({})) as { video_id?: string; upload_url?: string; error?: { code?: number; message?: string } };
      if (!start.ok || !init.video_id || !init.upload_url) throw classifyMetaError(start.status, init.error, "pre_commit", start);
      assertAllowedHost(init.upload_url, META_HOSTS);
      const upload = await beforeSend(fetch(init.upload_url, { method: "POST", redirect: "error", headers: { authorization: `OAuth ${tokens.accessToken}`, file_url: mediaUrl } }));
      const uploaded = await upload.json().catch(() => ({})) as { success?: boolean; error?: { code?: number; message?: string } };
      if (!upload.ok || uploaded.success === false) throw classifyMetaError(upload.status, uploaded.error, "pre_commit", upload);
      await beforeSend(pollFacebookVideo(init.video_id, tokens.accessToken, true));
      const finish = await fetch(`${edge}?upload_phase=finish&video_state=PUBLISHED&video_id=${encodeURIComponent(init.video_id)}&access_token=${encodeURIComponent(tokens.accessToken)}`, { method: "POST" });
      const result = (await finish.json().catch(() => null) ?? {}) as { success?: boolean; post_id?: unknown; error?: { code?: number; message?: string } };
      if (!finish.ok || result.success !== true) throw commitError("Facebook", finish, result);
      return { providerHandle: asString(result.post_id) ?? init.video_id };
    }
    if (isFacebook) {
      // FB Page Story (photo): upload an UNPUBLISHED photo, then promote it to a photo story. The
      // story image must NOT already be in a published post — our card is a fresh, separate file.
      const photoRes = await beforeSend(fetch(`${GRAPH}/${accountId}/photos`, {
        method: "POST",
        body: new URLSearchParams({ url: mediaUrl, published: "false", access_token: tokens.accessToken }),
      }));
      const photoJson = (await photoRes.json().catch(() => ({}))) as {
        id?: unknown;
        error?: { code?: number; message?: string };
      };
      const photoId = asString(photoJson.id);
      // Photo upload is pre-commit — a story isn't visible until photo_stories below.
      if (!photoRes.ok || !photoId) throw classifyMetaError(photoRes.status, photoJson.error, "pre_commit", photoRes);

      const storyRes = await fetch(`${GRAPH}/${accountId}/photo_stories`, {
        method: "POST",
        body: new URLSearchParams({ photo_id: photoId, access_token: tokens.accessToken }),
      });
      const storyJson = (await storyRes.json().catch(() => null) ?? {}) as {
        success?: boolean;
        post_id?: unknown;
        id?: unknown;
        error?: { code?: number; message?: string };
      };
      const handle = asString(storyJson.post_id) ?? asString(storyJson.id);
      if (!storyRes.ok || storyJson.success === false || !handle) throw commitError("Facebook", storyRes, storyJson);
      return { providerHandle: handle };
    }

    // Instagram Story: create a STORIES container from the image, poll, then publish.
    // IGFU1: same single-login routing as the feed/reel path — graph.instagram.com + IG-Login token
    // for an IG-Login-only channel; graph.facebook.com + FB page token otherwise (unchanged).
    const { base: igBase, token: igRawToken } = igPublishTransport(tokens);
    const igToken = encodeURIComponent(igRawToken);
    const create = await beforeSend(fetch(`${igBase}/${accountId}/media`, {
      method: "POST",
      body: new URLSearchParams({ media_type: "STORIES", [args.mediaKind === "video" ? "video_url" : "image_url"]: mediaUrl, access_token: igRawToken }),
    }));
    const created = (await create.json().catch(() => ({}))) as {
      id?: unknown;
      error?: { code?: number; message?: string };
    };
    const containerId = asString(created.id);
    if (!create.ok || !containerId) throw classifyMetaError(create.status, created.error, "pre_commit", create);

    await beforeSend(pollContainerFinished(containerId, igToken, igBase));

    const pub = await fetch(`${igBase}/${accountId}/media_publish`, {
      method: "POST",
      body: new URLSearchParams({ creation_id: containerId, access_token: igRawToken }),
    });
    const pubj = (await pub.json().catch(() => null) ?? {}) as {
      id?: unknown;
      error?: { code?: number; message?: string };
    };
    const handle = asString(pubj.id);
    if (!pub.ok || !handle) throw commitError("Instagram", pub, pubj);
    return { providerHandle: handle };
  },
};
