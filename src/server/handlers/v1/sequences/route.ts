import { eq, desc, inArray, count } from "drizzle-orm";
import { authenticateWithScope } from "@/lib/auth";
import { db } from "@/lib/db";
import { sequences, sequenceEnrollments } from "@/db/schema";
import { ok, created, ApiErrors, strictBodyDetails } from "@/lib/api/response";
import { proGate } from "@/lib/api/pro-gate";
import { sequenceCreateBody, sequenceFieldHints } from "@/lib/sequences/schema";
import { readJsonBody } from "@/lib/api/body-limit";

export const runtime = "nodejs";

// GET /api/v1/sequences
export async function GET(request: Request) {
  const auth = await authenticateWithScope(request, "sequences:read");
  if (!auth) return ApiErrors.unauthorized();

  const rows = await db.query.sequences.findMany({
    where: eq(sequences.workspace_id, auth.workspaceId),
    orderBy: desc(sequences.created_at),
    columns: { id: true, name: true, description: true, status: true, steps: true, created_at: true },
  });

  // One grouped enrollment count for all sequences instead of a $count per sequence (N+1) — mirrors
  // the dashboard's loadSequences.
  const ids = rows.map((r) => r.id);
  const counts = ids.length
    ? await db
        .select({ sequence_id: sequenceEnrollments.sequence_id, n: count() })
        .from(sequenceEnrollments)
        .where(inArray(sequenceEnrollments.sequence_id, ids))
        .groupBy(sequenceEnrollments.sequence_id)
    : [];
  const bySeq = new Map(counts.map((c) => [c.sequence_id, Number(c.n)]));
  const withCounts = rows.map((seq) => ({ ...seq, _count: { enrollments: bySeq.get(seq.id) ?? 0 } }));

  return ok(withCounts);
}

// POST /api/v1/sequences
export async function POST(request: Request) {
  const auth = await authenticateWithScope(request, "sequences:write");
  if (!auth) return ApiErrors.unauthorized();

  const body = await readJsonBody(request, {});
  const parsed = sequenceCreateBody.safeParse(body);
  if (!parsed.success) {
    return ApiErrors.validationError(strictBodyDetails(parsed.error, sequenceFieldHints));
  }

  // Drip sequences are a PRO feature.
  const gate = await proGate("sequences");
  if (gate) return gate;

  const [sequence] = await db
    .insert(sequences)
    .values({
      workspace_id: auth.workspaceId,
      name: parsed.data.name,
      description: parsed.data.description ?? null,
      steps: parsed.data.steps,
    })
    .returning();

  return created(sequence);
}
