import { authenticateWithScope } from "@/lib/auth";
import { applyGmailQuery } from "@/lib/channels/service";
import { ok, ApiErrors, ApiError, apiErrorResponse } from "@/lib/api/response";
import { z } from "zod";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

const schema = z.object({
  query: z.string().max(1000),
});

// POST /api/v1/channels/:id/gmail-filter — save gmail_query for a Gmail channel
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateWithScope(request, "channels:write");
  if (!auth) return ApiErrors.unauthorized();

  const { id } = await params;
  const body = await readJsonBody(request, {});
  const parsed = schema.safeParse(body);
  if (!parsed.success) return ApiErrors.validationError(parsed.error);

  try {
    const updated = await applyGmailQuery(auth.workspaceId, id, parsed.data.query);
    if (!updated) return ApiErrors.notFound();
    return ok(updated);
  } catch (e) {
    if (e instanceof ApiError) return apiErrorResponse(e);
    throw e;
  }
}
