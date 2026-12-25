import { and, eq, isNull } from "drizzle-orm";
import { authenticateWithScope } from "@/lib/auth";
import { db } from "@/lib/db";
import { channels } from "@/db/schema";
import { ok, noContent, ApiErrors, ApiError, apiErrorResponse } from "@/lib/api/response";
import { recordAudit, actorFromAuth, AuditAction } from "@/lib/audit";
import { z } from "zod";
import { hasFeature } from "@/lib/license/gate";
import { env } from "@/lib/env";
import { deleteChannel, resolveChannelPublishTarget, updateChannel } from "@/lib/channels/service";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

const DETAIL_COLUMNS = {
  default_auto_story: true,
  default_auto_story_mode: true,
  publish_target: true,
  id: true,
  platform: true,
  platform_id: true,
  display_name: true,
  username: true,
  profile_picture: true,
  status: true,
  last_error: true,
  last_health_at: true,
  created_at: true,
} as const;

// GET /api/v1/channels/:channelId
export async function GET(
  request: Request,
  { params }: { params: Promise<{ channelId: string }> }
) {
  const auth = await authenticateWithScope(request, "channels:read");
  if (!auth) return ApiErrors.unauthorized();

  const { channelId } = await params;
  const channel = await db.query.channels.findFirst({
    where: and(eq(channels.id, channelId), eq(channels.workspace_id, auth.workspaceId), isNull(channels.deleted_at)),
    // webhook_secret is machine-only (the app registers + verifies it); never in the API response.
    columns: DETAIL_COLUMNS,
  });

  if (!channel) return ApiErrors.notFound();
  return ok({ ...channel, is_active: channel.status === "active" });
}

const patchSchema = z.object({
  default_auto_story: z.boolean().optional(),
  default_auto_story_mode: z.enum(["card", "media"]).optional(),
  display_name: z.string().min(1).max(100).optional(),
  // Telegram only; null/"" clears. Checked against Telegram before it is saved.
  publish_target: z.string().max(64).nullable().optional(),
  // Manual status changes only — needs_reauth is set by the system.
  status: z.enum(["active", "paused", "disabled"]).optional(),
  // Backward-compatible boolean alias (true → active, false → disabled).
  is_active: z.boolean().optional(),
});

// PATCH /api/v1/channels/:channelId — update name or toggle active
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ channelId: string }> }
) {
  const auth = await authenticateWithScope(request, "channels:write");
  if (!auth) return ApiErrors.unauthorized();

  const { channelId } = await params;
  const body = await readJsonBody(request, {});
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    return ApiErrors.validationError(parsed.error);
  }

  const existing = await db.query.channels.findFirst({
    where: and(eq(channels.id, channelId), eq(channels.workspace_id, auth.workspaceId), isNull(channels.deleted_at)),
    columns: { id: true },
  });
  if (!existing) return ApiErrors.notFound();
  if (Object.keys(parsed.data).length === 0) {
    return ApiErrors.validationError([{ path: "", message: "No fields to update" }]);
  }

  if ((parsed.data.default_auto_story !== undefined || parsed.data.default_auto_story_mode !== undefined) && !await hasFeature("auto_story")) {
    return ApiErrors.proRequired("auto_story", env.LICENSE_UPGRADE_URL);
  }
  const data: { publish_target?: string | null; display_name?: string; status?: "active" | "paused" | "disabled"; default_auto_story?: boolean; default_auto_story_mode?: "card" | "media" } = {};
  if (parsed.data.default_auto_story !== undefined) data.default_auto_story = parsed.data.default_auto_story;
  if (parsed.data.default_auto_story_mode !== undefined) data.default_auto_story_mode = parsed.data.default_auto_story_mode;
  if (parsed.data.publish_target !== undefined) data.publish_target = await resolveChannelPublishTarget(auth.workspaceId, channelId, parsed.data.publish_target);
  if (parsed.data.display_name !== undefined) data.display_name = parsed.data.display_name;
  if (parsed.data.status !== undefined) data.status = parsed.data.status;
  else if (parsed.data.is_active !== undefined) data.status = parsed.data.is_active ? "active" : "disabled";

  let updated;
  try {
    updated = await updateChannel(auth.workspaceId, channelId, data);
  } catch (err) {
    if (err instanceof ApiError) return err.status === 404 ? ApiErrors.notFound() : apiErrorResponse(err);
    throw err;
  }

  return ok({ ...updated, is_active: updated.status === "active" });
}

// DELETE /api/v1/channels/:channelId — disconnect channel
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ channelId: string }> }
) {
  const auth = await authenticateWithScope(request, "channels:write");
  if (!auth) return ApiErrors.unauthorized();

  const { channelId } = await params;
  try {
    await deleteChannel(auth.workspaceId, channelId);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return ApiErrors.notFound();
    throw err;
  }

  await recordAudit({
    workspaceId: auth.workspaceId,
    actor: actorFromAuth(auth),
    action: AuditAction.ChannelDisconnected,
    targetType: "channel",
    targetId: channelId,
  });

  return noContent();
}
