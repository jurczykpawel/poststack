import { oauthCredentials } from "./oauth-credentials";
import { postUrlFor } from "@/lib/posts/post-url";
import { safeFetch, SsrfError } from "@/lib/media/ssrf";
import { sourceSize, sourceRange } from "./range-source";
import { readProviderBody } from "./download";
import { assertAllowedHost } from "./follow";
import type { AccountInfo, FormatCapability, Provider, PublishHandle, SubAccount, TokenSet } from "./types";
import { photoLimit, photosOnlyMessage, validate } from "./validate";
import { DOCUMENT_MAX_BYTES } from "@/lib/media/kinds";
import { PermanentError, PermissionError, ProviderError, TransientError, type PublishPhase } from "./errors";
import { classifyHttp, oauth2Refresh } from "./http";
import { asString } from "./util";

/** LinkedIn REST API version (`LinkedIn-Version` header) — single source of truth; bump here only. */
export const LINKEDIN_API_VERSION = "202610";

const API = "https://api.linkedin.com/v2";

const CAPS: FormatCapability[] = [
  { format: "text", media: { min: 0, max: 0, kinds: [] }, caption: { maxLength: 3000, required: true }, mediaIngestion: "chunked_upload" },
  { format: "image", media: { min: 1, max: 9, kinds: ["image"] }, caption: { maxLength: 3000, required: false }, mediaIngestion: "chunked_upload" },
  { format: "video", media: { min: 1, max: 1, kinds: ["video"] }, caption: { maxLength: 3000, required: false }, mediaIngestion: "chunked_upload" },
  { format: "document", media: { min: 1, max: 1, kinds: ["document"] }, title: { maxLength: 200, required: true }, caption: { maxLength: 3000, required: false }, mediaIngestion: "chunked_upload" },
  { format: "article", requiredOptions: ["articleUrl"], media: { min: 0, max: 1, kinds: ["image"] }, title: { maxLength: 200, required: true }, caption: { maxLength: 3000, required: false }, mediaIngestion: "chunked_upload" },
];

export const linkedinProvider: Provider = {
  id: "linkedin",
  label: "LinkedIn",
  capabilities: () => CAPS,
  connectionModes: () => ["oauth"],
  requiresTokenRefresh: () => true, // NOTE: programmatic refresh requires approval; ~1y hard cap (§16)

  async oauthConfig() {
    const { clientId, clientSecret } = await oauthCredentials("linkedin");
    if (!clientId || !clientSecret) return undefined;
    return {
      authorizeUrl: "https://www.linkedin.com/oauth/v2/authorization",
      tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
      scopes: ["openid", "profile", "w_member_social"],
      // Company Pages: post as the organization + list the member's page roles and page names.
      subAccountScopes: ["w_organization_social", "r_organization_admin"],
      clientId,
      clientSecret,
    };
  },

  async refreshToken(tokens: TokenSet): Promise<TokenSet> {
    return oauth2Refresh({
      provider: "linkedin",
      tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
      ...await oauthCredentials("linkedin"),
      refreshToken: tokens.refreshToken ?? "",
    });
  },

  async healthCheck(tokens: TokenSet): Promise<AccountInfo> {
    const res = await fetch(`${API}/userinfo`, {
      headers: { authorization: `Bearer ${tokens.accessToken}` },
    });
    const json = (await res.json().catch(() => ({}))) as { sub?: unknown; name?: string; message?: string };
    if (!res.ok) throw classifyHttp(res.status, json.message, "commit_uncertain", { headers: res.headers, provider: "linkedin", body: json });
    const accountId = asString(json.sub); // PSA55 (PSA51 class)
    if (!accountId) throw classifyHttp(404, "no linkedin user");
    return { accountId, displayName: json.name };
  },

  /** Company Pages the member can post to; each becomes its own channel sharing the member token. */
  async enumerateSubAccounts(master: TokenSet): Promise<SubAccount[]> {
    const headers = restHeaders(master.accessToken);
    const acl = await fetch(`${REST}/organizationAcls?q=roleAssignee&state=APPROVED&count=100`, { headers });
    const json = await acl.json().catch(() => ({})) as { elements?: { organization?: unknown; role?: unknown }[]; message?: string };
    if (acl.status === 403) throw new PermissionError(PAGES_DENIED);
    if (!acl.ok) throw classifyHttp(acl.status, json.message, "pre_commit", { headers: acl.headers, provider: "linkedin", body: json });
    const ids = new Set<string>();
    for (const e of json.elements ?? []) {
      const id = /^urn:li:organization:(\d+)$/.exec(asString(e.organization) ?? "")?.[1];
      if (id && POSTING_ROLES.has(String(e.role))) ids.add(id);
    }
    const pages: SubAccount[] = [];
    for (const id of ids) {
      // Admin-only lookup; a content admin may get 403 — keep the page with a neutral name.
      const res = await fetch(`${REST}/organizations/${id}`, { headers });
      if (res.status === 401) throw classifyHttp(401, "linkedin: organization lookup", "pre_commit", { provider: "linkedin" });
      const org = res.ok ? await res.json().catch(() => ({})) as { localizedName?: unknown; vanityName?: unknown } : {};
      if (!res.ok) await res.body?.cancel();
      pages.push({
        platform: "linkedin", providerAccountId: id, token: master,
        displayName: asString(org.localizedName) ?? `LinkedIn Page ${id}`,
        metadata: { subKind: ORGANIZATION, ...(asString(org.vanityName) ? { vanityName: asString(org.vanityName) } : {}) },
      });
    }
    return pages;
  },

  async publish(args): Promise<PublishHandle> {
    const isPage = args.channelMetadata?.subKind === ORGANIZATION;
    try {
      return await publishAs(isPage ? `urn:li:organization:${args.accountId}` : `urn:li:person:${args.accountId}`, args);
    } catch (e) {
      if (isPage && e instanceof PermissionError) throw new PermissionError(`${PAGE_POST_DENIED} (${e.message})`);
      throw e;
    }
  },
};

const ORGANIZATION = "organization";
// Page roles allowed to publish organic posts (LinkedIn Company Page roles).
const POSTING_ROLES = new Set(["ADMINISTRATOR", "CONTENT_ADMINISTRATOR"]);
const PAGES_DENIED = "LinkedIn did not allow reading your Company Pages (r_organization_admin). Add the Community Management API product to the LinkedIn app, or connect your personal profile instead.";
const PAGE_POST_DENIED = "LinkedIn refused to publish as this Company Page: you need the Page's Super admin or Content admin role and the w_organization_social permission — reconnect the Page";

async function publishAs(author: string, { tokens, request, mediaUrls, mediaKinds }: Parameters<Provider["publish"]>[0]): Promise<PublishHandle> {
  const token = tokens.accessToken;
  const post = (content?: object) => createPost(token, author, request.caption ?? "", content);

  if (request.format === "text") return post();
  if (request.format === "article" || request.format === "document") {
    const checked = validate(linkedinProvider, request, { mediaKinds });
    if (!checked.ok) throw new PermanentError(checked.errors.join("; "));
    if (request.format === "document") return post({ media: { id: await uploadDocument(token, author, mediaUrls[0]!), title: request.title } });
    const thumbnail = mediaUrls[0] ? await uploadImage(token, author, mediaUrls[0]) : undefined;
    return post({ article: { source: request.options!.articleUrl, title: request.title,
      ...(request.caption ? { description: request.caption } : {}), ...(thumbnail ? { thumbnail } : {}) } });
  }
  if (request.format !== "image" && request.format !== "video") {
    throw new PermanentError(`linkedin: unsupported format '${request.format}'`);
  }

  // Media count is capability-gated upstream.
  const urls = mediaUrls ?? [];
  if (urls.length === 0) throw new PermanentError(`linkedin: format '${request.format}' needs media`);
  // A file still downloading at scheduling time had no known kind then.
  if (urls.length > 1 && mediaKinds?.includes("video")) throw new PermanentError(photosOnlyMessage(photoLimit(linkedinProvider.capabilities())));
  if (request.format === "video") return post({ media: { id: await uploadVideo(token, author, urls[0]!) } });
  const images: { id: string }[] = [];
  for (const url of urls) images.push({ id: await uploadImage(token, author, url) });
  return post(images.length === 1 ? { media: images[0] } : { multiImage: { images } });
}

const REST = "https://api.linkedin.com/rest";
const restHeaders = (accessToken: string) => ({ authorization: `Bearer ${accessToken}`, "content-type": "application/json", "LinkedIn-Version": LINKEDIN_API_VERSION, "X-Restli-Protocol-Version": "2.0.0" });

/** Post commentary is "little" text: reserved characters are escaped, `#word` stays a hashtag. */
const commentary = (text: string) => text.replace(/(?<![\p{L}\p{N}/])#([\p{L}\p{M}\p{N}_]+)|[\\|{}@[\]()<>#*_~]/gu, (match, tag?: string) => {
  if (tag === undefined) return `\\${match}`;
  return tag.includes("_") ? `{hashtag|\\#|${tag.replaceAll("_", "\\_")}}` : match;
});

async function createPost(accessToken: string, author: string, caption: string, content?: object): Promise<PublishHandle> {
  const res = await fetch(`${REST}/posts`, { method: "POST", headers: restHeaders(accessToken), body: JSON.stringify({
    author, commentary: commentary(caption), visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    ...(content ? { content } : {}), lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
  }) });
  const id = res.headers.get("x-restli-id");
  await ensureOk(res, "post failed", "commit_uncertain");
  if (!id) throw new TransientError("LinkedIn accepted the post but returned no post id. Check LinkedIn before sending it again.", "commit_uncertain");
  return { providerHandle: id, url: postUrlFor("linkedin", id) ?? undefined };
}

/** Throw the classified error of a refused request; drop the unread body of an accepted one. */
async function ensureOk(res: Response, what: string, phase: PublishPhase = "pre_commit"): Promise<void> {
  if (res.ok) return void await res.body?.cancel();
  const body = await res.json().catch(() => undefined) as { message?: string } | undefined;
  throw classifyHttp(res.status, body?.message ?? `linkedin: ${what}`, phase, { headers: res.headers, provider: "linkedin", body });
}

/** Upload one image (post image or article thumbnail) and return its URN. */
function uploadImage(accessToken: string, owner: string, mediaUrl: string): Promise<string> {
  return uploadAsset(accessToken, owner, mediaUrl, "image", 16 * 1024 * 1024);
}

async function uploadDocument(accessToken: string, owner: string, mediaUrl: string): Promise<string> {
  const document = await uploadAsset(accessToken, owner, mediaUrl, "document", DOCUMENT_MAX_BYTES);
  await waitUntilProcessed(accessToken, "document", document);
  return document;
}

/** For upload steps: nothing is published yet, so a lost connection is safe to run again. */
const beforePost = (url: string, init: RequestInit) => fetch(url, init).catch(() => {
  throw new TransientError("LinkedIn could not be reached during the upload. We will try again automatically.", "pre_commit");
});

/** The same for reading the file from the media library; a refused address or file stays as it is. */
const fromLibrary = <T>(read: Promise<T>) => read.catch((err: unknown) => {
  if (err instanceof ProviderError || err instanceof SsrfError) throw err;
  throw new TransientError("The file could not be read from the media library. We will try again automatically.", "pre_commit");
});

/** Images and Documents API: initialize, then send the whole file to the given LinkedIn address. */
async function uploadAsset(accessToken: string, owner: string, mediaUrl: string, kind: "image" | "document", maxBytes: number): Promise<string> {
  const init = await beforePost(`${REST}/${kind}s?action=initializeUpload`, { method: "POST", headers: restHeaders(accessToken), body: JSON.stringify({ initializeUploadRequest: { owner } }) });
  const json = (await init.json().catch(() => null) ?? {}) as { value?: { image?: string; document?: string; uploadUrl?: string }; message?: string };
  if (!init.ok) throw classifyHttp(init.status, json.message, "pre_commit", { headers: init.headers, provider: "linkedin", body: json });
  const urn = json.value?.[kind];
  const uploadUrl = json.value?.uploadUrl;
  if (!urn || !uploadUrl) throw new PermanentError(`linkedin: missing ${kind} upload instructions`);
  assertAllowedHost(uploadUrl, ["linkedin.com", "licdn.com"]);
  const src = await safeFetch(mediaUrl);
  if (!src.ok) { await src.body?.cancel(); throw new PermanentError(`linkedin: cannot fetch media (${src.status})`); }
  const bytes = await readProviderBody(src, maxBytes);
  const put = await beforePost(uploadUrl, { method: "PUT", redirect: "error", headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/octet-stream" }, body: bytes });
  await ensureOk(put, `${kind} upload failed`);
  return urn;
}

async function uploadVideo(accessToken: string, owner: string, url: string): Promise<string> {
  const size = await fromLibrary(sourceSize(url, Math.min(500 * 1024 * 1024, Number(process.env.PROVIDER_DOWNLOAD_MAX_BYTES ?? process.env.MEDIA_MAX_BYTES ?? 4 * 1024 ** 3))));
  const headers = restHeaders(accessToken);
  const init = await beforePost(`${REST}/videos?action=initializeUpload`, { method: "POST", headers, body: JSON.stringify({ initializeUploadRequest: { owner, fileSizeBytes: size, uploadCaptions: false, uploadThumbnail: false } }) });
  const json = (await init.json().catch(() => null) ?? {}) as { message?: string; value?: { video: string; uploadToken?: string; uploadInstructions: { firstByte: number; lastByte: number; uploadUrl: string }[] } };
  if (!init.ok) throw classifyHttp(init.status, json.message ?? "linkedin: video initialization failed", "pre_commit", { headers: init.headers, provider: "linkedin", body: json });
  const value = json.value;
  if (!value?.video || !Array.isArray(value.uploadInstructions) || !value.uploadInstructions.length) throw new PermanentError("linkedin: missing upload instructions");
  const ids: string[] = [];
  let next = 0;
  for (const part of value.uploadInstructions) {
    if (part.firstByte !== next) throw new PermanentError("linkedin: invalid upload instructions");
    assertAllowedHost(part.uploadUrl, ["linkedin.com", "licdn.com"]);
    const bytes = await fromLibrary(sourceRange(url, part.firstByte, part.lastByte, size));
    const put = await beforePost(part.uploadUrl, { method: "PUT", redirect: "error", headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) }, body: bytes });
    await ensureOk(put, "video part failed");
    const etag = put.headers.get("etag");
    if (!etag) throw new PermanentError("linkedin: missing video part ID");
    ids.push(etag.replace(/^"|"$/g, "")); next = part.lastByte + 1;
  }
  if (next !== size) throw new PermanentError("linkedin: incomplete upload instructions");
  const final = await beforePost(`${REST}/videos?action=finalizeUpload`, { method: "POST", headers, body: JSON.stringify({ finalizeUploadRequest: { video: value.video, uploadToken: value.uploadToken ?? "", uploadedPartIds: ids } }) });
  await ensureOk(final, "video finalization failed");
  await waitUntilProcessed(accessToken, "video", value.video);
  return value.video;
}

const PROCESSING_FAILED = {
  video: "LinkedIn could not process this video. Check the file format and size, then upload it again.",
  document: "LinkedIn could not process this document. Check the file (a PDF up to 100 MB and 300 pages), then upload it again.",
};

/** A post may only reference a processed file. The check is extra: a refused read posts right away. */
async function waitUntilProcessed(accessToken: string, kind: keyof typeof PROCESSING_FAILED, urn: string): Promise<void> {
  const attempts = Number(process.env.LINKEDIN_PUBLISH_POLL_ATTEMPTS ?? 60);
  const delayMs = Number(process.env.LINKEDIN_PUBLISH_POLL_DELAY_MS ?? 3000);
  for (let i = 0; i < attempts; i++) {
    // No answer, a rate limit or a server error counts as "not ready yet".
    const res = await fetch(`${REST}/${kind}s/${encodeURIComponent(urn)}`, { headers: restHeaders(accessToken), redirect: "error", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    if (res) {
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return void await res.body?.cancel();
      const json = (await res.json().catch(() => null) ?? {}) as { status?: string };
      if (json.status === "AVAILABLE") return;
      if (json.status === "PROCESSING_FAILED") throw new PermanentError(PROCESSING_FAILED[kind]);
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new TransientError(`LinkedIn is still processing the ${kind}`, "pre_commit");
}
