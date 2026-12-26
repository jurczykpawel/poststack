import { oauthCredentials } from "@/lib/providers/oauth-credentials";
import { getConfig } from "@/lib/settings/config";
import { refreshGoogleAccessToken, YouTubeApiError } from "./client";

export async function refreshYouTubeAccessToken(refreshToken: string) {
  const dashboard = { clientId: await getConfig("GOOGLE_CLIENT_ID"), clientSecret: await getConfig("GOOGLE_CLIENT_SECRET") };
  const direct = await oauthCredentials("youtube");
  let revoked: YouTubeApiError | undefined;
  let refused: YouTubeApiError | undefined;
  let uncertain: unknown;
  for (const app of [dashboard, direct]) {
    if (!app.clientId && !app.clientSecret) continue;
    if (!app.clientId || !app.clientSecret) {
      // This may be the app that owns the token, so another app's refusal proves nothing.
      uncertain ??= new YouTubeApiError(503, "Google app settings are incomplete");
      continue;
    }
    if (app === direct && app.clientId === dashboard.clientId && app.clientSecret === dashboard.clientSecret) continue;
    try {
      return await refreshGoogleAccessToken({ ...app, refreshToken });
    } catch (err) {
      if (err instanceof YouTubeApiError && err.reconnectRequired) revoked = err;
      else if (err instanceof YouTubeApiError && err.unauthorizedClient) refused = err;
      else uncertain ??= err;
    }
  }
  // A transient failure may have come from the only app that owns the token.
  throw uncertain ?? revoked ?? refused ?? new YouTubeApiError(503, "Google app settings are missing");
}
