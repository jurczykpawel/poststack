import { TokenInvalidError } from "./errors";
import { getConfig } from "@/lib/settings/config";
import type { TokenData } from "@/lib/platforms/base";
import { googleAccountId } from "./google-account";

export interface GoogleApp { clientId: string; clientSecret: string }

export async function resolveGoogleApp(_workspaceId: string): Promise<GoogleApp> {
  // SEAM (RESELLER1): v1 instance-level settings (env fallback); later per-workspace creds.
  const [clientId, clientSecret] = await Promise.all([getConfig("GOOGLE_CLIENT_ID"), getConfig("GOOGLE_CLIENT_SECRET")]);
  return { clientId, clientSecret };
}

export function buildGoogleAuthUrl(app: GoogleApp, redirectUri: string, state: string, scopes: string[]): string {
  const p = new URLSearchParams({
    client_id: app.clientId, redirect_uri: redirectUri, response_type: "code",
    access_type: "offline", prompt: "consent", include_granted_scopes: "true",
    state, scope: scopes.join(" "),
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p.toString()}`;
}

async function tokenRequest(body: URLSearchParams, fetchImpl = fetch): Promise<{ tokens: TokenData; idToken?: string }> {
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
  });
  const j = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; error?: string };
  if (body.get("grant_type") === "refresh_token" && res.status === 400 && j.error === "invalid_grant") {
    throw new TokenInvalidError("Gmail reconnect required");
  }
  if (!res.ok || !j.access_token) throw new Error(`google token error: ${j.error ?? res.status}`);
  const tokens: TokenData = {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    // expires_at convention is UNIX SECONDS (consumers do new Date(expires_at * 1000)), NOT ms.
    expires_at: j.expires_in ? Math.floor(Date.now() / 1000) + j.expires_in : undefined,
  };
  return { tokens, idToken: j.id_token };
}

export async function exchangeGoogleCode(code: string, redirectUri: string, app: GoogleApp, fetchImpl = fetch): Promise<TokenData & { googleAccountId?: string }> {
  const { tokens, idToken } = await tokenRequest(new URLSearchParams({
    code, redirect_uri: redirectUri, client_id: app.clientId, client_secret: app.clientSecret,
    grant_type: "authorization_code",
  }), fetchImpl);
  return { ...tokens, googleAccountId: googleAccountId(idToken) };
}

// Google omits refresh_token on refresh — callers must preserve the existing stored value (do not persist undefined).
export async function refreshGoogleToken(refreshToken: string, app: GoogleApp, fetchImpl = fetch): Promise<TokenData> {
  return (await tokenRequest(new URLSearchParams({
    refresh_token: refreshToken, client_id: app.clientId, client_secret: app.clientSecret,
    grant_type: "refresh_token",
  }), fetchImpl)).tokens;
}
