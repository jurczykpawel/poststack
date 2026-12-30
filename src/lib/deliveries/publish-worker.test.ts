import { expect, it, vi } from "vitest";
import type { JobHelpers } from "graphile-worker";
import { processPublish } from "./publish-worker";
import { dispatchAlert } from "@/lib/notifications/alert";
import { emitPostEvent } from "./post-events";

vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/notifications/alert", () => ({ dispatchAlert: vi.fn(async () => {}) }));
vi.mock("./post-events", () => ({ emitPostEvent: vi.fn(async () => {}) }));
const delivery = vi.hoisted(() => ({ removed: false, status: "scheduled", set: vi.fn() }));
vi.mock("@/lib/db", () => {
  const db = {
    transaction: async (run: (tx: unknown) => unknown) => run(db),
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ for: async () => [] }) }) }) }),
    query: {
      deliveries: { findFirst: async () => ({ id: "p", workspace_id: "w", channel_id: "c", status: delivery.status, scheduled_at: new Date(0), payload: {} }) },
      channels: { findFirst: async () => delivery.removed ? undefined : ({ id: "c", platform: "tiktok", status: "disabled" }) },
      posts: { findFirst: async () => undefined },
    },
    update: () => ({ set: (values: unknown) => { delivery.set(values); return { where: () => ({ returning: async () => [] }) }; } }),
  };
  return { db };
});

it("skips hold notifications when the delivery update affects no rows", async () => {
  await processPublish({ postId: "p" }, {} as JobHelpers);
  expect(dispatchAlert).not.toHaveBeenCalled();
  expect(emitPostEvent).not.toHaveBeenCalled();
});

it("requests manual verification for an uncertain send and skips events if canceled concurrently", async () => {
  delivery.status = "sending";
  try {
    await processPublish({ postId: "p" }, {} as JobHelpers);
    expect(delivery.set).toHaveBeenLastCalledWith(expect.objectContaining({ status: "unknown" }));
    expect(emitPostEvent).not.toHaveBeenCalled();
  } finally {
    delivery.status = "scheduled";
  }
});

it("requests manual verification when the channel disappears during processing", async () => {
  delivery.status = "processing";
  delivery.removed = true;
  try {
    await processPublish({ postId: "p" }, {} as JobHelpers);
    expect(delivery.set).toHaveBeenLastCalledWith(expect.objectContaining({ status: "unknown" }));
  } finally {
    delivery.removed = false;
    delivery.status = "scheduled";
  }
});
