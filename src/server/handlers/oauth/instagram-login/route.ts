import { oauthRedirectUri } from "@/lib/public-origin";
import { beginInsightConsent } from "@/lib/insights/consent";
import { authenticateSession } from "@/lib/auth";
import { generateOAuthState, OAUTH_FLOWS } from "@/lib/oauth/state";
import { ApiErrors } from "@/lib/api/response";
import { getConfig } from "@/lib/settings/config";
import { buildInstagramLoginAuthUrl } from "@/lib/platforms/instagram-login";

export const runtime = "nodejs";

// Start the Instagram Business Login flow (IGML5). Distinct from /api/oauth/instagram (the
// Facebook-Login-derived IG flow) — this one mints the IGQW messaging token used to receive/reply to
// IG DMs at Standard Access. The callback augments the existing IG channel with that token.
export async function GET(request: Request) {
  const auth = await authenticateSession(request).catch(() => null);
  if (!auth) return ApiErrors.unauthorized();
  const params = new URL(request.url).searchParams;
  if (params.get("purpose") === "insights") {
    return beginInsightConsent({ workspaceId: auth.workspaceId, channelId: params.get("channel") ?? "" }, auth);
  }

  // Guard: if IG-Login isn't configured (self-hoster hasn't set the app credentials), don't proceed
  // into a broken OAuth (empty client_id → inbound webhooks 403). getConfig returns "" when unset.
  const [appId, appSecret] = await Promise.all([getConfig("INSTAGRAM_APP_ID"), getConfig("INSTAGRAM_APP_SECRET")]);
  if (!appId || !appSecret) {
    return new Response(null, { status: 302, headers: { Location: "/channels?error=instagram_login_not_configured" } });
  }

  const { state, setCookie } = generateOAuthState(auth, OAUTH_FLOWS.instagramLogin);
  const redirectUri = oauthRedirectUri("instagram-login");
  const url = await buildInstagramLoginAuthUrl(state, redirectUri);

  return new Response(null, { status: 302, headers: { Location: url, "Set-Cookie": setCookie } });
}
