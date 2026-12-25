import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ authenticateWithScope: vi.fn(async () => ({ workspaceId: "ws" })) }));
vi.mock("@/lib/content/publish", () => ({ publishPost: vi.fn(async () => ({})) }));
vi.mock("@/lib/audit", () => ({ actorFromAuth: vi.fn() }));

import { publishPost } from "@/lib/content/publish";
import { POST as publish } from "./route";

const req = (body: string) => new Request("http://x", { method: "POST", body });
const channelId = "00000000-0000-4000-8000-000000000001";
const publishReq = (body: string) => publish(req(body), { params: Promise.resolve({ postId: "p" }) });
const refused = async (res: Response) => {
  expect(res.status).toBe(422);
  return (await res.json()).error.details as { path: string; message: string }[];
};

beforeEach(() => vi.clearAllMocks());

describe("publish body", () => {
  it("refuses scheduledAt, names it and points to when", async () => {
    const details = await refused(await publishReq(JSON.stringify({ channelId, scheduledAt: "2030-01-01T08:00:00Z" })));
    expect(details).toEqual([{ path: "scheduledAt", message: expect.stringContaining('"when"') }]);
    expect(publishPost).not.toHaveBeenCalled();
  });

  it("names every unknown field, also one that shadows an object property", async () => {
    const details = await refused(await publishReq(JSON.stringify({ channelId, date: "x", constructor: "y" })));
    expect(details.map((d) => d.path)).toEqual(["date", "constructor"]);
    expect(details[1]!.message).toBe('Unknown field "constructor". Remove it; /api/docs lists the accepted fields.');
    expect(publishPost).not.toHaveBeenCalled();
  });

  it("accepts every documented field", async () => {
    const body = { channelId, when: "2030-01-01T08:00:00Z", format: "video", tiktokConsent: true };
    expect((await publishReq(JSON.stringify(body))).status).toBe(200);
    expect(publishPost).toHaveBeenCalledWith(expect.objectContaining(body), "ws");
  });

  it("still answers 422 to a body that is not JSON", async () => {
    await expect(publishReq("not json")).rejects.toMatchObject({ status: 422, message: "Request body is not valid JSON." });
    expect(publishPost).not.toHaveBeenCalled();
  });
});
