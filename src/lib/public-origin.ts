import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "@/lib/env";

const requestOrigin = new AsyncLocalStorage<string | undefined>();

export function withRequestOrigin<T>(host: string | undefined, action: () => T): T {
  return requestOrigin.run(host ? env.ADDITIONAL_APP_ORIGINS?.get(host.toLowerCase()) : undefined, action);
}

export function publicOrigin(): string {
  return requestOrigin.getStore() ?? env.APP_URL.replace(/\/+$/, "");
}

export function oauthRedirectUri(flow: string): string {
  const origins = env.OAUTH_CALLBACK_ORIGINS;
  const provider = flow.slice(flow.lastIndexOf("/") + 1);
  const origin = origins?.get(provider) ?? origins?.get("*") ?? env.APP_URL.replace(/\/+$/, "");
  return `${origin}/api/oauth/${flow}/callback`;
}
