import { textLength } from "@/lib/text-length";
import type { ConnectedAccount } from "@/lib/platforms/base";
import { safeFetch } from "@/lib/media/ssrf";
import { readProviderBody } from "./download";
import { PermanentError, RateLimitedError, TokenInvalidError, TransientError } from "./errors";
import type { FormatCapability, Provider } from "./types";

export const discordUrl = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/(\d{17,20})\/([\w-]{20,256})\/?$/;
const limit = { maxSizeMB: 20 };
const caption = { maxLength: 2000, required: false };
const formats: FormatCapability[] = [
  { format: "text", media: { min: 0, max: 0, kinds: [] }, caption: { ...caption, required: true }, mediaIngestion: "chunked_upload" },
  { format: "image", media: { min: 1, max: 1, kinds: ["image"] }, image: limit, caption, mediaIngestion: "chunked_upload" },
  { format: "video", media: { min: 1, max: 1, kinds: ["video"] }, video: limit, caption, mediaIngestion: "chunked_upload" },
  { format: "carousel", media: { min: 2, max: 10, kinds: ["image", "video"] }, image: limit, video: limit, caption, mediaIngestion: "chunked_upload" },
];

const unavailable = () => new TransientError("Discord did not confirm delivery", "commit_uncertain");
async function webhook(key: string, body?: string | FormData) {
  const res = await fetch("https://discord.com/api/webhooks/" + key + (body ? "?wait=true" : ""), {
    method: body ? "POST" : "GET", body, redirect: "error", signal: AbortSignal.timeout(90000),
    headers: typeof body === "string" ? { "Content-Type": "application/json" } : undefined,
  }).catch(() => { throw unavailable(); });
  const data = await res.json().catch(() => null);
  if (res.status === 429) {
    const delay = Number(data?.retry_after ?? res.headers.get("retry-after"));
    throw new RateLimitedError("Discord rate limit", Number.isFinite(delay) && delay > 0 ? Math.ceil(delay) : 60, "pre_commit");
  }
  if (res.status >= 500) throw unavailable();
  if (res.status === 401 || res.status === 404 || data?.code === 10015)
    throw new TokenInvalidError("Reconnect Discord with a valid webhook");
  if (res.status === 413 || data?.code === 40005) throw new PermanentError("Discord upload too large. Reduce the file size.");
  if (data?.code === 220001) throw new PermanentError("Discord forums require a thread. Choose a regular text channel.");
  if (!res.ok) throw new PermanentError("Discord rejected the request (" + res.status + ")");
  if (typeof data?.id !== "string" || !/^\d+$/.test(data.id)) throw unavailable();
  return data;
}

export async function connectDiscord(url: string): Promise<ConnectedAccount[]> {
  const match = discordUrl.exec(url);
  if (!match) throw new PermanentError("Invalid Discord webhook URL");
  const key = match[1] + "/" + match[2];
  const hook = await webhook(key);
  if (hook.id !== match[1] || !hook.name || !/^\d+$/.test(hook.guild_id) || !/^\d+$/.test(hook.channel_id))
    throw new PermanentError("Invalid Discord channel");
  return [{ platformId: hook.channel_id, displayName: hook.name, tokens: { access_token: key },
    metadata: { guildId: hook.guild_id, channelId: hook.channel_id } }];
}

export const discordProvider: Provider = {
  id: "discord", label: "Discord",
  capabilities: () => formats,
  connectionModes: () => ["manual_token"],
  requiresTokenRefresh: () => false,
  refreshToken: async tokens => tokens,
  async healthCheck(tokens) {
    const hook = await webhook(tokens.accessToken);
    return { accountId: hook.channel_id, displayName: hook.name };
  },
  async publish({ tokens, request, mediaUrls, mediaKinds, channelMetadata }) {
    const content = request.caption ?? "";
    if (textLength("discord", content) > caption.maxLength) throw new PermanentError("Discord allows 2000 characters");
    const cap = formats.find(f => f.format === request.format);
    if (!cap || mediaUrls.length < cap.media.min || mediaUrls.length > cap.media.max)
      throw new PermanentError("Unsupported Discord format or attachment count");
    const payload = JSON.stringify({ content, allowed_mentions: { parse: [] } });
    const form = new FormData();
    form.set("payload_json", payload);
    for (const [i, url] of mediaUrls.entries()) {
      try {
        const res = await safeFetch(url);
        if (!res.ok) throw new PermanentError("Could not download Discord attachment");
        const bytes = await readProviderBody(res, limit.maxSizeMB * 1024 * 1024);
        const type = res.headers.get("content-type")?.split(";")[0] ?? "";
        const ext = /^(image|video)\/[a-z0-9]+$/.test(type) ? type.split("/")[1] :
          (mediaKinds?.[i] ?? request.format) === "video" ? "mp4" : "jpg";
        form.append(`files[${i}]`, new Blob([bytes], { type }), `media-${i}.${ext}`);
      } catch (e) {
        if (e instanceof PermanentError) throw e;
        throw new TransientError("Discord attachment download failed", "pre_commit");
      }
    }
    const message = await webhook(tokens.accessToken, mediaUrls.length ? form : payload);
    const channel = /^\d+$/.test(message.channel_id) ? message.channel_id : channelMetadata?.channelId;
    return { providerHandle: message.id, url: `https://discord.com/channels/${channelMetadata?.guildId}/${channel}/${message.id}` };
  },
};
