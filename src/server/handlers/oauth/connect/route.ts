import { oauthRedirectUri } from "@/lib/public-origin";
import { authenticateSession } from "@/lib/auth";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { ApiErrors } from "@/lib/api/response";
import { startPublishOAuth } from "@/lib/oauth/connect";
import { errorText, isDbError, publicErrorText } from "@/lib/redact";

export const runtime = "nodejs";

// GET /api/oauth/connect/:platform — start the generic publish-provider OAuth flow (TikTok, X,
// LinkedIn, Threads). Meta + YouTube keep their dedicated routes. One handler for every provider
// that exposes an oauthConfig(); the per-platform quirks live in the provider, not here.
// `?pages=1` starts the "connect pages" variant (e.g. LinkedIn Company Pages → picker).
// `?comments=1` also asks for the permission to comment (Threads).
export async function GET(request: Request, platform: string): Promise<Response> {
  const auth = await authenticateSession(request).catch(() => null);
  if (!auth) return ApiErrors.unauthorized();
  try {
    const redirectUri = oauthRedirectUri(`connect/${platform}`);
    const query = new URL(request.url).searchParams;
    const { url, cookies } = await startPublishOAuth(platform, redirectUri, auth,
      { subAccounts: query.get("pages") === "1", ...(query.get("comments") === "1" ? { comments: true } : {}) });
    const headers = new Headers({ Location: url });
    for (const c of cookies) headers.append("Set-Cookie", c);
    return new Response(null, { status: 302, headers });
  } catch (e) {
    if (isDbError(e)) console.error(`[oauth-connect] ${sanitizeForLog(errorText(e))}`);
    return ApiErrors.badRequest(publicErrorText(e));
  }
}
