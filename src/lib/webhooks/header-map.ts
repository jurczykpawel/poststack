import { ApiError } from "@/lib/api/response";
import { encryptString, decryptString, type SecretContext } from "@/lib/crypto";

/** Custom HTTP header name → value, as entered by the operator. */
export type HeaderMap = Record<string, string>;

export function isTransportManagedHeader(name: string): boolean {
  return /^(?:(?:transfer-encoding|connection|keep-alive|upgrade|te|trailer|host|content-length|expect|http2-settings)$|proxy-)/i.test(name);
}

function assertHeaderSyntax(map: HeaderMap | undefined): void {
  for (const [name, value] of Object.entries(map ?? {})) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || name.length > 200) {
      throw new ApiError("invalid_request", "Custom header names must be valid HTTP header names (maximum 200 characters).", 422);
    }
    if (value.length > 4000 || [...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) {
      throw new ApiError("invalid_request", "Custom header values must contain no control characters (maximum 4000 characters).", 422);
    }
    try {
      new Headers({ [name]: value });
    } catch {
      throw new ApiError("invalid_request", "Custom header values must be valid HTTP header values.", 422);
    }
  }
}

/** Validate custom headers before storing them for outbound webhook delivery. */
export function assertValidHeaderMap(map: HeaderMap | undefined): void {
  assertHeaderSyntax(map);
  const name = Object.keys(map ?? {}).find(isTransportManagedHeader);
  if (name !== undefined) {
    const message = `Custom header ${name} is managed by the transport.`;
    throw new ApiError("invalid_request", message, 422, [{ path: "headers", message }]);
  }
}

/** Saved headers belong to one server (protocol, host, port): a move to another one needs them sent again. */
export function assertHeadersFitServer(savedUrl: string, nextUrl: string, saved: HeaderMap): void {
  const server = (url: string) => (URL.canParse(url) ? new URL(url).origin : url);
  if (Object.keys(saved).length === 0 || server(savedUrl) === server(nextUrl)) return;
  const message = "Custom headers belong to one server. Enter them again for the new address, or clear them.";
  throw new ApiError("invalid_request", message, 422, [{ path: "headers", message }]);
}

/** Encrypt a header map for storage. Empty/undefined map -> null (no headers configured). */
export function encryptHeaderMap(map: HeaderMap | undefined): string | null {
  if (!map || Object.keys(map).length === 0) return null;
  return encryptString(JSON.stringify(map));
}

/** Decrypt stored header text back into a map. Null/garbage -> {} (never throws into a send path). */
export function decryptHeaderMap(stored: string | null, context?: SecretContext): HeaderMap {
  if (!stored) return {};
  try {
    return JSON.parse(decryptString(stored, context)) as HeaderMap;
  } catch (error) {
    if (stored.startsWith("ps2.")) throw error;
    return {};
  }
}

/** Parse a `Key: Value` per-line textarea into a header map (blank lines skipped; a line without `Name:` is a 422). */
export function parseHeaderLines(raw: string): HeaderMap {
  const out: HeaderMap = Object.create(null);
  const names = new Map<string, string>();
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    const i = line.indexOf(":");
    if (!line.trim()) continue;
    if (i <= 0) throw new ApiError("invalid_request", "Each custom header line must look like Name: value.", 422);
    if ([...line].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) {
      throw new ApiError("invalid_request", "Custom header lines must contain no control characters.", 422);
    }
    const key = line.slice(0, i).trim();
    const val = line.slice(i + 1).trim();
    const lower = key.toLowerCase();
    const name = names.get(lower) ?? key;
    names.set(lower, name);
    out[name] = val;
  }
  assertHeaderSyntax(out);
  return out;
}
