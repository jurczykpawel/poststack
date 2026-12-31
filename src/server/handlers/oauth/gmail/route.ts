import { oauthRedirectUri } from "@/lib/public-origin";
import { authenticateSession } from "@/lib/auth";
import { getProvider } from "@/lib/platforms/registry";
import { generateOAuthState, OAUTH_FLOWS } from "@/lib/oauth/state";
import { ApiErrors } from "@/lib/api/response";
import { resolveGoogleApp } from "@/lib/platforms/google-oauth";

export const runtime = "nodejs";

// GET /api/oauth/gmail — start the Google consent flow to connect a Gmail channel.
export async function GET(request: Request) {
  const auth = await authenticateSession(request).catch(() => null);
  if (!auth) return ApiErrors.unauthorized();

  const app = await resolveGoogleApp("");
  if (!app.clientId || !app.clientSecret) {
    return new Response(null, { status: 302, headers: { Location: "/channels?error=gmail_not_configured" } });
  }
  const { state, setCookie } = generateOAuthState(auth, OAUTH_FLOWS.gmail);
  const provider = getProvider("gmail");
  const redirectUri = oauthRedirectUri("gmail");
  const url = await provider.generateAuthUrl(state, redirectUri);

  return new Response(null, { status: 302, headers: { Location: url, "Set-Cookie": setCookie } });
}
