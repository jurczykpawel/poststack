// The PUBLISH provider model (ported from PostStack). Distinct from the inbound SocialProvider in
// `@/lib/platforms`; Task 4/6 unify them so one provider per platform serves BOTH inbound + publish.
// This model owns its own token shape (TokenSet, camelCase) — the delivery engine converts the
// channel's stored token to it at the boundary.

import type { Platform, AutoStoryMode } from "@/db/schema";
import type { InsightsConnector } from "@/lib/insights/types";
import type { MediaKind } from "@/lib/media/kinds";

/** Publish-side token shape. The engine decrypts the channel token into this before calling publish. */
export interface TokenSet {
  /** Set by the code exchange of a `googleIdentity` config; never stored with the token. */
  googleAccountId?: string;
  grantedScopes?: string[];
  accessToken: string;
  refreshToken?: string;
  issuerClientKey?: string;
  issuerClientSecret?: string;
  expiresAt?: string; // ISO timestamp
  /**
   * IGFU1: the Instagram Business Login token (IGQW, from the channel's `messaging_token`). Present on
   * IG-Login-connected channels. When the channel has NO Facebook page token (`accessToken` empty),
   * the Meta provider routes publishing to graph.instagram.com with this token — single-login publish.
   */
  messagingToken?: string;
  /** Set = the access token is a Zernio API key and this is the TikTok account inside Zernio. */
  zernioAccountId?: string;
}

export type MediaIngestion = "pull_url" | "resumable_upload" | "chunked_upload";

export interface FormatCapability {
  format: string;
  media: { min: number; max: number; kinds: MediaKind[] };
  video?: { maxDurationSec?: number; aspectRatios?: string[]; orientation?: "square_or_vertical"; maxSizeMB?: number };
  image?: { maxSizeMB?: number; aspectRatios?: string[] };
  caption?: { maxLength: number; required: boolean };
  title?: { maxLength: number; required: boolean };
  requiredOptions?: string[];
  mediaIngestion: MediaIngestion;
}

export interface MediaRef {
  mediaId: string;
}

export interface PublishRequest {
  format: string;
  media: MediaRef[];
  caption?: string;
  title?: string;
  options?: Record<string, unknown>;
  /** FIRSTCOMMENT1: per-post override for the auto-posted first comment. Falls back to the channel's
   *  `default_first_comment` when omitted; empty/whitespace disables it for this post. */
  firstComment?: string;
  /** STORY1: per-post override for the auto-Story. `true`/`false` wins over the channel's
   *  `default_auto_story`; omitted = use the channel default. */
  autoStory?: boolean;
  autoStoryMode?: AutoStoryMode;
}

export interface AccountInfo {
  accountId: string;
  displayName?: string;
  avatarUrl?: string; // the account's profile image, when the provider exposes it (https)
  handle?: string; // human-readable @handle (e.g. YouTube customUrl, "@techskills"); stored in metadata
}

/** Introspection of a parent master token (e.g. Meta debug_token). */
export interface SourceInfo {
  providerAccountId: string; // master account id (e.g. FB user id)
  type?: string; // "user" | "system_user"
  dataAccessExpiresAt?: string; // ISO; undefined = no data-access wall (System User)
  scopes?: string[];
}

/** OAuth2 authorization-code config for a provider (admin connect flow). */
export interface OAuthConfig {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  clientId: string; // resolved from env
  clientSecret: string;
  extraAuthParams?: Record<string, string>; // e.g. access_type=offline, prompt=consent
  clientIdParam?: string; // default "client_id" (TikTok uses "client_key")
  scopeSeparator?: string; // default " " (TikTok/Threads use ",")
  usePkce?: boolean; // X (Twitter) OAuth2 requires PKCE
  tokenAuthBasic?: boolean; // send client creds as a Basic auth header (X)
  /** Extra scopes for the opt-in "connect pages" flow (connect → pick sub-accounts). Requires
   *  `enumerateSubAccounts`. Kept out of `scopes` so the default connect works for apps without them. */
  subAccountScopes?: string[];
  /** Google only: read the account id from the ID token of the code exchange. */
  googleIdentity?: boolean;
  /** Scopes without which the connection is refused, when the token response lists the granted ones. */
  requiredScopes?: string[];
}

/** A sub-account enumerated from a master token, with its own minted token. */
export interface SubAccount {
  platform: string; // derived channel platform (e.g. "meta")
  providerAccountId: string; // page id OR ig user id
  displayName?: string;
  token: TokenSet; // minted token (e.g. a Meta page token)
  metadata?: Record<string, unknown>; // e.g. { subKind: "facebook_page" | "instagram" }
}

export interface PublishHandle {
  processing?: boolean;
  url?: string;
  providerHandle: string;
  /** For `publishStatus`: when the current attempt began (ms). */
  sentAt?: number;
}

export type PublishState = "accepted" | "published" | "failed";
export interface PublishStatus {
  providerHandle?: string;
  postId?: string;
  state: PublishState;
  url?: string;
  error?: string;
}

export interface Provider {
  id: string;
  label: string;
  /** Optional platform support; collection consent and credential access are separate concerns. */
  insights?(platform: Platform): InsightsConnector | undefined;
  capabilities(platform?: string, channel?: { video_carousel?: string }): FormatCapability[];
  connectionModes(): ("oauth" | "manual_token")[];
  requiresTokenRefresh(): boolean;
  /** Liveness check. Returns account info when healthy; throws TokenInvalidError (dead)
   *  or TransientError (retry). */
  healthCheck(tokens: TokenSet): Promise<AccountInfo>;
  /** Plan 05+: refresh an expiring token. Throws TokenInvalidError when unrefreshable. */
  refreshToken(tokens: TokenSet): Promise<TokenSet>;
  /** Publish a normalized request to the given platform account. */
  publish(args: {
    tokens: TokenSet;
    accountId: string;
    request: PublishRequest;
    mediaUrls: string[];
    /** Workspace media registry kinds, in mediaUrls order. */
    mediaKinds?: string[];
    /** Stable for one delivery until the client retries a confirmed failure; for idempotent APIs. */
    publishKey?: string;
    /** For idempotent APIs: call right before the request that creates the post; it throws when that is no longer safe. */
    beforeSend?: () => void;
    uploadSession?: string;
    saveUploadSession?: (url: string) => Promise<void>;
    /** Duration from the workspace-scoped media registry, in mediaUrls order. */
    mediaDurationsSec?: (number | null)[];
    /** Channel-level provider data (e.g. Meta { subKind: "facebook_page" | "instagram" }) for routing. */
    channelMetadata?: Record<string, unknown>;
  }): Promise<PublishHandle>;
  /**
   * STORY1 (capability-gated, duck-typed): publish a pre-rendered 9:16 image as a Story to this
   * account. IG = `media_type=STORIES` container → `media_publish`; FB Page = unpublished photo →
   * `photo_stories`. `mediaUrl` MUST be a public URL the platform can pull. Absence = the platform
   * has no Story-publish path (so the auto-Story hook skips it).
   */
  publishStory?(args: {
    tokens: TokenSet;
    accountId: string;
    mediaUrl: string;
    mediaKind?: "image" | "video";
    channelMetadata?: Record<string, unknown>;
  }): Promise<PublishHandle>;
  /** Optional: one comment on an own published post. Throws provider errors; a `commit_uncertain`
   *  TransientError means it may have been posted, so it is not sent again. */
  commentOnPost?(tokens: TokenSet, postId: string, message: string): Promise<{ platformMessageId: string }>;
  /** Optional: what the operator should know before using `commentOnPost`. */
  commentNotice?: string;
  /** Optional: an opt-in OAuth scope `commentOnPost` needs; asked for only when the operator chooses. */
  commentScope?: string;
  /** Optional: the scopes the token was granted; undefined = could not be read. */
  inspectScopes?(tokens: TokenSet): Promise<string[] | undefined>;
  publishStatus?(tokens: TokenSet, handle: PublishHandle, saveHandle?: (handle: string) => Promise<void>): Promise<PublishStatus>;
  /** Optional: a search for an earlier send of this delivery, asked before sending it again; undefined =
   *  this connection cannot search. The search returns null when the post is not there and throws when
   *  the platform cannot say. */
  publishLookup?(tokens: TokenSet): ((publishKey: string, knownHandle?: string | null) => Promise<PublishHandle | null>) | undefined;
  /** Optional crash-recovery: did a prior attempt land? Engine prefers it; absence -> unknown. */
  reconcile?(tokens: TokenSet, handle: PublishHandle): Promise<"sent" | "not_sent" | "unknown">;
  refreshWindowSeconds?(): number;
  rateLimit?(): { perMinute?: number; perDay?: number };
  /** Optional: swap the short-lived token from the code exchange for a long-lived one (Threads). */
  exchangeLongLived?(tokens: TokenSet): Promise<TokenSet>;
  /** Optional (capability-gated): OAuth2 authorization-code config for the admin connect flow. */
  oauthConfig?(): Promise<OAuthConfig | undefined>;
  /** Optional (capability-gated): this provider can manage sub-accounts from one master token. */
  supportsSources?(): boolean;
  /** Introspect a master token (type, data-access window, scopes). Throws TokenInvalidError if dead. */
  inspectSource?(master: TokenSet): Promise<SourceInfo>;
  /** Enumerate sub-accounts and mint a token for each. Throws TokenInvalidError if the master is dead. */
  enumerateSubAccounts?(master: TokenSet): Promise<SubAccount[]>;
}
