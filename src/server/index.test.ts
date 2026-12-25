import type { Server } from "node:http";
import { afterAll, describe, expect, it, vi } from "vitest";

const started = vi.hoisted(() => ({ server: undefined as unknown }));

vi.mock("@hono/node-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hono/node-server")>();
  return {
    ...actual,
    serve: (options: Parameters<typeof actual.serve>[0]) => (started.server = actual.serve({ ...options, port: 0 })),
  };
});

describe("web server", () => {
  afterAll(() => void (started.server as Server | undefined)?.close());

  it("gives an upload an hour to arrive and keeps one minute for the headers", async () => {
    process.env.APP_URL = "http://localhost:3000";
    process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
    process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
    process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
    process.env.DATABASE_URL = "postgresql://test:test@localhost:5433/replystack_dev";
    await import("./index");
    const server = started.server as Server;
    expect(server.requestTimeout).toBe(3_600_000);
    expect(server.headersTimeout).toBe(60_000);
  });
});
