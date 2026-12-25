import { authenticateWithScope, hasScope } from "@/lib/auth";
import { ok, noContent, ApiErrors, strictBodyDetails } from "@/lib/api/response";
import { camelizeKeys } from "@/lib/api/serialize";
import { getContent, patchContent, deleteContent } from "@/lib/content/service";
import { withPostDeliveries } from "@/lib/content/post-delivery";
import { contentPatchBody } from "@/lib/content/schemas";
import { assertKnownBrand } from "@/lib/brands/service";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ contentId: string }> };

export async function GET(request: Request, ctx: Ctx): Promise<Response> {
  const auth = await authenticateWithScope(request, "content:read");
  if (!auth) return ApiErrors.unauthorized();
  const { contentId } = await ctx.params;
  const row = await getContent(contentId, auth.workspaceId);
  if (!row) return ApiErrors.notFound("Content");
  if (!hasScope(auth, "posts:read")) {
    const { posts: _posts, ...contentOnly } = row;
    return ok(camelizeKeys(contentOnly));
  }
  return ok(camelizeKeys({ ...row, posts: await withPostDeliveries(row.posts, auth.workspaceId) }));
}

export async function PATCH(request: Request, ctx: Ctx): Promise<Response> {
  const auth = await authenticateWithScope(request, "content:write");
  if (!auth) return ApiErrors.unauthorized();
  const { contentId } = await ctx.params;
  const body = await readJsonBody(request, {});
  const parsed = contentPatchBody.safeParse(body);
  if (!parsed.success) return ApiErrors.validationError(strictBodyDetails(parsed.error, {}));
  await assertKnownBrand(auth.workspaceId, parsed.data.profile);
  const row = await patchContent(contentId, auth.workspaceId, parsed.data);
  if (!row) return ApiErrors.notFound("Content");
  return ok(camelizeKeys(row));
}

export async function DELETE(request: Request, ctx: Ctx): Promise<Response> {
  const auth = await authenticateWithScope(request, "content:write");
  if (!auth) return ApiErrors.unauthorized();
  const { contentId } = await ctx.params;
  if (!(await deleteContent(contentId, auth.workspaceId))) return ApiErrors.notFound("Content");
  return noContent();
}
