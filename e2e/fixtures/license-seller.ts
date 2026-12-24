// Preloaded (`bun --preload`) by the e2e commands only: answers the seller's license endpoints with
// the test key and an empty revocation list. Not part of the app or its Docker image.
import { LICENSE_JWKS_URL, LICENSE_REVOCATION_URL } from "../../src/lib/license/seller";
import { E2E_JWKS } from "./keys";

const nativeFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === LICENSE_JWKS_URL) return Response.json(E2E_JWKS);
  if (url.startsWith(`${LICENSE_REVOCATION_URL}&`)) return Response.json({ order_hashes: [] });
  return nativeFetch(input, init);
}) as typeof fetch;
