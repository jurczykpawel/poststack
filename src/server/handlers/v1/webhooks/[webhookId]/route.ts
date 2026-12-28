import { authenticateWithScope } from "@/lib/auth";
import { ok, noContent, ApiErrors, strictBodyDetails } from "@/lib/api/response";
import { proGate } from "@/lib/api/pro-gate";
import { getEndpoint, updateEndpoint, deleteEndpoint } from "@/lib/webhooks/endpoints";
import { serializeEndpoint } from "../serialize";
import { z } from "zod";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ webhookId: string }> };

const patchSchema = z.strictObject({
  url: z.string().min(1).max(2000).optional(),
  event_types: z.array(z.string().min(1).max(100)).max(50).optional(),
  active: z.boolean().optional(),
  // Omitted = leave existing headers untouched; {} explicitly clears them (mirrors the service layer —
  // see endpoints.ts updateEndpoint). Never echoed back.
  headers: z.record(z.string().min(1).max(200), z.string().max(4000)).optional(),
  extra_payload_fields: z.record(z.string(), z.unknown()).optional(),
});

// GET /api/v1/webhooks/:webhookId
export async function GET(request: Request, ctx: Ctx) {
  const auth = await authenticateWithScope(request, "webhooks:read");
  if (!auth) return ApiErrors.unauthorized();
  const gate = await proGate("outbound_webhooks");
  if (gate) return gate;

  const { webhookId } = await ctx.params;
  const ep = await getEndpoint(auth.workspaceId, webhookId);
  if (!ep) return ApiErrors.notFound("Webhook endpoint");
  return ok(serializeEndpoint(ep));
}

// PATCH /api/v1/webhooks/:webhookId — update url / event types / active.
export async function PATCH(request: Request, ctx: Ctx) {
  const auth = await authenticateWithScope(request, "webhooks:write");
  if (!auth) return ApiErrors.unauthorized();
  const gate = await proGate("outbound_webhooks");
  if (gate) return gate;

  const { webhookId } = await ctx.params;
  const body = await readJsonBody(request, null);
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) return ApiErrors.validationError(strictBodyDetails(parsed.error, { events: "Use event_types instead." }));

  // updateEndpoint throws ApiError(404) for an unknown/cross-tenant id, 422 for a bad url/type.
  const ep = await updateEndpoint(auth.workspaceId, webhookId, {
    url: parsed.data.url,
    eventTypes: parsed.data.event_types,
    active: parsed.data.active,
    headers: parsed.data.headers,
    extraFields: parsed.data.extra_payload_fields,
  });
  return ok(serializeEndpoint(ep));
}

// DELETE /api/v1/webhooks/:webhookId — remove the endpoint and its deliveries.
export async function DELETE(request: Request, ctx: Ctx) {
  const auth = await authenticateWithScope(request, "webhooks:write");
  if (!auth) return ApiErrors.unauthorized();
  const gate = await proGate("outbound_webhooks");
  if (gate) return gate;

  const { webhookId } = await ctx.params;
  await deleteEndpoint(auth.workspaceId, webhookId); // throws ApiError(404) if missing
  return noContent();
}
