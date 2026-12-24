import { env } from "@/lib/env";
import type { IpCategory } from "@/lib/net/ip-classify";
import { assertSafeUrl, safeFetch, type Resolver, type Connector } from "@/lib/net/safe-fetch";

/** Categories webhook delivery (alert + outbound) may target. Secure-by-default: public only.
 *  With WEBHOOK_ALLOW_PRIVATE_TARGETS, a self-host operator may also target loopback/private/CGNAT
 *  receivers (e.g. an internal n8n). link_local(=cloud metadata)/unspecified/multicast/unknown are
 *  NEVER included — the safe-fetch core blocks them regardless. */
export function webhookAllow(): ReadonlySet<IpCategory> {
  return env.WEBHOOK_ALLOW_PRIVATE_TARGETS
    ? new Set<IpCategory>(["public", "loopback", "private", "cgnat"])
    : new Set<IpCategory>(["public"]);
}

export const assertSafeWebhookTarget = (url: string, opts: { resolve?: Resolver } = {}) =>
  assertSafeUrl(url, { allow: webhookAllow(), resolve: opts.resolve });

export const safeFetchWebhook = (
  url: string,
  init: RequestInit = {},
  opts: { resolve?: Resolver; connect?: Connector; deadlineMs?: number } = {},
) =>
  safeFetch(url, init, {
    allow: webhookAllow(),
    resolve: opts.resolve,
    connect: opts.connect,
    deadlineMs: opts.deadlineMs,
  });

export const INVALID_WEBHOOK_HOST = "the host name is not valid";

// DNS host name: labels of 1–63 letters, digits, hyphens (not at either end) or underscores (Docker
// service names), at most 253 characters, optional trailing dot. IP literals are checked elsewhere.
function invalidHostName(host: string): boolean {
  if (/^[\d.]+$|^\[/.test(host)) return false;
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  return !name || name.length > 253 || name.split(".").some(label => !/^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label));
}

export const WEBHOOK_URL_CREDENTIALS = "the address must be without a user name or password";

/** Save-time check for a stored webhook URL: http(s) only, a well-formed host name, and literal IPs and
 *  localhost names get the delivery-time category rules. Other hostnames are not resolved here (offline
 *  save) — delivery re-checks them via safeFetchWebhook. */
export async function webhookUrlError(url: string): Promise<string | null> {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (parsed?.username || parsed?.password) return WEBHOOK_URL_CREDENTIALS;
  const host = parsed?.hostname ?? "";
  if (host && invalidHostName(host)) return INVALID_WEBHOOK_HOST;
  const offline = (h: string) => /^[\d.]+$|:/.test(h) ? h : /^(.+\.)?localhost\.?$/i.test(h) ? "127.0.0.1" : "93.184.216.34";
  try {
    await assertSafeWebhookTarget(url, { resolve: async (h) => [offline(h)] });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "invalid URL";
  }
}
