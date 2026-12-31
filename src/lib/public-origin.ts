import { env } from "@/lib/env";

export function oauthRedirectUri(flow: string): string {
  const origins = env.OAUTH_CALLBACK_ORIGINS;
  const provider = flow.slice(flow.lastIndexOf("/") + 1);
  const origin = origins?.get(provider) ?? origins?.get("*") ?? env.APP_URL.replace(/\/+$/, "");
  return `${origin}/api/oauth/${flow}/callback`;
}
