import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

const { licensed, findFirst } = vi.hoisted(() => ({ licensed: { value: false }, findFirst: vi.fn() }));
vi.mock("@/lib/license/gate", async (original) => ({
  ...await original<typeof import("@/lib/license/gate")>(),
  hasFeature: vi.fn(async () => licensed.value),
}));
vi.mock("@/lib/db", () => ({
  isNulInputError: () => false,
  db: {
    query: { apiKeys: { findFirst: (...a: unknown[]) => findFirst(...a) } },
    update: () => ({ set: () => ({ where: () => ({ catch: () => {} }) }) }),
  },
}));

beforeAll(() => {
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.DATABASE_URL = "postgresql://test:test@localhost:5433/unused";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
});

const keyReq = () => new Request("http://x/api/v1/brands", { headers: { authorization: "Bearer sk_live_plan_test_key_0123456789" } });

beforeEach(() => {
  findFirst.mockReset();
  findFirst.mockResolvedValue({ id: "k1", workspace_id: "ws-1", scopes: [], expires_at: null, oauth_grant_id: null });
});

describe("API keys on a plan without API access", () => {
  it("reports the key as paused until PRO is active", async () => {
    licensed.value = false;
    const { authenticate, authenticateWithScope } = await import("./index");
    const { ProRequiredError } = await import("@/lib/license/gate");
    await expect(authenticate(keyReq())).rejects.toBeInstanceOf(ProRequiredError);
    await expect(authenticateWithScope(keyReq(), "brands:read")).rejects.toMatchObject({ feature: "api_access", message: expect.stringMatching(/paused/i) });
  });

  it("authenticates the same key again once PRO is active", async () => {
    licensed.value = true;
    const { authenticateWithScope } = await import("./index");
    expect(await authenticateWithScope(keyReq(), "brands:read")).toMatchObject({ workspaceId: "ws-1", authMethod: "api_key" });
  });

  it("keeps an unknown key unauthenticated without naming the plan", async () => {
    licensed.value = false;
    findFirst.mockResolvedValue(undefined);
    const { authenticateWithScope } = await import("./index");
    expect(await authenticateWithScope(keyReq(), "brands:read")).toBeNull();
  });

  it("treats a failed key lookup as unauthenticated", async () => {
    licensed.value = true;
    findFirst.mockRejectedValue(new Error("db down"));
    const { authenticate } = await import("./index");
    expect(await authenticate(keyReq())).toBeNull();
  });

  it("answers 402 with the plan link on the REST API", { timeout: 30_000 }, async () => {
    licensed.value = false;
    const { buildApp } = await import("@/server/app");
    const response = await buildApp().request("/api/v1/brands", { headers: { authorization: "Bearer sk_live_plan_test_key_0123456789" } });
    expect(response.status).toBe(402);
    const body = await response.json();
    expect(body.error).toMatchObject({ code: "pro_required", details: { feature: "api_access", upgrade_url: expect.stringMatching(/^https?:/) } });
  });
});
