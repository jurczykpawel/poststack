import { describe, it, expect, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { DB_ERROR_TEXT } from "@/lib/redact";

const { stored, dispatchAlert, failure } = vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgres://unused@localhost:1/unused";
  return { stored: [] as Record<string, unknown>[], dispatchAlert: vi.fn(), failure: { current: undefined as unknown } };
});
vi.mock("@/lib/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db")>()),
  db: {
    query: {
      channels: { findFirst: async () => ({ id: "ch", workspace_id: "ws", platform: "facebook", status: "active", platform_id: "page" }) },
      webhookEvents: { findFirst: async () => undefined },
    },
    update: () => ({ set: (values: Record<string, unknown>) => { stored.push(values); return { where: async () => {} }; } }),
  },
}));
vi.mock("@/lib/notifications/alert", () => ({ dispatchAlert }));
vi.mock("./resolve-contact", () => ({ resolveContactConversation: async () => ({ contactId: "c", conversationId: "v" }) }));
vi.mock("@/lib/rules/executor", () => ({ evaluateRules: async () => { throw failure.current; } }));

const { processIncomingReaction } = await import("./incoming-reaction-worker");

async function finalAttempt(error: unknown) {
  failure.current = error;
  stored.length = 0;
  dispatchAlert.mockClear();
  const job = { platform: "facebook", pageId: "page", senderId: "s", eventKey: "k" };
  const helpers = { job: { attempts: 3, max_attempts: 3 }, logger: { info: () => {} } };
  await expect(processIncomingReaction(job as never, helpers as never)).rejects.toBe(error);
  return { alert: dispatchAlert.mock.calls[0]![0].detail, column: stored[0]!.error_detail };
}

describe("event failure texts", () => {
  it("alerts and stores a general sentence for a database error", async () => {
    const error = new DrizzleQueryError("insert $1", ["marker-value-123"], new Error("boom"));
    expect(await finalAttempt(error)).toEqual({ alert: DB_ERROR_TEXT, column: DB_ERROR_TEXT });
  });

  it("keeps the text of other errors", async () => {
    expect(await finalAttempt(new Error("Provider refused"))).toEqual({ alert: "Provider refused", column: "Provider refused" });
  });
});
