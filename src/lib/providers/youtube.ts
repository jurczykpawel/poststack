import { youtubeInsightsConnector } from "@/lib/insights/youtube/transport";
import { oauthCredentials } from "./oauth-credentials";
import { sourceSize } from "./range-source";
import { uploadYouTube } from "./youtube-upload";
import type { TokenSet } from "./types";
import type { AccountInfo, FormatCapability, Provider, PublishHandle } from "./types";
import { PermanentError, TokenInvalidError } from "./errors";
import { classifyHttp, oauth2Refresh } from "./http";
import { assertAllowedHost } from "./follow";
import { readProviderCover } from "./download";
import { asString } from "./util";
import { safeFetch } from "@/lib/media/ssrf";
import { getConfig } from "@/lib/settings/config";

const CAPS: FormatCapability[] = [
  {
    format: "short",
    media: { min: 1, max: 1, kinds: ["video"] },
    video: { maxDurationSec: 180, orientation: "square_or_vertical" },
    title: { maxLength: 100, required: true },
    caption: { maxLength: 5000, required: false },
    mediaIngestion: "resumable_upload",
  },
  {
    format: "video",
    media: { min: 1, max: 1, kinds: ["video"] },
    title: { maxLength: 100, required: true },
    caption: { maxLength: 5000, required: false },
    mediaIngestion: "resumable_upload",
  },
];

/** The privacy a YouTube upload gets: the requested one, else private (safe default). */
export function youtubePrivacy(options: Record<string, unknown> | undefined): string {
  return typeof options?.privacyStatus === "string" ? options.privacyStatus : "private";
}

export const youtubeProvider: Provider = {
  id: "youtube",
  label: "YouTube",
  capabilities: () => CAPS,
  connectionModes: () => ["oauth"],
  requiresTokenRefresh: () => true,
  insights: (platform) => platform === "youtube" ? youtubeInsightsConnector : undefined,

  async oauthConfig() {
    const { clientId, clientSecret } = await oauthCredentials("youtube");
    if (!clientId || !clientSecret) return undefined;
    const scopes = [
      "https://www.googleapis.com/auth/youtube.upload",
      "https://www.googleapis.com/auth/youtube.readonly",
    ];
    return {
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scopes: ["openid", ...scopes],
      requiredScopes: scopes,
      googleIdentity: true,
      clientId,
      clientSecret,
      // access_type=offline → durable refresh_token; prompt=consent forces it; select_account shows the
      // account chooser so you can pick the Google account that actually owns the YouTube channel
      // (otherwise Google silently reuses a logged-in account that may have no channel → 401).
      extraAuthParams: { access_type: "offline", prompt: "select_account consent" },
    };
  },

  // A channel connected in the dashboard belongs to the GOOGLE_CLIENT_* app, one connected through
  // /api/oauth/connect/youtube to the YOUTUBE_CLIENT_* app: try each configured app in that order.
  async refreshToken(tokens: TokenSet): Promise<TokenSet> {
    const dashboard = { clientId: await getConfig("GOOGLE_CLIENT_ID"), clientSecret: await getConfig("GOOGLE_CLIENT_SECRET") };
    const direct = await oauthCredentials("youtube");
    const apps = [dashboard, direct].filter((app) => app.clientId && app.clientSecret);
    if (apps.length === 2 && direct.clientId === dashboard.clientId && direct.clientSecret === dashboard.clientSecret) apps.pop();
    if (!apps.length) throw new Error("YouTube access cannot be renewed: set the Google OAuth Client ID and Secret in Settings → Integrations.");

    let dead: TokenInvalidError | undefined;
    let refused: unknown;
    for (const app of apps) {
      try {
        return await oauth2Refresh({ provider: "youtube", tokenUrl: "https://oauth2.googleapis.com/token", ...app, refreshToken: tokens.refreshToken ?? "" });
      } catch (err) {
        if (err instanceof TokenInvalidError) dead ??= err;
        else if (err instanceof PermanentError && /\b(unauthorized_client|invalid_request)$/.test(err.message)) refused = err;
        else throw err;
      }
    }
    throw dead ?? refused;
  },

  async healthCheck(tokens: TokenSet): Promise<AccountInfo> {
    // Auth MUST be the Bearer header — Google removed the `?access_token=` query-param method, which
    // now 401s (that broke every YouTube reconnect). `publish` already uses the header.
    const res = await fetch("https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true", {
      headers: { authorization: `Bearer ${tokens.accessToken}` },
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = res.statusText || String(res.status);
      let reason = "";
      try {
        const e = (JSON.parse(text) as { error?: { message?: string; errors?: { reason?: string }[] } }).error;
        reason = e?.errors?.[0]?.reason ?? "";
        msg = e?.message ?? msg;
      } catch { /* non-json body */ }
      // The usual reconnect failure: the chosen Google account simply has no YouTube channel (Google
      // 401s `youtubeSignupRequired`). Give an actionable message instead of a bare "Unauthorized".
      if (reason === "youtubeSignupRequired") {
        msg = "this Google account has no YouTube channel — Reconnect and choose the Google account that owns the channel";
      }
      console.error("[youtube healthCheck]", res.status, reason || msg, "tokenLen=" + (tokens.accessToken ?? "").length);
      throw classifyHttp(res.status, msg, "commit_uncertain", { headers: res.headers, provider: "youtube", body: { error: { message: msg, errors: [{ reason }] } } });
    }
    type Thumb = { url?: string };
    let json: { items?: { id: string; snippet?: { title?: string; customUrl?: string; thumbnails?: { default?: Thumb; medium?: Thumb } } }[] } = {};
    try { json = JSON.parse(text); } catch { /* leave empty → 404 below */ }
    const item = json.items?.[0];
    const accountId = asString(item?.id); // PSA51
    if (!accountId) throw classifyHttp(404, "no channel for token");
    // accountId = the canonical channel id (UC…); displayName = channel title; avatar = channel thumbnail.
    // customUrl is the human-readable @handle (e.g. "@techskills") — stored in metadata for display.
    const thumbs = item?.snippet?.thumbnails;
    return {
      accountId,
      displayName: item?.snippet?.title,
      avatarUrl: thumbs?.default?.url ?? thumbs?.medium?.url,
      handle: item?.snippet?.customUrl,
    };
  },

  async publish({ tokens, request, mediaUrls, uploadSession, saveUploadSession }): Promise<PublishHandle> {
    if (request.format !== "short" && request.format !== "video") {
      throw new PermanentError(`youtube: unsupported format '${request.format}'`);
    }
    const videoUrl = mediaUrls[0] ?? "";

    const size = await sourceSize(videoUrl);

    const opts = request.options ?? {};
    const privacyStatus = youtubePrivacy(opts);
    const localizations = opts.localizations && typeof opts.localizations === "object" ? opts.localizations : undefined;
    const defaultLanguage = typeof opts.defaultLanguage === "string" ? opts.defaultLanguage : undefined;
    // YouTube rejects localizations when the video has no default language to translate from.
    if (localizations && !defaultLanguage) throw new PermanentError("youtube: localizations require defaultLanguage");
    const recordingDate = typeof opts.recordingDate === "string" ? opts.recordingDate : undefined;
    const metadata = {
      snippet: {
        title: request.title ?? "Untitled",
        description: request.caption ?? "",
        ...(Array.isArray(opts.tags) ? { tags: opts.tags } : {}),
        ...(typeof opts.categoryId === "string" ? { categoryId: opts.categoryId } : {}),
        ...(defaultLanguage ? { defaultLanguage } : {}),
      },
      status: {
        privacyStatus,
        selfDeclaredMadeForKids: opts.madeForKids === true, // required by the API
        // AIDISC1: publish-worker normalizes the post's declared AI level into this one boolean
        // (see lib/ai-disclosure/mapping.ts — YouTube's flag is scoped to realistic synthetic media,
        // so "ai_assisted" resolves to false there). Omitted entirely when undefined rather than
        // sent as false, so an untouched video keeps whatever YouTube defaults to.
        ...(typeof opts.aiDisclosed === "boolean" ? { containsSyntheticMedia: opts.aiDisclosed } : {}),
        ...(typeof opts.license === "string" ? { license: opts.license } : {}),
        ...(typeof opts.embeddable === "boolean" ? { embeddable: opts.embeddable } : {}),
        ...(typeof opts.publicStatsViewable === "boolean" ? { publicStatsViewable: opts.publicStatsViewable } : {}),
      },
      ...(recordingDate ? { recordingDetails: { recordingDate } } : {}),
      ...(localizations ? { localizations } : {}),
    };
    // `part` must name every top-level resource part that is sent. notifySubscribers is a query parameter.
    const parts = ["snippet", "status", ...(recordingDate ? ["recordingDetails"] : []), ...(localizations ? ["localizations"] : [])];
    const notify = opts.notifySubscribers === false ? "&notifySubscribers=false" : "";

    let location = uploadSession;
    if (!location) {
      const init = await fetch(
        `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=${parts.join(",")}${notify}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokens.accessToken}`,
            "content-type": "application/json; charset=UTF-8",
            "x-upload-content-type": "video/mp4",
            "x-upload-content-length": String(size),
          },
          body: JSON.stringify(metadata),
        },
      );
      if (!init.ok) {
        const e = (await init.json().catch(() => ({}))) as { error?: { message?: string } };
        throw classifyHttp(init.status, e.error?.message, "pre_commit", { headers: init.headers, provider: "youtube", body: e }); // PSA36: init creates no video yet
      }
      location = init.headers.get("location") ?? undefined;
      if (!location) throw new PermanentError("youtube: resumable init returned no upload URL");
    }
    assertAllowedHost(location, ["googleapis.com", "googleusercontent.com"]);
    await saveUploadSession?.(location);
    const handle = await uploadYouTube(location, videoUrl, size, tokens.accessToken, !!uploadSession, () => saveUploadSession?.(location!));

    // Custom thumbnail (best-effort — the video is already uploaded; don't fail the publish on this).
    const coverUrl = typeof opts.coverUrl === "string" ? opts.coverUrl : undefined;
    if (coverUrl) {
      try {
        const img = await safeFetch(coverUrl); // SSRF guard — coverUrl is caller-supplied
        if (img.ok) {
          const imgBytes = await readProviderCover(img); // PSA52
          const ct = img.headers.get("content-type") ?? "image/png";
          await fetch(
            `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${handle}`,
            {
              method: "POST",
              headers: { authorization: `Bearer ${tokens.accessToken}`, "content-type": ct },
              body: imgBytes,
            },
          );
        } else {
          await img.body?.cancel().catch(() => {}); // skip path — release the unread streamed socket
        }
      } catch {
        /* thumbnail is best-effort */
      }
    }

    return { providerHandle: handle };
  },
};
