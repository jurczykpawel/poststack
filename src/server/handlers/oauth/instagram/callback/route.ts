import { oauthRedirectUri } from "@/lib/public-origin";
import { declineInsightConsent, finishInsightConsent, insightConsentPath } from "@/lib/insights/consent";
import { getProvider } from "@/lib/platforms/registry";
import { clearOAuthStateCookie, OAUTH_FLOWS } from "@/lib/oauth/state";
import { authenticateOAuthCallback, oauthCallbackFailurePath } from "@/lib/oauth/callback";
import { upsertChannels, assertChannelsAllowed } from "@/lib/channels/upsert";
import { subscribeChannelWebhooks } from "@/lib/channels/subscribe";
import { ProRequiredError } from "@/lib/license/gate";
import { env } from "@/lib/env";
import { loggable } from "@/lib/redact";

export const runtime = "nodejs";

function redirect(path: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: `${env.APP_URL}${path}`, "Set-Cookie": clearOAuthStateCookie() },
  });
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const error = searchParams.get("error");

  if (!state) return redirect("/channels?error=missing_params");

  const callbackAuth = await authenticateOAuthCallback(request, state, OAUTH_FLOWS.instagram);
  if (!callbackAuth.ok) {
    return redirect(oauthCallbackFailurePath(callbackAuth.reason));
  }
  const { auth, purpose } = callbackAuth;
  const ref = purpose.kind === "insights" ? { workspaceId: auth.workspaceId, channelId: purpose.channelId } : null;
  const consentPath = ref ? insightConsentPath(ref.channelId) : null;
  if (error || !code) {
    if (ref) {
      await declineInsightConsent(ref, auth, state).catch(() => {});
      return redirect(consentPath!);
    }
    return redirect(error ? "/channels?error=access_denied" : "/channels?error=missing_params");
  }

  try {
    const provider = getProvider("instagram");
    const redirectUri = oauthRedirectUri("instagram");
    const accounts = await provider.authenticate(code, redirectUri);
    if (ref) {
      await finishInsightConsent(ref, auth, accounts, state);
      return redirect(consentPath!);
    }

    if (accounts.length === 0) return redirect("/channels?error=no_ig_accounts");

    await assertChannelsAllowed(auth.workspaceId, "instagram", accounts);
    await upsertChannels(auth.workspaceId, "instagram", accounts);
    // Auto-subscribe to inbound webhook events (IG events ride the linked Page subscription). Same
    // path as FB + the managed-connection mint, so the account both publishes AND receives on one row.
    await subscribeChannelWebhooks(auth.workspaceId, "instagram", accounts);

    return redirect(`/channels?connected=instagram&count=${accounts.length}`);
  } catch (e) {
    if (ref) {
      await declineInsightConsent(ref, auth, state).catch(() => {});
      return redirect(consentPath!);
    }
    if (e instanceof ProRequiredError) return redirect("/channels?error=pro_required");
    console.error("[oauth/instagram/callback]", loggable(e));
    return redirect("/channels?error=oauth_failed");
  }
}
