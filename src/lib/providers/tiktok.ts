import { oauthCredentials } from "./oauth-credentials";
import { z } from "zod";
import type { TokenSet } from "./types";
import type { AccountInfo, FormatCapability, Provider, PublishHandle, PublishRequest } from "./types";
import { queryCreatorInfo, type CreatorInfoResult } from "./tiktok-creator-info";
import { PermanentError, ConfirmationRequiredError, TransientError, TokenInvalidError, ProviderError, UnconfirmedPublishError } from "./errors";
import { classifyHttp, oauth2Refresh } from "./http";
import { sourceSize, sourceRange, UPLOAD_CHUNK } from "./range-source";
import { asString } from "./util";
import { safeFetch } from "@/lib/media/ssrf";
import type { ConnectedAccount } from "@/lib/platforms/base";
import { fromTokenSet } from "./token-codec";
import { zernioCreatorInfo, zernioFind, zernioHealth, zernioPublish, zernioStatus, type ZernioDirectOptions } from "./zernio";

const API = "https://open.tiktokapis.com/v2";

export async function connectTikTokToken(input: { access_token: string; refresh_token: string; client_key: string; client_secret: string }): Promise<ConnectedAccount[]> {
  const tokens: TokenSet = { accessToken: input.access_token, refreshToken: input.refresh_token, issuerClientKey: input.client_key, issuerClientSecret: input.client_secret };
  const original = await tiktokProvider.healthCheck(tokens).catch(err => {
    if (!(err instanceof TokenInvalidError)) throw err;
    return undefined;
  });
  // Refresh also verifies the issuing app and establishes the remaining lifetime of pasted tokens.
  const refreshed = { ...tokens, ...await tiktokProvider.refreshToken(tokens) };
  if (!refreshed.expiresAt) throw new PermanentError("TikTok returned no token expiry");
  const account = await tiktokProvider.healthCheck(refreshed);
  if (original && original.accountId !== account.accountId) throw new PermanentError("TikTok tokens identify different accounts");
  return [{ platformId: account.accountId, displayName: account.displayName || account.accountId, username: account.handle, tokens: fromTokenSet(refreshed) }];
}

const directOptions = z.object({
  privacyLevel: z.string().min(1),
  disableComment: z.boolean().default(true),
  disableDuet: z.boolean().default(true),
  disableStitch: z.boolean().default(true),
  brandContentToggle: z.boolean().default(false),
  brandOrganicToggle: z.boolean().default(false),
  coverTimestampMs: z.number().int().min(0).max(2147483647).optional(),
  aiDisclosed: z.boolean().optional(),
});

export function isVerifiedPullUrl(videoUrl: string): boolean {
  const prefix = process.env.TIKTOK_PULL_URL_PREFIX;
  if (!prefix) return false;
  try {
    const configured = new URL(prefix);
    const video = new URL(videoUrl);
    if (configured.protocol !== "https:" || configured.username || configured.password || configured.search || configured.hash) return false;
    if (video.username || video.password || video.hash || video.origin !== configured.origin) return false;
    const path = configured.pathname;
    return video.pathname === path || video.pathname.startsWith(path.endsWith("/") ? path : `${path}/`);
  } catch {
    return false;
  }
}

const CAPS: FormatCapability[] = [
  {
    format: "video",
    media: { min: 1, max: 1, kinds: ["video"] },
    video: { maxDurationSec: 600, aspectRatios: ["9:16", "1:1", "16:9"] },
    caption: { maxLength: 2200, required: false },
    mediaIngestion: "pull_url",
  },
  // Photo Post (developers.tiktok.com/doc/content-posting-api-reference-photo-post, read 2026-11-11):
  // up to 35 PULL_FROM_URL images, WebP/JPEG ≤20 MB, ≤1080p; description ≤4000 UTF-16 units.
  ...(["image", "carousel"] as const).map((format): FormatCapability => ({
    format,
    media: { min: format === "image" ? 1 : 2, max: format === "image" ? 1 : 35, kinds: ["image"] },
    image: { maxSizeMB: 20 },
    caption: { maxLength: 4000, required: false },
    title: { maxLength: 90, required: false },
    mediaIngestion: "pull_url",
  })),
];

export const isTikTokPhotoFormat = (format: string) => format === "image" || format === "carousel";
/** Our own pre-check: the media URL is outside the configured prefix. */
export const TIKTOK_PHOTO_DOMAIN_MSG = "TikTok photos require media hosted under the configured TIKTOK_PULL_URL_PREFIX; this media URL is outside it (see docs/DEPLOY.md).";
/** TikTok's refusal: the prefix itself is not verified for the app's current mode (Sandbox and Production verify separately). */
export const TIKTOK_URL_UNVERIFIED_MSG = "TikTok rejected the media URL (url_ownership_unverified): verify this URL prefix in the TikTok developer portal under URL properties, for the app mode in use (Sandbox and Production are verified separately).";

/** Photo posts only support PULL_FROM_URL; reject before any TikTok call. */
export function assertTikTokPhotoUrls(urls: string[]) {
  if (!urls.length || !urls.every(isVerifiedPullUrl)) throw new PermanentError(TIKTOK_PHOTO_DOMAIN_MSG);
}

export function validateTikTokSubmission(creator: CreatorInfoResult, optionsInput: unknown, durationSec?: number | null, photo = false) {
  if (creator.status === "cannot_post_now") {
    throw new ConfirmationRequiredError(`${creator.message} (${creator.reason})`);
  }
  const parsed = directOptions.safeParse(optionsInput);
  if (!parsed.success) throw new ConfirmationRequiredError(`tiktok: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const options = parsed.data;
  const info = creator.creator_info;
  if (!info.privacy_level_options.includes(options.privacyLevel)) {
    throw new ConfirmationRequiredError("tiktok: privacyLevel is not allowed by the creator");
  }
  if (options.brandContentToggle && options.privacyLevel === "SELF_ONLY") {
    throw new ConfirmationRequiredError("tiktok: Branded content visibility cannot be set to private");
  }
  if (photo) {
    if (info.comment_disabled && !options.disableComment) throw new ConfirmationRequiredError("TikTok interaction settings changed. Review and confirm again.");
    return options;
  }
  const duration = durationSec;
  const creatorLimit = info.max_video_post_duration_sec;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0 || !creatorLimit) {
    throw new ConfirmationRequiredError("tiktok: video duration or creator duration limit unavailable; register media with duration and try again");
  }
  const maxDuration = Math.min(CAPS[0]!.video!.maxDurationSec!, creatorLimit);
  if (duration > maxDuration) throw new ConfirmationRequiredError(`tiktok: video duration exceeds ${maxDuration} seconds`);
  for (const [disabled, selected] of [[info.comment_disabled, options.disableComment], [info.duet_disabled, options.disableDuet], [info.stitch_disabled, options.disableStitch]]) {
    if (disabled && !selected) throw new ConfirmationRequiredError("TikTok interaction settings changed. Review and confirm again.");
  }
  return options;
}

export const tiktokProvider: Provider = {
  id: "tiktok",
  label: "TikTok",
  capabilities: () => CAPS,
  connectionModes: () => ["oauth", "manual_token"],
  requiresTokenRefresh: () => true,

  async oauthConfig() {
    const { clientId, clientSecret } = await oauthCredentials("tiktok");
    if (!clientId || !clientSecret) return undefined;
    return {
      authorizeUrl: "https://www.tiktok.com/v2/auth/authorize/",
      tokenUrl: `${API}/oauth/token/`,
      scopes: ["user.info.basic", "video.upload", "video.publish"],
      clientId,
      clientSecret,
      clientIdParam: "client_key", // TikTok uses client_key, not client_id
      scopeSeparator: ",",
    };
  },

  async refreshToken(tokens: TokenSet): Promise<TokenSet> {
    if (tokens.zernioAccountId) return tokens; // a Zernio API key does not expire
    const hasIssuer = tokens.issuerClientKey !== undefined || tokens.issuerClientSecret !== undefined;
    if (hasIssuer && (!tokens.issuerClientKey || !tokens.issuerClientSecret)) throw new TokenInvalidError("TikTok issuer credentials incomplete — reconnect required");
    const credentials = hasIssuer
      ? { clientId: tokens.issuerClientKey!, clientSecret: tokens.issuerClientSecret! }
      : await oauthCredentials("tiktok");
    try {
      return await oauth2Refresh({
        provider: "tiktok",
        tokenUrl: `${API}/oauth/token/`,
        ...credentials,
        refreshToken: tokens.refreshToken ?? "",
        clientIdParam: "client_key",
      });
    } catch (err) {
      if (err instanceof TokenInvalidError) {
        const reason = err.message.includes("invalid_client") ? "application credentials rejected (invalid_client)" : err.message.includes("invalid_grant") ? "refresh token invalid_grant" : "token rejected";
        throw new TokenInvalidError(`TikTok: ${reason} — reconnect required`);
      }
      if (err instanceof ProviderError) { err.message = "TikTok token refresh failed"; throw err; }
      throw new TransientError("TikTok token refresh unavailable", "pre_commit");
    }
  },

  async healthCheck(tokens: TokenSet): Promise<AccountInfo> {
    if (tokens.zernioAccountId) return zernioHealth(tokens);
    const res = await fetch(`${API}/user/info/?fields=open_id,display_name`, {
      headers: { authorization: `Bearer ${tokens.accessToken}` },
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => ({}))) as {
      data?: { user?: { open_id?: string; display_name?: string } };
      error?: { code?: string };
    };
    if (res.status === 401 || json.error?.code === "access_token_invalid") throw new TokenInvalidError("Reconnect the TikTok channel");
    if (!res.ok) throw classifyHttp(res.status, "TikTok user info unavailable", "pre_commit", { headers: res.headers });
    if (json.error?.code !== "ok") throw new PermanentError("TikTok user info rejected");
    const id = json.data?.user?.open_id;
    if (typeof id !== "string" || !id) throw new PermanentError("TikTok user info returned no account");
    let handle: string | undefined;
    try {
      const creator = await queryCreatorInfo(tokens.accessToken);
      const username = creator.status === "available" ? creator.creator_info.creator_username : undefined;
      if (typeof username === "string" && username) handle = username;
    } catch {
      // Best-effort: a creator_info failure must never fail the health check / connect.
    }
    return {
      accountId: id,
      displayName: typeof json.data?.user?.display_name === "string" ? json.data.user.display_name : undefined,
      ...(handle ? { handle } : {}),
    };
  },

  publishLookup({ accessToken, zernioAccountId }) {
    return zernioAccountId ? (publishKey, knownId) => zernioFind(accessToken, zernioAccountId, publishKey, knownId) : undefined;
  },

  async publishStatus(tokens, handle) {
    if (tokens.zernioAccountId) return zernioStatus(tokens, handle);
    let res: Response;
    let json: unknown;
    try {
      res = await fetch(`${API}/post/publish/status/fetch/`, {
        method: "POST", headers: { Authorization: `Bearer ${tokens.accessToken}`, "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ publish_id: handle.providerHandle }), redirect: "error", signal: AbortSignal.timeout(10_000),
      });
      // TikTok returns int64 ids as JSON numbers; preserve their decimal digits before parsing.
      const body = await res.text();
      json = JSON.parse(body.replace(/("publicaly_available_post_id"\s*:\s*\[)([\d\s,]*)(\])/g,
        (_match, start: string, ids: string, end: string) => start + ids.replace(/\d+/g, '"$&"') + end));
    } catch { throw new TransientError("TikTok status unavailable. Try again later."); }
    const parsed = z.object({ data: z.object({ status: z.string(), publicaly_available_post_id: z.array(z.string().regex(/^\d+$/)).optional(), fail_reason: z.string().optional() }).optional(), error: z.object({ code: z.string(), message: z.string().optional() }) }).safeParse(json);
    if (parsed.success && parsed.data.error.code === "access_token_invalid") throw new TokenInvalidError("Reconnect the TikTok channel");
    if (!res.ok) throw classifyHttp(res.status, undefined, "commit_uncertain", { headers: res.headers, provider: "tiktok", body: json });
    if (!parsed.success) throw new TransientError("TikTok status unavailable. Try again later.");
    const data = parsed.data.data;
    if (data?.status === "FAILED") return { state: "failed", error: `TikTok: ${data.fail_reason || parsed.data.error.message || "TikTok processing failed"} (code: ${parsed.data.error.code})` };
    if (parsed.data.error.code !== "ok") throw new TransientError(`TikTok: ${parsed.data.error.message || "TikTok status unavailable. Try again later."} (code: ${parsed.data.error.code})`);
    if (!data) throw new TransientError("TikTok status unavailable. Try again later.");
    if (data.status === "PUBLISH_COMPLETE") return { state: "published", ...(data.publicaly_available_post_id?.[0] ? { postId: data.publicaly_available_post_id[0] } : {}) };
    if (data.status === "SEND_TO_USER_INBOX") return { state: "published" };
    return { state: "accepted" };
  },

  async publish({ tokens, request, mediaUrls, mediaKinds, mediaDurationsSec, publishKey, beforeSend }): Promise<PublishHandle> {
    if (tokens.zernioAccountId) {
      const photo = isTikTokPhotoFormat(request.format);
      if (!photo && request.format !== "video") throw new PermanentError(`tiktok: unsupported format '${request.format}'`);
      if (photo && mediaKinds?.some((kind) => kind !== "image")) throw new PermanentError("tiktok: photo posts accept images only");
      let direct: ZernioDirectOptions | undefined;
      if (request.options?.publishMode === "direct") {
        if (photo && request.options.aiDisclosed === true) throw new PermanentError("TikTok does not accept the AI-generated label on a photo posted through Zernio. Send it to the TikTok inbox and set the label there.");
        const creator = await zernioCreatorInfo(tokens.accessToken, tokens.zernioAccountId, photo);
        direct = validateTikTokSubmission(creator, request.options, mediaDurationsSec?.[0], photo);
      }
      return zernioPublish({ tokens, request, mediaUrls, publishKey, beforeSend, direct });
    }
    if (isTikTokPhotoFormat(request.format)) return publishPhotos(tokens.accessToken, request, mediaUrls, mediaKinds);
    if (request.format !== "video") {
      throw new PermanentError(`tiktok: unsupported format '${request.format}'`);
    }
    const videoUrl = mediaUrls[0] ?? "";
    const direct = request.options?.publishMode === "direct";
    let postInfo: Record<string, unknown> | undefined;
    if (direct) {
      const creator = await queryCreatorInfo(tokens.accessToken);
      const options = validateTikTokSubmission(creator, request.options, mediaDurationsSec?.[0]);
      postInfo = {
        title: request.caption ?? "",
        privacy_level: options.privacyLevel,
        disable_comment: options.disableComment,
        disable_duet: options.disableDuet,
        disable_stitch: options.disableStitch,
        brand_content_toggle: options.brandContentToggle,
        brand_organic_toggle: options.brandOrganicToggle,
        ...(options.coverTimestampMs !== undefined ? { video_cover_timestamp_ms: options.coverTimestampMs } : {}),
        ...(options.aiDisclosed !== undefined ? { is_aigc: options.aiDisclosed } : {}),
      };
    }
    const usePull = isVerifiedPullUrl(videoUrl);
    // Inbox takes no post_info; Direct Post requires creator-selected settings.
    const endpoint = direct ? "/post/publish/video/init/" : "/post/publish/inbox/video/init/";

    const headers = {
      authorization: `Bearer ${tokens.accessToken}`,
      "content-type": "application/json",
    };

    let sourceInfo: Record<string, unknown>;
    let size = 0, chunk = 0, count = 0;
    if (usePull) {
      sourceInfo = { source: "PULL_FROM_URL", video_url: videoUrl };
    } else {
      size = await sourceSize(videoUrl);
      chunk = Math.min(size, UPLOAD_CHUNK); count = Math.max(1, Math.floor(size / chunk));
      sourceInfo = { source: "FILE_UPLOAD", video_size: size, chunk_size: chunk, total_chunk_count: count };
    }

    const initBody: Record<string, unknown> = { source_info: sourceInfo };
    if (postInfo) initBody.post_info = postInfo;

    const { publishId, uploadUrl } = await initPost(endpoint, headers, initBody);

    // Upload sequentially; the final part includes the trailing bytes.
    if (!usePull) {
      if (!uploadUrl) {
        throw new PermanentError("tiktok: init returned no upload_url for FILE_UPLOAD");
      }
      for (let i = 0; i < count; i++) {
        const first = i * chunk, last = i === count - 1 ? size - 1 : first + chunk - 1;
        const videoBytes = await sourceRange(videoUrl, first, last, size);
        const put = await safeFetch(uploadUrl, {
          method: "PUT",
          headers: {
            "content-type": "video/mp4",
            "content-length": String(videoBytes.length),
            "content-range": `bytes ${first}-${last}/${size}`,
          },
          body: videoBytes,
        });
        // The PUT response body is never read (we only check status) — cancel it so the streamed
        // socket isn't held open until the inactivity timeout.
        const putFailed = !put.ok;
        await put.body?.cancel().catch(() => {});
        // A 403 means upload_url expired (valid one hour); nothing is posted before the last chunk.
        if (put.status === 403) throw new TransientError("tiktok: upload URL expired", "pre_commit");
        if (putFailed) throw classifyHttp(put.status, `tiktok: chunk upload failed (${put.status})`, "commit_uncertain", { headers: put.headers, provider: "tiktok" });
      }
    }

    return { providerHandle: publishId, processing: true };
  },
};

async function initPost(endpoint: string, headers: Record<string, string>, body: Record<string, unknown>) {
  const init = await fetch(`${API}${endpoint}`, { method: "POST", headers, body: JSON.stringify(body) });
  const initJson = (await init.json().catch(() => ({}))) as {
    data?: { publish_id?: unknown; upload_url?: string };
    error?: { code?: string; message?: string };
  };
  const publishId = asString(initJson.data?.publish_id); // PSA51
  const code = initJson.error?.code ?? "";
  if (!init.ok || !publishId || (code && code !== "ok")) {
    // When TikTok pulls the file itself, this init alone can create the post.
    const pulls = (body.source_info as { source?: string }).source === "PULL_FROM_URL";
    if (pulls && (init.status >= 500 || (init.ok && (!code || code === "ok")))) throw new UnconfirmedPublishError("TikTok", init.status);
    if (["spam_risk_too_many_posts", "spam_risk_user_banned_from_posting", "reached_active_user_cap", "privacy_level_option_mismatch"].includes(code)) {
      throw new ConfirmationRequiredError(`TikTok: ${initJson.error?.message || "Cannot accept posts right now. Try again later and confirm again."} (code: ${code})`);
    }
    if (code === "url_ownership_unverified") throw new PermanentError(TIKTOK_URL_UNVERIFIED_MSG);
    const msg = initJson.error?.message || code || `tiktok init failed (${init.status})`;
    throw classifyHttp(init.ok ? 400 : init.status, msg, "pre_commit", { provider: "tiktok", headers: init.headers, body: initJson }); // PSA36: init creates no post yet
  }
  return { publishId, uploadUrl: initJson.data?.upload_url };
}

async function publishPhotos(accessToken: string, request: PublishRequest, mediaUrls: string[], mediaKinds?: string[]): Promise<PublishHandle> {
  if (mediaKinds?.some((kind) => kind !== "image")) throw new PermanentError("tiktok: photo posts accept images only");
  assertTikTokPhotoUrls(mediaUrls);
  const direct = request.options?.publishMode === "direct";
  if ((request.title?.length ?? 0) > 90 || (request.caption?.length ?? 0) > 4000) throw new PermanentError("TikTok photos require title ≤90 and description ≤4000 UTF-16 units");
  const postInfo: Record<string, unknown> = { description: request.caption ?? "", ...(request.title ? { title: request.title } : {}) };
  let aiDisclosed: boolean | undefined;
  if (direct) {
    const options = validateTikTokSubmission(await queryCreatorInfo(accessToken), request.options, null, true);
    Object.assign(postInfo, {
      privacy_level: options.privacyLevel,
      disable_comment: options.disableComment,
      brand_content_toggle: options.brandContentToggle,
      brand_organic_toggle: options.brandOrganicToggle,
    });
    aiDisclosed = options.aiDisclosed;
  }
  const { publishId } = await initPost("/post/publish/content/init/", { authorization: `Bearer ${accessToken}`, "content-type": "application/json; charset=UTF-8" }, {
    media_type: "PHOTO",
    post_mode: direct ? "DIRECT_POST" : "MEDIA_UPLOAD",
    post_info: postInfo,
    source_info: { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: mediaUrls },
    ...(aiDisclosed !== undefined ? { is_aigc: aiDisclosed } : {}),
  });
  // TikTok downloads asynchronously; the publish worker polls status/fetch until a final state.
  return { providerHandle: publishId, processing: true };
}
