import { eq } from "drizzle-orm";
import { authenticateWithScope } from "@/lib/auth";
import { db } from "@/lib/db";
import { workspaces } from "@/db/schema";
import { ok, ApiErrors } from "@/lib/api/response";
import { MAX_RETENTION_DAYS } from "@/lib/retention";
import { z } from "zod";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

// GET /api/v1/workspace — current workspace settings.
export async function GET(request: Request) {
  const auth = await authenticateWithScope(request, "settings:read");
  if (!auth) return ApiErrors.unauthorized();

  const workspace = await db.query.workspaces.findFirst({
    where: eq(workspaces.id, auth.workspaceId),
    columns: { id: true, name: true, message_retention_days: true },
  });
  if (!workspace) return ApiErrors.notFound("Workspace");
  return ok(workspace);
}

export const WORKSPACE_NAME_MAX = 100;

const patchSchema = z.object({
  name: z.string().trim().min(1, "Workspace name is required").max(WORKSPACE_NAME_MAX).optional(),
  // null = keep messages forever (retention off). Bounded (the dashboard enforces the same ceiling):
  // an unbounded value would push the retention cron's cutoff Date out of range and throw, and the
  // cron loops every workspace — so a huge value here would DoS retention for all tenants.
  message_retention_days: z.number().int().min(1).max(MAX_RETENTION_DAYS).nullable().optional(),
}).refine((d) => d.name !== undefined || d.message_retention_days !== undefined, { message: "Provide name or message_retention_days" });

// PATCH /api/v1/workspace — update workspace settings: name and/or retention policy (DATA1).
export async function PATCH(request: Request) {
  const auth = await authenticateWithScope(request, "settings:write");
  if (!auth) return ApiErrors.unauthorized();

  const body = await readJsonBody(request, {});
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    return ApiErrors.validationError(parsed.error);
  }

  const [updated] = await db
    .update(workspaces)
    .set(parsed.data)
    .where(eq(workspaces.id, auth.workspaceId))
    .returning({ id: workspaces.id, name: workspaces.name, message_retention_days: workspaces.message_retention_days });
  return ok(updated);
}
