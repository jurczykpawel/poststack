// JWKS fetching for license verification. Ported from the captions verifier with
// one addition for the long-lived server: an `onFreshKeys` hook so the caller can
// persist a last-known-good snapshot to the DB, used as the durable fallback when
// the process cold-boots during a JWKS outage.
//
// Resilience contract: a transient JWKS outage (or an empty response) must never
// revoke a valid token. Order of preference on a failed/empty refresh:
//   last-known-good in-memory cache (up to 7 days) -> pinned fallback -> fail closed.

import type { JwksKey } from "@/lib/license/format";
import { LICENSE_WAIT, licenseEndpoint, type FetchImpl } from "@/lib/license/remote";

interface CacheEntry {
  keys: JwksKey[];
  freshUntil: number; // serve without refetching
  staleUntil: number; // serve on a failed refresh (outage), don't fail closed
}

const jwksCache = new Map<string, CacheEntry>();
const JWKS_FRESH_MS = 300_000; // 5 min
const JWKS_STALE_MS = 7 * 24 * 60 * 60_000; // 7 days serve-stale-on-error
const endpoint = licenseEndpoint<JwksKey[]>();

/** Test seam: clears the in-memory JWKS cache. */
export function __resetJwksCache(): void {
  jwksCache.clear();
  endpoint.reset();
}

/**
 * Parse a pinned JWKS snapshot (`{ keys: [{ kid, alg, pem }] }`) from an env var
 * or DB column. Public-key material — safe to keep in config / the DB.
 */
export function parseJwksJson(raw: string | null | undefined): JwksKey[] {
  if (!raw) return [];
  try {
    const body = JSON.parse(raw) as { keys?: JwksKey[] };
    if (!Array.isArray(body.keys)) return [];
    return body.keys.filter((k): k is JwksKey => !!k && !!k.kid && !!k.pem);
  } catch {
    return [];
  }
}

export interface JwksResult {
  keys: JwksKey[];
  /** True only when the keys were just fetched from the network this call. */
  fresh: boolean;
}

export interface GetJwksOpts {
  url: string;
  fetchImpl?: FetchImpl;
  fallbackKeys?: JwksKey[];
  now?: number;
  /** Invoked with newly-fetched keys so the caller can persist a DB snapshot. */
  onFreshKeys?: (keys: JwksKey[]) => void;
  /** Ask the server even if it failed a moment ago (an administrator's own action). */
  recheck?: boolean;
}

export async function getJwks(opts: GetJwksOpts): Promise<JwksResult> {
  const { url } = opts;
  const fetchImpl = opts.fetchImpl ?? ((u: string, init?: RequestInit) => fetch(u, init));
  const fallbackKeys = opts.fallbackKeys ?? [];
  const nowMs = opts.now ?? Date.now();

  const hit = jwksCache.get(url);
  if (hit && hit.freshUntil > nowMs) return { keys: hit.keys, fresh: false };

  const saved = hit && hit.staleUntil > nowMs ? hit.keys : fallbackKeys.length > 0 ? fallbackKeys : null;
  if (saved && !opts.recheck && endpoint.failedRecently(url, nowMs)) return { keys: saved, fresh: false };

  try {
    // With nothing saved, a slow server must still be able to activate the license.
    const keys = await endpoint.ask(url, nowMs, saved ? LICENSE_WAIT.totalMs : LICENSE_WAIT.requestMs, opts.recheck, async (signal) => {
      const res = await fetchImpl(url, { signal });
      if (!res.ok) throw new Error(`jwks ${res.status}`);
      const body = (await res.json()) as { keys?: JwksKey[] };
      const keys = body.keys ?? [];
      // Treat an empty key set as a soft failure so it can't overwrite good keys.
      if (keys.length === 0) throw new Error("jwks empty");
      jwksCache.set(url, { keys, freshUntil: nowMs + JWKS_FRESH_MS, staleUntil: nowMs + JWKS_STALE_MS });
      return keys;
    });
    opts.onFreshKeys?.(keys);
    return { keys, fresh: true };
  } catch (err) {
    if (saved) return { keys: saved, fresh: false };
    throw err;
  }
}
