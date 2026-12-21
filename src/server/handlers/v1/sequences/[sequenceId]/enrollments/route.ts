import { and, desc, eq, isNotNull, lt, or, type SQL } from "drizzle-orm";
import { authenticateWithScope } from "@/lib/auth";
import { db } from "@/lib/db";
import { sequences, sequenceEnrollments, contacts } from "@/db/schema";
import { ok, ApiErrors } from "@/lib/api/response";
import { z } from "zod";

export const runtime = "nodejs";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
  // Only enrollments where a step was skipped (e.g. outside Meta's 24 h window).
  skipped: z.enum(["true", "false"]).optional(),
});

// Keyset cursor over (enrolled_at DESC, id DESC): base64url("<iso>|<uuid>").
const encodeCursor = (at: Date, id: string) => Buffer.from(`${at.toISOString()}|${id}`).toString("base64url");
function decodeCursor(raw: string): { at: Date; id: string } | null {
  const [iso, id] = Buffer.from(raw, "base64url").toString().split("|");
  const at = new Date(iso ?? "");
  return Number.isNaN(at.getTime()) || !z.string().uuid().safeParse(id).success ? null : { at, id };
}

// GET /api/v1/sequences/:id/enrollments
export async function GET(
  request: Request,
  { params }: { params: Promise<{ sequenceId: string }> }
) {
  const auth = await authenticateWithScope(request, "sequences:read");
  if (!auth) return ApiErrors.unauthorized();

  const { sequenceId } = await params;
  const sequence = await db.query.sequences.findFirst({
    where: and(eq(sequences.id, sequenceId), eq(sequences.workspace_id, auth.workspaceId)),
    columns: { id: true },
  });
  if (!sequence) return ApiErrors.notFound();

  const parsed = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return ApiErrors.validationError(parsed.error);
  const { limit, cursor, skipped } = parsed.data;

  const conds: SQL[] = [eq(sequenceEnrollments.sequence_id, sequenceId)];
  if (skipped === "true") conds.push(isNotNull(sequenceEnrollments.last_skip_reason));
  if (cursor) {
    const cur = decodeCursor(cursor);
    if (!cur) return ApiErrors.validationError([{ path: "cursor", message: "invalid cursor" }]);
    conds.push(or(
      lt(sequenceEnrollments.enrolled_at, cur.at),
      and(eq(sequenceEnrollments.enrolled_at, cur.at), lt(sequenceEnrollments.id, cur.id)),
    )!);
  }

  const rows = await db
    .select({
      id: sequenceEnrollments.id,
      status: sequenceEnrollments.status,
      current_step: sequenceEnrollments.current_step_index,
      last_skip_reason: sequenceEnrollments.last_skip_reason,
      enrolled_at: sequenceEnrollments.enrolled_at,
      completed_at: sequenceEnrollments.completed_at,
      next_step_at: sequenceEnrollments.next_step_at,
      channel_id: sequenceEnrollments.channel_id,
      contactId: contacts.id,
      contactName: contacts.display_name,
    })
    .from(sequenceEnrollments)
    .innerJoin(contacts, and(eq(contacts.id, sequenceEnrollments.contact_id), eq(contacts.workspace_id, auth.workspaceId)))
    .where(and(...conds))
    .orderBy(desc(sequenceEnrollments.enrolled_at), desc(sequenceEnrollments.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const items = page.map(({ contactId, contactName, ...e }) => ({ ...e, contact: { id: contactId, display_name: contactName } }));
  return ok(items, { has_more: hasMore, next_cursor: hasMore && last ? encodeCursor(last.enrolled_at, last.id) : null });
}
