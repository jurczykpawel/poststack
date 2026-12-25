import { authenticateWithScope } from "@/lib/auth";
import { ok, created, ApiErrors, strictBodyDetails } from "@/lib/api/response";
import { camelizeKeys } from "@/lib/api/serialize";
import { clampLimit } from "@/lib/api/pagination";
import { listPosts, createPost } from "@/lib/content/service";
import { withPostDeliveries } from "@/lib/content/post-delivery";
import { postCreateBody } from "@/lib/content/schemas";
import { readIdempotencyKey, requestFingerprint } from "@/lib/api/idempotency-key";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const auth = await authenticateWithScope(request, "posts:read");
  if (!auth) return ApiErrors.unauthorized();
  const q = new URL(request.url).searchParams;
  const res = await listPosts({
    workspaceId: auth.workspaceId,
    limit: clampLimit(q.get("limit") ?? undefined),
    cursor: q.get("cursor") ?? undefined,
    sort: q.get("sort") ?? undefined,
    contentId: q.get("contentId") ?? undefined,
    platform: q.get("platform") ?? undefined,
    status: q.get("status") ?? undefined,
    q: q.get("q") ?? undefined,
  });
  return ok(camelizeKeys({ ...res, items: await withPostDeliveries(res.items, auth.workspaceId) }));
}

export async function POST(request: Request): Promise<Response> {
  const auth = await authenticateWithScope(request, "posts:write");
  if (!auth) return ApiErrors.unauthorized();
  const body = await readJsonBody(request, {});
  const parsed = postCreateBody.safeParse(body);
  if (!parsed.success) return ApiErrors.validationError(strictBodyDetails(parsed.error, {}));
  const row = await createPost(parsed.data, auth.workspaceId, readIdempotencyKey(request), undefined, requestFingerprint(body));
  return created(camelizeKeys(row));
}
