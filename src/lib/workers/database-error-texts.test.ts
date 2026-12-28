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
    insert: () => ({ values: (values: Record<string, unknown>) => ({
      onConflictDoUpdate: () => ({ returning: async () => { stored.push(values); return [{ id: "row" }]; } }),
    }) }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn((await import("@/lib/db")).db),
    query: {
      outboundDeliveries: { findFirst: async () => undefined },
      channels: { findFirst: async () => ({ id: "ch", workspace_id: "ws", platform: "facebook", status: "active", platform_id: "page", token_encrypted: "opaque" }) },
      webhookEvents: { findFirst: async () => undefined },
    },
    update: () => ({ set: (values: Record<string, unknown>) => { stored.push(values); return { where: () => ({ returning: async () => [{ id: "row" }] }) }; } }),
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

vi.mock("@/lib/channels/health", () => ({ markChannelNeedsReauth: vi.fn() }));
vi.mock("@/lib/channels/drain", () => ({ drainIfActive: async () => false }));

it("holds an automatic Story when the publishing provider rejects its token", async () => {
  const { runDelivery } = await import("./delivery");
  const { TokenInvalidError } = await import("@/lib/providers/errors");
  const { markChannelNeedsReauth } = await import("@/lib/channels/health");
  stored.length = 0;
  await expect(runDelivery({
    channelId: "ch", deliveryKey: "auto-story:post", taskName: "publish-story", payload: {},
    helpers: { job: { id: "job" }, logger: { info() {} } } as never,
    send: async () => { throw new TokenInvalidError("reconnect"); },
    onSent: async () => {},
  })).resolves.toBe("held");
  expect(stored.at(-1)?.status).toBe("held");
  expect(markChannelNeedsReauth).toHaveBeenCalledOnce();
});
