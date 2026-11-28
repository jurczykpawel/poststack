import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

const { config } = vi.hoisted(() => ({ config: new Map<string, string>() }));
vi.mock("@/lib/settings/config", async (original) => ({
  ...await original<typeof import("@/lib/settings/config")>(),
  getConfig: vi.fn(async (key: string) => config.get(key) ?? ""),
}));
vi.mock("@/lib/auth", async (original) => ({
  ...await original<typeof import("@/lib/auth")>(),
  authenticateSession: vi.fn(async () => ({ userId: "u1", workspaceId: "ws1", sessionId: "s1", authMethod: "session", scopes: [] })),
}));

beforeAll(() => {
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.DATABASE_URL = "postgresql://test:test@localhost:5433/unused";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
});
beforeEach(() => config.clear());

const start = async () => (await import("./route")).GET(new Request("http://localhost/api/oauth/gmail"));

describe("Gmail connect start", () => {
  it("returns to Channels with a message when the Google client is not configured", async () => {
    const res = await start();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/channels?error=gmail_not_configured");
  });

  it("uses the Google client saved in instance settings", async () => {
    config.set("GOOGLE_CLIENT_ID", "settings-client-id");
    config.set("GOOGLE_CLIENT_SECRET", "settings-secret");
    const res = await start();
    const location = new URL(res.headers.get("location")!);
    expect(location.origin).toBe("https://accounts.google.com");
    expect(location.searchParams.get("client_id")).toBe("settings-client-id");
  });
});
