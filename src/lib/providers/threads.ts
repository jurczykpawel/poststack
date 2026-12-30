import { oauthCredentials } from "./oauth-credentials";
import type { TokenSet } from "./types";
import type { AccountInfo, FormatCapability, Provider, PublishHandle, PublishStatus } from "./types";
import { PermanentError, PermissionError, ProviderError, TokenInvalidError, TransientError, UnconfirmedPublishError, type PublishPhase } from "./errors";
import { classifyHttp } from "./http";
import { asString } from "./util";

const GRAPH = "https://graph.threads.net";
const REPLY_SCOPE = "threads_manage_replies";
// Waits between status reads of a comment container; a text one is normally ready at once.
const COMMENT_WAITS_MS = [1_000, 2_000, 4_000, 8_000];

// Meta collection (checked 2026-11-11): 2–20 images/videos, including mixed media.
// https://github.com/fbsamples/threads_api/blob/main/postman/threads-api.postman_collection.json
const CAPS: FormatCapability[] = [
  { format: "carousel", media: { min: 2, max: 20, kinds: ["image", "video"] }, caption: { maxLength: 500, required: false }, mediaIngestion: "pull_url" },
  { format: "text", media: { min: 0, max: 0, kinds: [] }, caption: { maxLength: 500, required: true }, mediaIngestion: "pull_url" },
  { format: "image", media: { min: 1, max: 1, kinds: ["image"] }, caption: { maxLength: 500, required: false }, mediaIngestion: "pull_url" },
  { format: "video", media: { min: 1, max: 1, kinds: ["video"] }, caption: { maxLength: 500, required: false }, mediaIngestion: "pull_url" },
];

export const threadsProvider: Provider = {
  id: "threads",
  label: "Threads",
  capabilities: () => CAPS,
  connectionModes: () => ["oauth"],
  requiresTokenRefresh: () => true,

  async oauthConfig() {
    const { clientId, clientSecret } = await oauthCredentials("threads");
    if (!clientId || !clientSecret) return undefined;
    return {
      authorizeUrl: "https://threads.net/oauth/authorize",
      tokenUrl: "https://graph.threads.net/oauth/access_token",
      scopes: ["threads_basic", "threads_content_publish"],
      clientId,
      clientSecret,
      scopeSeparator: ",",
    };
  },

  // The code exchange returns a ~1 h token; only a long-lived (60 d) token can be refreshed.
  async exchangeLongLived(tokens: TokenSet): Promise<TokenSet> {
    const { clientSecret } = await oauthCredentials("threads");
    const query = new URLSearchParams({ grant_type: "th_exchange_token", client_secret: clientSecret ?? "", access_token: tokens.accessToken });
    const res = await fetch(`${GRAPH}/access_token?${query}`, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: { message?: string } };
    if (!res.ok) throw classifyHttp(res.status, json.error?.message, "pre_commit", { headers: res.headers, provider: "threads", body: json });
    if (!json.access_token) throw new PermanentError("Threads long-lived token exchange returned no access_token");
    return {
      accessToken: json.access_token,
      refreshToken: tokens.refreshToken,
      expiresAt: json.expires_in ? new Date(Date.now() + json.expires_in * 1000).toISOString() : undefined,
    };
  },

  // Threads long-lived tokens refresh in place (IG-style GET), no separate refresh token.
  async refreshToken(tokens: TokenSet): Promise<TokenSet> {
    const res = await fetch(
      `${GRAPH}/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(tokens.accessToken)}`,
    );
    const json = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: { message?: string; code?: number };
    };
    if (res.status < 500 && json.error?.code === 190) throw new TokenInvalidError("Threads access token expired — reconnect required");
    if (!res.ok || !json.access_token) throw classifyHttp(res.status, json.error?.message, "commit_uncertain", { headers: res.headers, provider: "threads", body: json });
    return {
      accessToken: json.access_token,
      refreshToken: tokens.refreshToken,
      expiresAt: json.expires_in
        ? new Date(Date.now() + json.expires_in * 1000).toISOString()
        : undefined,
    };
  },

  async healthCheck(tokens: TokenSet): Promise<AccountInfo> {
    const res = await fetch(
      `${GRAPH}/v1.0/me?fields=id,username&access_token=${encodeURIComponent(tokens.accessToken)}`,
    );
    const json = (await res.json().catch(() => ({}))) as {
      id?: unknown;
      username?: unknown;
      error?: { message?: string };
    };
    if (!res.ok) throw classifyHttp(res.status, json.error?.message, "commit_uncertain", { headers: res.headers, provider: "threads", body: json });
    const accountId = asString(json.id); // PSA51
    if (!accountId) throw classifyHttp(404, "no threads user");
    // handle = @username: unique per platform; links a pre-migration handle-keyed row to this account
    // for the connect flow's reauth-orphan cleanup.
    const username = asString(json.username) || undefined;
    return { accountId, displayName: username, handle: username };
  },

  commentScope: REPLY_SCOPE,

  async inspectScopes(tokens: TokenSet): Promise<string[] | undefined> {
    try {
      const { clientId, clientSecret } = await oauthCredentials("threads");
      // The app access token has this documented form, so it takes no extra call.
      const query = new URLSearchParams({ input_token: tokens.accessToken, access_token: `TH|${clientId}|${clientSecret}` });
      const res = await fetch(`${GRAPH}/v1.0/debug_token?${query}`, { redirect: "error", signal: AbortSignal.timeout(10_000) });
      const { data } = (await res.json()) as { data?: { is_valid?: boolean; scopes?: string[] } };
      return res.ok && data?.is_valid ? data.scopes : undefined;
    } catch {
      return undefined;
    }
  },

  async commentOnPost(tokens: TokenSet, postId: string, message: string) {
    try {
      const containerId = await prepareComment(tokens, postId, message);
      let answer;
      try {
        answer = await threadsRequest(tokens, "me/threads_publish", { creation_id: containerId });
      } catch {
        throw new TransientError("Threads did not confirm the comment.");
      }
      const id = asString(answer.json.id);
      // A server error or a success without an id may still have posted the reply.
      if (answer.res.status >= 500 || (answer.ok && !id)) throw new TransientError(`Threads did not confirm the comment (${answer.res.status}).`);
      if (!answer.ok || !id) throw answer.failure();
      return { platformMessageId: id };
    } catch (err) {
      if (!(err instanceof PermissionError)) throw err;
      throw new PermissionError(`Threads did not allow the comment; use "Allow comments on Threads" on the channel page. ${err.message}`);
    }
  },

  async publish({ accountId, request, mediaUrls, mediaKinds }): Promise<PublishHandle> {
    if (!["text", "image", "video", "carousel"].includes(request.format)) throw new PermanentError(`threads: unsupported format '${request.format}'`);
    if (request.format === "carousel" && (mediaUrls.length < 2 || mediaUrls.length > 20)) throw new PermanentError("Threads carousel requires 2–20 media items");
    if (request.format === "carousel" && (mediaKinds?.length !== mediaUrls.length || mediaKinds.some(k => !["image", "video"].includes(k)))) throw new PermanentError("Threads carousel requires a registry kind for every item");
    const state: ThreadsPublish = { accountId, format: request.format, caption: request.caption, urls: mediaUrls, kinds: mediaKinds ?? [], children: [], stage: "ready" };
    // The worker persists this handle before the first external mutation.
    return { processing: true, providerHandle: JSON.stringify(state) };
  },
  publishStatus: pollThreads,
};

type ThreadsJson = { id?: unknown; status?: string; error_message?: string; error?: { message?: string } };

async function threadsRequest(tokens: TokenSet, path: string, body?: Record<string, string>) {
  const res = await fetch(`${GRAPH}/v1.0/${path}`, {
    headers: { Authorization: `Bearer ${tokens.accessToken}` },
    ...(body ? { method: "POST", body: new URLSearchParams(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const json = (await res.json().catch(() => null) ?? {}) as ThreadsJson;
  const failure = (phase: PublishPhase = "commit_uncertain") =>
    classifyHttp(res.status, json.error?.message, phase, { headers: res.headers, provider: "threads", body: json });
  return { res, json, ok: res.ok && !json.error, failure };
}

/** Once publishing has started, an answer without a known status says nothing: keep checking. */
function containerStatus(json: ThreadsJson, publishing = false): string | undefined {
  if (json.status === "ERROR" || json.status === "EXPIRED") throw new PermanentError(`Threads container ${json.status}: ${json.error_message || "media processing failed"}`);
  if (!publishing && json.status && !["FINISHED", "IN_PROGRESS", "PUBLISHED"].includes(json.status)) throw new PermanentError("Threads container returned an unknown status");
  return json.status;
}

/** A ready reply container. It is invisible until published, so any failure here may start over. */
async function prepareComment(tokens: TokenSet, postId: string, text: string): Promise<string> {
  const notReady = new TransientError("Threads could not prepare the comment.", "pre_commit");
  const call = async (path: string, body?: Record<string, string>) => {
    const answer = await threadsRequest(tokens, path, body);
    if (!answer.ok) throw answer.failure("pre_commit");
    return answer.json;
  };
  try {
    const id = asString((await call("me/threads", { media_type: "TEXT", text, reply_to_id: postId })).id);
    if (!id) throw notReady;
    for (let attempt = 0; ; attempt++) {
      const json = await call(`${encodeURIComponent(id)}?fields=status,error_message`);
      if (!json.status) throw notReady;
      if (containerStatus(json) === "FINISHED") return id;
      const wait = COMMENT_WAITS_MS[attempt];
      if (!wait) throw notReady;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  } catch (err) {
    // An answer that says what to do stands; a lost connection, abort or server error starts over.
    if (err instanceof ProviderError && !(err instanceof TransientError)) throw err;
    throw notReady;
  }
}

type ThreadsPublish = {
  accountId: string; format: string; caption?: string; urls: string[]; kinds: string[];
  children: string[]; container?: string; postId?: string;
  stage: "ready" | "creating" | "publishing" | "published";
};

/** Link of a just published post. The list is read because a read by id is refused (403) for some accounts. */
async function permalink(tokens: TokenSet, postId: string): Promise<string | undefined> {
  try {
    const { json } = await threadsRequest(tokens, "me/threads?fields=id,permalink");
    const { data } = json as { data?: { id?: unknown; permalink?: string }[] };
    return data?.find((post) => asString(post.id) === postId)?.permalink;
  } catch {
    return undefined;
  }
}

async function pollThreads(tokens: TokenSet, handle: PublishHandle, saveHandle?: (handle: string) => Promise<void>): Promise<PublishStatus> {
  const state = JSON.parse(handle.providerHandle) as ThreadsPublish;
  const checkpoint = async () => {
    if (!saveHandle) throw new Error("Threads processing requires durable checkpoints");
    await saveHandle(JSON.stringify(state));
  };
  const published = (): PublishStatus => ({ state: "published", providerHandle: state.postId ?? state.container, postId: state.postId });
  if (state.stage === "published") return published();
  if (state.stage === "creating") return { state: "failed", error: "Threads container creation was interrupted; review before publishing again" };
  const call = async (path: string, body?: Record<string, string>) => {
    const answer = await threadsRequest(tokens, path, body);
    if (!answer.ok) throw answer.failure();
    return answer.json;
  };
  // Back to `ready`, so the next poll may run the step again.
  const release = async () => {
    state.stage = "ready";
    await checkpoint().catch(() => {});
  };
  const create = async (body: Record<string, string>) => {
    state.stage = "creating";
    await checkpoint();
    let json;
    try {
      json = await call(`${encodeURIComponent(state.accountId)}/threads`, body);
    } catch (err) {
      // An answered 4xx proves no container was made; only a timeout/network/5xx leaves it uncertain.
      if (err instanceof ProviderError && !(err instanceof TransientError)) await release();
      throw err;
    }
    const id = asString(json.id);
    if (!id) throw new PermanentError("Threads container response has no id");
    state.stage = "ready";
    return id;
  };
  const status = async (id: string) => {
    const publishing = state.stage === "publishing";
    const json = await call(`${encodeURIComponent(id)}?fields=status,error_message`).catch((err: unknown) => {
      // A refused read says nothing about a publication already started.
      throw publishing && err instanceof PermanentError ? new UnconfirmedPublishError("Threads", err.message) : err;
    });
    return containerStatus(json, publishing);
  };
  try {
    if (!state.container) {
      if (state.format === "carousel") {
        for (let i = state.children.length; i < state.urls.length; i++) {
          const video = state.kinds[i] === "video";
          state.children.push(await create({ media_type: video ? "VIDEO" : "IMAGE", [video ? "video_url" : "image_url"]: state.urls[i]!, is_carousel_item: "true" }));
          await checkpoint();
        }
        for (const id of state.children) if (await status(id) !== "FINISHED") return { state: "accepted" };
      }
      state.container = await create({ media_type: state.format.toUpperCase(),
        ...(state.caption ? { text: state.caption } : {}),
        ...(state.format === "carousel" ? { children: state.children.join(",") } : state.urls[0] ? { [state.format === "video" ? "video_url" : "image_url"]: state.urls[0] } : {}),
      });
      await checkpoint();
      return { state: "accepted" };
    }
    const current = await status(state.container);
    if (current === "PUBLISHED") { state.stage = "published"; await checkpoint(); return published(); }
    if (current !== "FINISHED" || state.stage === "publishing") return { state: "accepted" };
    state.stage = "publishing";
    await checkpoint();
    const answer = await threadsRequest(tokens, `${encodeURIComponent(state.accountId)}/threads_publish`, { creation_id: state.container });
    if (!answer.ok) {
      // Only a 4xx proves nothing was published; a 503 with Retry-After does not.
      if (answer.res.status >= 400 && answer.res.status < 500) await release();
      throw answer.failure();
    }
    state.postId = asString(answer.json.id) || undefined;
    if (!state.postId) return { state: "accepted" };
    state.stage = "published";
    await checkpoint();
    return { ...published(), url: await permalink(tokens, state.postId) };
  } catch (err) {
    if (err instanceof PermanentError) return { state: "failed", error: err.message };
    throw err;
  }
}
