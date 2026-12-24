import { describe, it, expect, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { buildApp } from "./app"; // loading the whole app stays outside the test's time limit

const MARK = "marker-value-123";
const SQL = `select "id" from "api_keys" where "key_hash" = $1`;

vi.hoisted(() => {
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.DATABASE_URL = "postgresql://test:test@localhost:5433/replystack_dev";
});

vi.mock("@/lib/auth", async (original) => ({
  ...(await original<object>()),
  authenticateWithScope: async () => {
    throw new DrizzleQueryError(SQL, [MARK], new Error("connection terminated"));
  },
}));

describe("API error log for a failed query", () => {
  it("names the query and the cause, not the values", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await buildApp().request("/api/v1/brands");

    expect(res.status).toBe(500);
    const line = log.mock.calls.flat().join(" ");
    expect(line).toContain("Unhandled API error on GET /api/v1/brands");
    expect(line).toContain(SQL);
    expect(line).toContain("connection terminated");
    expect(line).not.toContain(MARK);
    log.mockRestore();
  });
});
