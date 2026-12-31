import { connectDiscord, discordUrl } from "@/lib/providers/discord";
import { authenticateWithScope } from "@/lib/auth";
import { getProvider } from "@/lib/platforms/registry";
import { MetaTokenError } from "@/lib/platforms/meta-token";
import { upsertChannels, assertChannelsAllowed } from "@/lib/channels/upsert";
import { subscribeChannelWebhooks } from "@/lib/channels/subscribe";
import { recordAudit, actorFromAuth, AuditAction } from "@/lib/audit";
import { created, ApiErrors } from "@/lib/api/response";
import { z } from "zod";
import { connectTikTokToken } from "@/lib/providers/tiktok";
import { subscribeZernio } from "@/lib/channels/zernio-webhook";
import { connectZernio } from "@/lib/providers/zernio";
import { ProviderError } from "@/lib/providers/errors";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

const schema = z.discriminatedUnion("platform", [z.object({
  platform: z.enum(["facebook", "instagram"]),
  token: z.string().trim().min(20, "Token is too short — paste the full long-lived access token (usually over 100 characters)"),
}), z.object({
  platform: z.literal("discord"), token: z.string().trim().regex(discordUrl, "Paste a Discord channel webhook URL"),
}), z.object({
  platform: z.literal("tiktok"),
  access_token: z.string().trim().min(1).max(4096),
  refresh_token: z.string().trim().min(1).max(4096),
  client_key: z.string().trim().min(1).max(256),
  client_secret: z.string().trim().min(1).max(4096),
}), z.object({ platform: z.literal("gmail") }).passthrough()]);

const zernioSchema = z.object({ platform: z.literal("tiktok"), zernio_api_key: z.string().trim().min(1).max(512) });

// POST /api/v1/channels/connect-token — connect with a pasted Meta or TikTok token.
export async function POST(request: Request) {
  const auth = await authenticateWithScope(request, "channels:write");
  if (!auth) return ApiErrors.unauthorized();

  const body = await readJsonBody(request, {});
  const zernio = !!body && typeof body === "object" && "zernio_api_key" in body;
  const parsed = (zernio ? zernioSchema : schema).safeParse(body);
  if (!parsed.success) {
    return ApiErrors.validationError(parsed.error);
  }

  // Decision (#136): Gmail is connected through the dashboard consent flow, which runs with this
  // instance's own Google OAuth client. A pasted refresh token issued by another Google client cannot
  // be refreshed here, so this endpoint does not take Gmail tokens.
  if (parsed.data.platform === "gmail") {
    return ApiErrors.badRequest("Connect Gmail in the dashboard (Channels → Gmail tile): it runs Google consent with this instance's own OAuth client. This endpoint does not accept Gmail tokens, and a token issued by another Google client cannot be refreshed here");
  }

  let accounts;
  try {
    if ("zernio_api_key" in parsed.data) accounts = await connectZernio(parsed.data.zernio_api_key);
    else if (parsed.data.platform === "tiktok") accounts = await connectTikTokToken(parsed.data);
    else if (parsed.data.platform === "discord") accounts = await connectDiscord(parsed.data.token);
    else {
      const provider = getProvider(parsed.data.platform);
      if (!provider.connectWithToken) return ApiErrors.badRequest("Platform does not support manual token connection");
      accounts = await provider.connectWithToken(parsed.data.token);
    }
  } catch (err) {
    // A MetaTokenError carries a specific, user-facing reason (foreign app / invalid / expired /
    // missing scope) — surface it. Anything else stays a generic message.
    // Zernio errors are written for the user and never carry the key.
    if (zernio && err instanceof ProviderError) return ApiErrors.badRequest(err.message);
    if (err instanceof MetaTokenError) return ApiErrors.badRequest(err.message);
    return ApiErrors.badRequest("Token validation failed — check the token and its permissions");
  }
  if (accounts.length === 0) {
    return ApiErrors.badRequest("No pages or accounts are accessible with this token");
  }

  if (!zernio) await assertChannelsAllowed(auth.workspaceId, parsed.data.platform, accounts);
  const saved = await upsertChannels(auth.workspaceId, parsed.data.platform, accounts, {
    connectionMode: "manual_token",
    ...(zernio ? { skipTakenTikTokAccounts: true } : {}),
  });
  const skipped: string[] = [];
  if ("zernio_api_key" in parsed.data) {
    const ids = new Set(saved.savedPlatformIds);
    for (const account of accounts) if (!ids.has(account.platformId)) skipped.push(account.displayName);
    accounts = accounts.filter(account => ids.has(account.platformId));
    if (!accounts.length) return ApiErrors.conflict(`TikTok account ${skipped[0]} is already connected to another workspace on this instance.`);
    await subscribeZernio(auth.workspaceId, parsed.data.zernio_api_key, accounts);
  }
  // Auto-subscribe to inbound webhook events, same path as the OAuth callbacks + the managed-connection
  // mint, so a pasted-token channel both publishes AND receives on one row (best-effort; flags any
  // that fail rather than failing the connect).
  if (parsed.data.platform !== "tiktok" && parsed.data.platform !== "discord") await subscribeChannelWebhooks(auth.workspaceId, parsed.data.platform, accounts);

  await recordAudit({
    workspaceId: auth.workspaceId,
    actor: actorFromAuth(auth),
    action: AuditAction.ChannelConnected,
    targetType: "channel",
    metadata: { platform: parsed.data.platform, mode: "manual_token", connected: accounts.length },
  });

  return created({ connected: accounts.length, ...(skipped.length ? { skipped } : {}) });
}
