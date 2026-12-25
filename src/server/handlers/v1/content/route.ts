import { authenticateWithScope } from "@/lib/auth";
import { ok, created, ApiErrors, strictBodyDetails } from "@/lib/api/response";
import { camelizeKeys } from "@/lib/api/serialize";
import { clampLimit } from "@/lib/api/pagination";
import { listContent, createContent } from "@/lib/content/service";
import { contentCreateBody } from "@/lib/content/schemas";
import { assertKnownBrand } from "@/lib/brands/service";
import { readIdempotencyKey, requestFingerprint } from "@/lib/api/idempotency-key";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const auth = await authenticateWithScope(request, "content:read");
  if (!auth) return ApiErrors.unauthorized();
  const q = new URL(request.url).searchParams;
  const res = await listContent({
    workspaceId: auth.workspaceId,
    limit: clampLimit(q.get("limit") ?? undefined),
    cursor: q.get("cursor") ?? undefined,
    sort: q.get("sort") ?? undefined,
    status: q.get("status") ?? undefined,
    profile: q.get("profile") ?? undefined,
    contentType: q.get("contentType") ?? undefined,
    q: q.get("q") ?? undefined,
  });
  return ok(camelizeKeys(res));
}

export async function POST(request: Request): Promise<Response> {
  const auth = await authenticateWithScope(request, "content:write");
  if (!auth) return ApiErrors.unauthorized();
  const body = await readJsonBody(request, {});
  const parsed = contentCreateBody.safeParse(body);
  if (!parsed.success) return ApiErrors.validationError(strictBodyDetails(parsed.error, {}));
  await assertKnownBrand(auth.workspaceId, parsed.data.profile);
  const row = await createContent(parsed.data, auth.workspaceId, readIdempotencyKey(request), requestFingerprint(body));
  return created(camelizeKeys(row));
}
