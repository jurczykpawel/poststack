// TikTok through Zernio (https://docs.zernio.com), an intermediary the client connects TikTok to.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { MessagingPolicyError, RateLimitError, TokenInvalidError as SendTokenInvalidError } from "@/lib/platforms/errors";
import type { ConnectedAccount } from "@/lib/platforms/base";
import type { AccountInfo, PublishHandle, PublishRequest, PublishStatus, TokenSet } from "./types";
import type { CreatorInfoResult } from "./tiktok-creator-info";
import { PermanentError, RateLimitedError, TokenInvalidError, TransientError, UnconfirmedPublishError } from "./errors";

const API = "https://api.zernio.com/v2";
/** How long a published post may stay without its TikTok link before we stop waiting for it. */
const LINK_WAIT_MS = 15 * 60_000;
/** How long an accepted post may be unreadable before it counts as gone. */
const MISSING_POST_WAIT_MS = 10 * 60_000;
const UNCONFIRMED = "check TikTok before you press Retry";
const NEW_KEY = "Zernio rejected the API key. Create a new API key at https://zernio.com and send it to POST /api/v1/channels/connect-token";
const RECONNECT = "Reconnect TikTok in Zernio (https://zernio.com), then run the channel health check";

const accountSchema = z.object({
  id: z.string().regex(/^[\w-]+$/), platform: z.string(), profileId: z.string().nullish(), platformUserId: z.string().nullish(),
  username: z.string().nullish(), displayName: z.string().nullish(), profilePicture: z.string().nullish(),
  status: z.string().optional(), isActive: z.boolean(), needsReconnection: z.boolean(),
});

const answerSchema = z.looseObject({
  id: z.string(), status: z.string(), secret: z.string().nullish(), data: z.unknown(), pagination: z.object({ nextCursor: z.string().nullish() }),
  error: z.object({ code: z.string(), message: z.string() }).partial(),
  platforms: z.array(z.object({
    accountId: z.string(), status: z.string(), publishedAt: z.string().nullable(), platformPostId: z.string().nullable(), platformPostUrl: z.string().nullable(),
    error: z.object({ message: z.string().nullish() }).nullable(), platformOptions: z.object({ draft: z.boolean().optional() }).nullable(),
  }).partial()),
}).partial().catch({});
type Body = z.infer<typeof answerSchema>;
type Answer = { status: number; body: Body | null; headers: Headers };

async function call(key: string, path: string, init: RequestInit = {}): Promise<Answer> {
  try {
    const res = await fetch(`${API}${path}`, {
      ...init, headers: { authorization: `Bearer ${key}`, ...init.headers },
      redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    const json: unknown = await res.json().catch(() => null);
    return { status: res.status, headers: res.headers, body: json === null ? null : answerSchema.parse(json) };
  } catch {
    return { status: 0, headers: new Headers(), body: null };
  }
}

/** A refusal (never a lost answer or a 5xx, which callers judge themselves). */
function refusal(key: string, { status, body, headers }: Answer): Error {
  const code = body?.error?.code ?? "";
  const message = `Zernio: ${String(body?.error?.message || `request failed (${status})`).replaceAll(key, "***")}`;
  if (code === "reconnect_required" || code === "account_reconnect_required") return new TokenInvalidError(RECONNECT);
  if (status === 401) return new TokenInvalidError(NEW_KEY);
  if (status === 429 || code === "idempotency_conflict") {
    const wait = Number(headers.get("retry-after"));
    return new RateLimitedError(message, wait > 0 ? Math.min(wait, 86400) : 60, "pre_commit");
  }
  return new PermanentError(message);
}

async function read(key: string, path: string, missing?: Error): Promise<Body> {
  const answer = await call(key, path);
  if (answer.status === 404 && missing) throw missing;
  if (answer.status >= 200 && answer.status < 300 && answer.body) return answer.body;
  if (answer.status === 0 || answer.status >= 500 || answer.status < 300) throw new TransientError("Zernio is unavailable. Try again later.", "pre_commit");
  throw refusal(key, answer);
}

export async function connectZernio(key: string): Promise<ConnectedAccount[]> {
  const accounts: ConnectedAccount[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const body = await read(key, `/accounts?platform=tiktok&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const row of z.object({ data: z.array(accountSchema) }).parse(body).data) {
      if (row.platform !== "tiktok" || !row.isActive || row.needsReconnection || (row.status && row.status !== "connected")) continue;
      accounts.push({
        platformId: row.id,
        displayName: row.displayName || row.username || row.id,
        username: row.username ?? undefined,
        profilePicture: row.profilePicture ?? undefined,
        tokens: { access_token: key, zernio_account_id: row.id },
        metadata: { via: "zernio", zernioProfileId: row.profileId ?? null, tiktokUserId: row.platformUserId ?? null },
      });
    }
    cursor = body.pagination?.nextCursor ?? undefined;
    if (!cursor) break;
  }
  if (!accounts.length) throw new PermanentError("No connected TikTok account in this Zernio account. Open https://zernio.com, connect your TikTok account there, then send the key again.");
  return accounts;
}

export async function zernioHealth({ accessToken, zernioAccountId }: TokenSet): Promise<AccountInfo> {
  let row;
  try {
    row = accountSchema.parse(await read(accessToken, `/accounts/${zernioAccountId}`));
  } catch (err) {
    if (err instanceof TokenInvalidError) throw err;
    // A removed account cannot come back without connecting it again.
    if (err instanceof PermanentError && /not.?found/i.test(err.message)) throw new TokenInvalidError(RECONNECT);
    throw err instanceof TransientError ? err : new TransientError("Zernio account state unavailable", "pre_commit");
  }
  if (row.needsReconnection || !row.isActive) throw new TokenInvalidError(RECONNECT);
  return { accountId: row.id, displayName: row.displayName ?? undefined, handle: row.username ?? undefined };
}

const limitsSchema = z.object({
  canPostMore: z.boolean(),
  creator: z.object({ nickname: z.string(), avatarUrl: z.string().nullish() }),
  privacyLevels: z.array(z.object({ value: z.string() })),
  postingLimits: z.object({ maxVideoDurationSec: z.number(), interactionSettings: z.record(z.string(), z.unknown()) }),
});

export async function zernioCreatorInfo(key: string, accountId: string, photo = false): Promise<CreatorInfoResult> {
  const cannot = (reason: "spam_risk_too_many_posts" | "spam_risk_user_banned_from_posting"): CreatorInfoResult =>
    ({ status: "cannot_post_now", reason, message: "TikTok cannot accept posts right now. Try again later." });
  let body;
  try {
    body = await read(key, `/accounts/${accountId}/publishing-limits?mediaType=${photo ? "photo" : "video"}`);
  } catch (err) {
    if (err instanceof RateLimitedError) return cannot("spam_risk_too_many_posts");
    throw err;
  }
  const limits = limitsSchema.safeParse(body);
  if (!limits.success) throw new TransientError("TikTok creator info incomplete. Try again later.", "pre_commit");
  const { canPostMore, creator, privacyLevels, postingLimits } = limits.data;
  if (!canPostMore) return cannot("spam_risk_user_banned_from_posting");
  // Keys follow the create-post field names; null means TikTok does not offer the interaction.
  const disabled = (snake: string, camel: string) => {
    const set = postingLimits.interactionSettings;
    const entry = (snake in set ? set[snake] : set[camel]) as { enabled?: boolean } | null | undefined;
    return entry === null || entry?.enabled === false;
  };
  const levels = privacyLevels.map((level) => level.value);
  return { status: "available", creator_info: {
    via_zernio: true,
    creator_nickname: creator.nickname,
    creator_avatar_url: creator.avatarUrl ?? "",
    // A video posted this way is always public.
    privacy_level_options: photo ? levels : levels.filter((level) => level === "PUBLIC_TO_EVERYONE"),
    comment_disabled: disabled("allow_comment", "allowComment"),
    duet_disabled: disabled("allow_duet", "allowDuet"),
    stitch_disabled: disabled("allow_stitch", "allowStitch"),
    ...(postingLimits.maxVideoDurationSec > 0 ? { max_video_post_duration_sec: Math.floor(postingLimits.maxVideoDurationSec) } : {}),
  } };
}

export interface ZernioDirectOptions {
  privacyLevel: string; disableComment: boolean; disableDuet: boolean; disableStitch: boolean;
  brandContentToggle: boolean; brandOrganicToggle: boolean; coverTimestampMs?: number; aiDisclosed?: boolean;
}

/** `direct` absent = send to the TikTok inbox as a draft. */
export async function zernioPublish({ tokens, request, mediaUrls, publishKey, beforeSend, direct }: {
  tokens: TokenSet; request: PublishRequest; mediaUrls: string[]; publishKey?: string; beforeSend?: () => void; direct?: ZernioDirectOptions;
}): Promise<PublishHandle> {
  if (!publishKey) throw new PermanentError("Zernio publishing needs a delivery id");
  const photo = request.format !== "video";
  const platformOptions = !direct ? { draft: true } : {
    privacyLevel: direct.privacyLevel,
    allowComment: !direct.disableComment,
    ...(photo ? { description: request.caption ?? "" } : {
      allowDuet: !direct.disableDuet,
      allowStitch: !direct.disableStitch,
      ...(direct.coverTimestampMs !== undefined ? { videoCoverTimestampMs: direct.coverTimestampMs } : {}),
    }),
    ...(direct.brandContentToggle ? { commercialContentType: "brand_content", ...(direct.brandOrganicToggle ? { isBrandOrganicPost: true } : {}) }
      : direct.brandOrganicToggle ? { commercialContentType: "brand_organic" } : {}),
    ...(direct.aiDisclosed !== undefined && !photo ? { videoMadeWithAi: direct.aiDisclosed } : {}),
  };
  const content = photo ? request.title : request.caption;
  beforeSend?.();
  const answer = await call(tokens.accessToken, "/posts", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": publishKey },
    body: JSON.stringify({
      ...(content ? { content } : {}),
      mediaItems: mediaUrls.map((url) => ({ type: photo ? "image" : "video", url })),
      platforms: [{ platform: "tiktok", accountId: tokens.zernioAccountId, platformOptions }],
      publishNow: true,
      externalId: publishKey,
    }),
  });
  const id = answer.body?.id;
  if (answer.status >= 200 && answer.status < 300 && typeof id === "string" && /^[\w-]+$/.test(id)) return { providerHandle: id, processing: true };
  // Unanswered, or the first request with this key is still running: the post may be there.
  const unanswered = answer.status === 0 || answer.status >= 500 || answer.status < 300 || answer.body?.error?.code === "idempotency_conflict";
  if (unanswered) throw new TransientError("Zernio did not confirm the post.", "commit_uncertain");
  // The key already belongs to other content: something may have been posted under it.
  if (answer.body?.error?.code === "idempotency_key_reused") throw new TransientError("Zernio: this post was already sent with other content.", "commit_uncertain");
  throw refusal(tokens.accessToken, answer);
}

/** The post sent earlier under this id to this account; null only when neither Zernio's whole list nor `knownId`,
 *  the last post id Zernio gave this delivery, has it. */
export async function zernioFind(key: string, accountId: string, externalId: string, knownId?: string | null): Promise<PublishHandle | null> {
  const postSchema = z.object({ id: z.string().regex(/^[\w-]+$/), externalId: z.string().nullish(), platforms: z.array(z.object({ accountId: z.string() })) });
  type Listed = z.infer<typeof postSchema>;
  const matches = (row: Listed) => row.externalId === externalId && row.platforms.some((leg) => leg.accountId === accountId);
  const found = new Set<string>();
  let cursor: string | undefined;
  do {
    const body = await read(key, `/posts?externalId=${encodeURIComponent(externalId)}&includeHidden=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const row of z.array(postSchema).parse(body.data)) if (matches(row)) found.add(row.id);
    cursor = body.pagination?.nextCursor ?? undefined;
  } while (cursor);
  if (found.size > 1) throw new PermanentError("Zernio lists this post more than once. Check TikTok before sending it again.");
  if (!found.size && knownId) {
    const missing = new Error("missing");
    const post = await read(key, `/posts/${encodeURIComponent(knownId)}`, missing).catch((err) => { if (err !== missing) throw err; });
    // The saved id can also be of an earlier send that failed and was retried under a new key.
    if (post?.externalId === externalId && matches(postSchema.parse(post))) found.add(knownId);
  }
  const [id] = found;
  return id ? { providerHandle: id, processing: true } : null;
}

export async function zernioStatus(tokens: TokenSet, { providerHandle, sentAt = 0 }: PublishHandle): Promise<PublishStatus> {
  const gone = Date.now() - sentAt < MISSING_POST_WAIT_MS ? undefined : new UnconfirmedPublishError("TikTok", UNCONFIRMED);
  const post = await read(tokens.accessToken, `/posts/${encodeURIComponent(providerHandle)}?include=platformOptions`, gone);
  const leg = post.platforms?.find((p) => p.accountId === tokens.zernioAccountId);
  // Another account's result says nothing about this one.
  if (!leg && post.platforms?.length) throw new UnconfirmedPublishError("TikTok", UNCONFIRMED);
  const state = leg?.status ?? post.status;
  if (state === "failed" || state === "cancelled") return { state: "failed", error: `TikTok: ${leg?.error?.message || `Zernio reports the post as ${state}`}` };
  if (!leg || state !== "published") return { state: "accepted" };
  const postId: string | undefined = leg.platformPostId || undefined;
  const url: string | undefined = leg.platformPostUrl || undefined;
  const waiting = !url && !leg.platformOptions?.draft && Date.now() - Date.parse(leg.publishedAt ?? "") < LINK_WAIT_MS;
  return waiting ? { state: "accepted" } : { state: "published", ...(postId ? { postId } : {}), ...(url ? { url } : {}) };
}

const hookSchema = z.object({ id: z.string(), url: z.string(), isActive: z.boolean().optional(), events: z.array(z.string()).optional() });

async function findWebhook(key: string, url: string) {
  let cursor: string | undefined;
  do {
    const body = await read(key, `/webhooks?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    const hook = z.array(hookSchema).parse(body.data).find((h) => h.url === url);
    if (hook) return hook;
    cursor = body.pagination?.nextCursor ?? undefined;
  } while (cursor);
  return undefined;
}

async function send(key: string, path: string, method: string, body?: object, idempotencyKey?: string): Promise<Body> {
  const answer = await call(key, path, {
    method, ...(body ? { body: JSON.stringify(body) } : {}),
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
  });
  if (answer.status >= 200 && answer.status < 300) return answer.body ?? {};
  throw refusal(key, answer);
}

/** One webhook per key and address: reused (and switched back on) when it exists. Returns its id and signing secret. */
export async function zernioSubscribe(key: string, url: string): Promise<{ id: string; secret: string }> {
  const events = ["comment.received"];
  const hook = await findWebhook(key, url);
  let id = hook?.id, secret: string | null | undefined;
  if (hook) {
    if (hook.isActive === false || (hook.events && !hook.events.includes(events[0]!))) {
      await send(key, `/webhooks/${encodeURIComponent(hook.id)}`, "PATCH", { isActive: true, events: [...new Set([...(hook.events ?? []), ...events])] });
    }
    secret = (await read(key, `/webhooks/${encodeURIComponent(hook.id)}/credentials`)).secret;
  } else {
    ({ id, secret } = await send(key, "/webhooks", "POST", { name: "Comments", url, events }, randomUUID()));
  }
  if (!id || !secret) throw new PermanentError("Zernio did not return the webhook secret. Use an API key of the account owner or an admin.");
  return { id, secret };
}

export async function zernioUnsubscribe(key: string, webhookId: string): Promise<void> {
  await send(key, `/webhooks/${encodeURIComponent(webhookId)}`, "DELETE");
}

/** Reply under a comment. The same key returns the first reply, so a lost answer is safe to send again. */
export async function zernioReply({ accessToken }: TokenSet, commentId: string, text: string, idempotencyKey: string = randomUUID()) {
  const answer = await call(accessToken, `/comments/${encodeURIComponent(commentId)}/replies`, {
    method: "POST", body: JSON.stringify({ text }),
    // Delivery keys can be longer than the header allows, and carry internal ids.
    headers: { "content-type": "application/json", "idempotency-key": createHash("sha256").update(idempotencyKey).digest("hex") },
  });
  if (answer.status >= 200 && answer.status < 300) return { platformMessageId: typeof answer.body?.id === "string" ? answer.body.id : null };
  if (answer.status === 0 || answer.status >= 500) throw new Error("Zernio did not confirm the reply.");
  const error = refusal(accessToken, answer);
  if (error instanceof TokenInvalidError) throw new SendTokenInvalidError(error.message);
  if (error instanceof RateLimitedError) throw new RateLimitError(error.message, error.retryAfterSeconds * 1000);
  throw new MessagingPolicyError(error.message);
}

/** A comment too large for its webhook, read from the post's comment list; undefined when not listed. */
export async function zernioComment({ accessToken }: TokenSet, commentId: string) {
  const [accountId = "", postId = ""] = commentId.split(":");
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const body = await read(accessToken, `/comments?accountId=${encodeURIComponent(accountId)}&postId=${encodeURIComponent(postId)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    type Row = { id?: string; replies?: Row[] };
    const found = (body.data as Row[] | undefined)?.flatMap((c) => [c, ...(c.replies ?? [])]).find((c) => c.id === commentId);
    if (found) return found;
    cursor = body.pagination?.nextCursor ?? undefined;
    if (!cursor) break;
  }
  return undefined;
}
