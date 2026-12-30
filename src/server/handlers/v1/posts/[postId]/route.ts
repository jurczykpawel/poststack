import { authenticateWithScope } from "@/lib/auth";
import { ok, noContent, ApiErrors, strictBodyDetails } from "@/lib/api/response";
import { camelizeKeys } from "@/lib/api/serialize";
import { getPost, patchPost, deletePost } from "@/lib/content/service";
import { withPostDeliveries } from "@/lib/content/post-delivery";
import { postPatchBody } from "@/lib/content/schemas";
import { actorFromAuth } from "@/lib/audit";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ postId: string }> };

export async function GET(request: Request, ctx: Ctx): Promise<Response> {
  const auth = await authenticateWithScope(request, "posts:read");
  if (!auth) return ApiErrors.unauthorized();
  const { postId } = await ctx.params;
  const row = await getPost(postId, auth.workspaceId);
  if (!row) return ApiErrors.notFound("Post");
  return ok(camelizeKeys((await withPostDeliveries([row], auth.workspaceId, { storySegments: true }))[0]));
}

export async function PATCH(request: Request, ctx: Ctx): Promise<Response> {
  const auth = await authenticateWithScope(request, "posts:write");
  if (!auth) return ApiErrors.unauthorized();
  const { postId } = await ctx.params;
  const body = await readJsonBody(request, {});
  const parsed = postPatchBody.safeParse(body);
  if (!parsed.success) return ApiErrors.validationError(strictBodyDetails(parsed.error, {}));
  const { tiktokConsent, ...patch } = parsed.data;
  const row = await patchPost(postId, auth.workspaceId, patch, { actor: actorFromAuth(auth), tiktokConsent });
  if (!row) return ApiErrors.notFound("Post");
  return ok(camelizeKeys(row));
}

export async function DELETE(request: Request, ctx: Ctx): Promise<Response> {
  const auth = await authenticateWithScope(request, "posts:write");
  if (!auth) return ApiErrors.unauthorized();
  const { postId } = await ctx.params;
  if (!(await deletePost(postId, auth.workspaceId))) return ApiErrors.notFound("Post");
  return noContent();
}
