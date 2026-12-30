import { describe, it, expect, beforeEach, vi } from "vitest";

// The route imports MetaTokenError from meta-token, which loads + validates env at module top.
// This unit test mocks everything else, so stub env too (the error class doesn't read it).
vi.mock("@/lib/env", () => ({ env: { META_APP_ID: "test-app-id", META_APP_SECRET: "test-secret" } }));

const mockAuth = vi.fn();
vi.mock("@/lib/auth", () => ({ authenticateWithScope: (...a: unknown[]) => mockAuth(...a) }));

const mockConnectWithToken = vi.fn();
const mockGetProvider = vi.fn();
vi.mock("@/lib/platforms/registry", () => ({ getProvider: (...a: unknown[]) => mockGetProvider(...a) }));

const mockUpsert = vi.fn().mockResolvedValue(undefined);
const mockAssertChannels = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/channels/upsert", () => ({
  upsertChannels: (...a: unknown[]) => mockUpsert(...a),
  assertChannelsAllowed: (...a: unknown[]) => mockAssertChannels(...a),
}));

const mockSubscribe = vi.fn().mockResolvedValue({ failedPlatformIds: [] });
vi.mock("@/lib/channels/subscribe", () => ({
  subscribeChannelWebhooks: (...a: unknown[]) => mockSubscribe(...a),
}));

vi.mock("@/lib/channels/zernio-webhook", () => ({ subscribeZernio: vi.fn() }));

const mockAudit = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/audit", () => ({
  recordAudit: (...a: unknown[]) => mockAudit(...a),
  actorFromAuth: () => ({ type: "user", id: "u-1" }),
  AuditAction: { ChannelConnected: "channel.connected", ChannelDisconnected: "channel.disconnected", ChannelDrained: "channel.drained", ContactErased: "contact.erased", MessagesPruned: "messages.pruned" },
}));

import { POST } from "./route";

function post(body: unknown) {
  return new Request("http://x/api/v1/channels/connect-token", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

describe("POST /api/v1/channels/connect-token — manual token", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ workspaceId: "ws-1" });
    mockConnectWithToken.mockResolvedValue([{ platformId: "P1", displayName: "Page", tokens: { access_token: "t" } }]);
    mockGetProvider.mockReturnValue({ connectWithToken: mockConnectWithToken });
    mockSubscribe.mockResolvedValue({ failedPlatformIds: [] });
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValueOnce(null);
    const res = await POST(post({ platform: "facebook", token: "x".repeat(40) }));
    expect(res.status).toBe(401);
  });

  it("returns 422 on an invalid body", async () => {
    const res = await POST(post({ platform: "facebook" }));
    expect(res.status).toBe(422);
    expect(mockConnectWithToken).not.toHaveBeenCalled();
  });

  it("connects the resolved accounts in manual_token mode", async () => {
    const res = await POST(post({ platform: "facebook", token: "SYSUSER_".padEnd(40, "x") }));
    expect(mockConnectWithToken).toHaveBeenCalled();
    expect(mockUpsert).toHaveBeenCalledWith("ws-1", "facebook", expect.any(Array), {
      connectionMode: "manual_token",
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data).toEqual({ connected: 1 });
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-1", action: "channel.connected" }),
    );
  });

  it("subscribes webhooks for the connected accounts, same as the OAuth callbacks", async () => {
    const accounts = [{ platformId: "P1", displayName: "Page", tokens: { access_token: "t" } }];
    mockConnectWithToken.mockResolvedValueOnce(accounts);
    const res = await POST(post({ platform: "facebook", token: "SYSUSER_".padEnd(40, "x") }));
    expect(res.status).toBe(201);
    expect(mockSubscribe).toHaveBeenCalledWith("ws-1", "facebook", accounts);
  });

  it("still connects successfully when the webhook subscribe reports failures (best-effort)", async () => {
    mockSubscribe.mockResolvedValueOnce({ failedPlatformIds: ["P1"] });
    const res = await POST(post({ platform: "facebook", token: "SYSUSER_".padEnd(40, "x") }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data).toEqual({ connected: 1 });
  });

  it("returns 400 when the token resolves no accounts", async () => {
    mockConnectWithToken.mockResolvedValueOnce([]);
    const res = await POST(post({ platform: "facebook", token: "x".repeat(40) }));
    expect(res.status).toBe(400);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("returns 400 when the token is rejected by the platform", async () => {
    mockConnectWithToken.mockRejectedValueOnce(new Error("invalid token"));
    const res = await POST(post({ platform: "facebook", token: "x".repeat(40) }));
    expect(res.status).toBe(400);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("surfaces a MetaTokenError's specific reason to the client", async () => {
    const { MetaTokenError } = await import("@/lib/platforms/meta-token");
    mockConnectWithToken.mockRejectedValueOnce(
      new MetaTokenError("This access token belongs to a different Facebook app. Generate a token for THIS app."),
    );
    const res = await POST(post({ platform: "facebook", token: "x".repeat(40) }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toMatch(/different Facebook app/);
  });
});

it("passes each resolved Page token to the shared connect path for scope inspection", async () => {
  mockAuth.mockResolvedValue({ workspaceId: "ws-1" });
  mockGetProvider.mockReturnValue({ connectWithToken: mockConnectWithToken });
  const accounts = [
    { platformId: "P1", displayName: "Page One", tokens: { access_token: "page-one" } },
    { platformId: "P2", displayName: "Page Two", tokens: { access_token: "page-two" } },
  ];
  mockConnectWithToken.mockResolvedValueOnce(accounts);
  expect((await POST(post({ platform: "facebook", token: "master-token".padEnd(40, "x") }))).status).toBe(201);
  expect(mockUpsert).toHaveBeenLastCalledWith("ws-1", "facebook", accounts, { connectionMode: "manual_token" });
});

describe("POST /api/v1/channels/connect-token — gmail", () => {
  it("400 naming the dashboard connect flow; nothing is connected", async () => {
    mockAuth.mockResolvedValue({ workspaceId: "ws-1" });
    const res = await POST(post({ platform: "gmail", access_token: "a", refresh_token: "r" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toMatch(/dashboard/i);
    expect(mockUpsert).not.toHaveBeenCalled();
  });
});
