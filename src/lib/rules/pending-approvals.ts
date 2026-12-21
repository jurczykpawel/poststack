import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { pendingApprovals } from "@/db/schema";

/**
 * True when a rule still has un-actioned approvals. `pending_approvals.rule_id` is ON DELETE CASCADE, so
 * deleting such a rule would silently destroy the human-review queue entries waiting on a decision.
 * Shared by every path that deletes a rule (DELETE /api/v1/rules/:id, deleting the post that owns one).
 */
export async function ruleHasPendingApprovals(
  ruleId: string,
  workspaceId: string,
  executor: Pick<typeof db, "query"> = db,
): Promise<boolean> {
  const pending = await executor.query.pendingApprovals.findFirst({
    where: and(
      eq(pendingApprovals.rule_id, ruleId),
      eq(pendingApprovals.workspace_id, workspaceId),
      eq(pendingApprovals.status, "pending"),
    ),
    columns: { id: true },
  });
  return !!pending;
}

export const RULE_PENDING_APPROVALS_MESSAGE = "Rule has pending approvals — resolve (approve or reject) them first";
