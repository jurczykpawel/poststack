import { oauthRedirectUri } from "@/lib/public-origin";
import { authenticateSession } from "@/lib/auth";
import { generateOAuthState, OAUTH_FLOWS } from "@/lib/oauth/state";
import { getConfig } from "@/lib/settings/config";
import { ApiErrors } from "@/lib/api/response";
import { googleAuthUrl } from "@/lib/youtube/client";

export const runtime = "nodejs";

// GET /api/oauth/youtube — start the Google consent flow to connect a YouTube channel.
export async function GET(request: Request) {
  const auth = await authenticateSession(request).catch(() => null);
  if (!auth) return ApiErrors.unauthorized();
  const clientId = await getConfig("GOOGLE_CLIENT_ID");
  if (!clientId) {
    return new Response(null, { status: 302, headers: { Location: "/channels?error=youtube_not_configured" } });
  }
  const { state, setCookie } = generateOAuthState(auth, OAUTH_FLOWS.youtube);
  const redirectUri = oauthRedirectUri("youtube");
  const url = googleAuthUrl({ clientId, redirectUri, state });
  return new Response(null, { status: 302, headers: { Location: url, "Set-Cookie": setCookie } });
}
