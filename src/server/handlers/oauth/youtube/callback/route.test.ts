import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";

vi.mock("@/lib/env", () => ({ env: { APP_URL: "http://localhost:3000" } }));
vi.mock("@/lib/oauth/state", () => ({ OAUTH_FLOWS: { youtube: "youtube" }, clearOAuthStateCookie: () => "" }));
vi.mock("@/lib/oauth/callback", () => ({
  authenticateOAuthCallback: async () => ({ ok: true, auth: { workspaceId: "ws-1" } }),
  oauthCallbackFailurePath: () => "/channels?error=x",
}));
vi.mock("@/lib/settings/config", () => ({ getConfig: async () => "cfg" }));
vi.mock("@/lib/license/gate", () => ({ ProRequiredError: class extends Error {} }));
vi.mock("@/lib/oauth/connect", () => ({ softDeleteReauthOrphans: async () => undefined }));
vi.mock("@/lib/db", () => ({ db: { query: { channels: { findFirst: async () => ({ id: "ch-1" }) } } } }));
const mockUpsert = vi.fn().mockResolvedValue({ recoveredChannelIds: [] });
vi.mock("@/lib/channels/upsert", () => ({ upsertChannels: (...a: unknown[]) => mockUpsert(...a), assertChannelsAllowed: async () => undefined }));
const mockGetMyChannel = vi.fn();
vi.mock("@/lib/youtube/client", () => ({
  exchangeGoogleCode: async () => ({ accessToken: "at", refreshToken: "rt", expiresAt: 1 }),
  getMyChannel: (...a: unknown[]) => mockGetMyChannel(...a),
}));

let GET: typeof import("./route").GET;
beforeAll(async () => { ({ GET } = await import("./route")); });
beforeEach(() => vi.clearAllMocks());

const call = () => GET(new Request("http://localhost:3000/api/oauth/youtube/callback?code=c&state=s"));

describe("GET /api/oauth/youtube/callback", () => {
  it("stores the channel @handle as username so the card can show it", async () => {
    mockGetMyChannel.mockResolvedValue({ id: "UC8Sezv", title: "Flowgrammer", thumbnail: null, handle: "@flowgrammer-ai" });
    expect((await call()).headers.get("Location")).toContain("connected=youtube");
    expect(mockUpsert.mock.calls[0]![2][0]).toMatchObject({ platformId: "UC8Sezv", displayName: "Flowgrammer", username: "@flowgrammer-ai" });
  });

  it("leaves username empty when YouTube returns no handle", async () => {
    mockGetMyChannel.mockResolvedValue({ id: "UC8Sezv", title: "Flowgrammer", thumbnail: null, handle: null });
    await call();
    expect(mockUpsert.mock.calls[0]![2][0].username).toBeUndefined();
  });
});
