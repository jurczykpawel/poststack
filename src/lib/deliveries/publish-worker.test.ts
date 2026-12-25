import { expect, it, vi } from "vitest";
import type { JobHelpers } from "graphile-worker";
import { processPublish } from "./publish-worker";
import { dispatchAlert } from "@/lib/notifications/alert";
import { emitPostEvent } from "./post-events";

vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/notifications/alert", () => ({ dispatchAlert: vi.fn(async () => {}) }));
vi.mock("./post-events", () => ({ emitPostEvent: vi.fn(async () => {}) }));
vi.mock("@/lib/db", () => ({
  db: {
    query: {
      deliveries: { findFirst: async () => ({ id: "p", workspace_id: "w", channel_id: "c", status: "scheduled", scheduled_at: new Date(0), payload: {} }) },
      channels: { findFirst: async () => ({ id: "c", platform: "tiktok", status: "disabled" }) },
      posts: { findFirst: async () => undefined },
    },
    update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
  },
}));

it("skips hold notifications when the delivery update affects no rows", async () => {
  await processPublish({ postId: "p" }, {} as JobHelpers);
  expect(dispatchAlert).not.toHaveBeenCalled();
  expect(emitPostEvent).not.toHaveBeenCalled();
});
