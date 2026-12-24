import { createHash } from "node:crypto";
import { ApiError } from "@/lib/api/response";
import { LIMITS } from "@/lib/api/limits";

/** Read + length-cap the Idempotency-Key header (a btree UNIQUE column). Over the limit → 422. */
export function readIdempotencyKey(request: Request): string | undefined {
  const v = request.headers.get("Idempotency-Key") ?? undefined;
  if (v && v.length > LIMITS.ref) {
    throw new ApiError("invalid_request", `Idempotency-Key exceeds ${LIMITS.ref} characters`, 422);
  }
  return v;
}

/** sha256 of the raw request body with object keys sorted, so key order does not matter. */
export function requestFingerprint(body: unknown): string {
  const sorted = JSON.stringify(body, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
  return createHash("sha256").update(sorted).digest("hex");
}

/** A used key must come with the request it was first used with. Rows without a fingerprint accept any. */
export function assertSameRequest(stored: string | null, fingerprint: string | undefined): void {
  if (stored && stored !== fingerprint) {
    throw new ApiError("idempotency_key_reused", "Idempotency-Key was already used with a different request body", 422);
  }
}
