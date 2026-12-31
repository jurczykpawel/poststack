import { oauthRedirectUri } from "@/lib/public-origin";
import { beginInsightConsent } from "@/lib/insights/consent";
import { authenticateSession } from "@/lib/auth";
import { getProvider } from "@/lib/platforms/registry";
import { generateOAuthState, OAUTH_FLOWS } from "@/lib/oauth/state";
import { ApiErrors } from "@/lib/api/response";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const auth = await authenticateSession(request).catch(() => null);
  if (!auth) return ApiErrors.unauthorized();
  const params = new URL(request.url).searchParams;
  if (params.get("purpose") === "insights") {
    return beginInsightConsent({ workspaceId: auth.workspaceId, channelId: params.get("channel") ?? "" }, auth);
  }

  const { state, setCookie } = generateOAuthState(auth, OAUTH_FLOWS.instagram);
  const provider = getProvider("instagram");
  const redirectUri = oauthRedirectUri("instagram");
  const url = await provider.generateAuthUrl(state, redirectUri);

  return new Response(null, { status: 302, headers: { Location: url, "Set-Cookie": setCookie } });
}
