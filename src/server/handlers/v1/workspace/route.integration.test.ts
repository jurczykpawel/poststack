import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHash } from "crypto";
import { eq } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
const KEY = "sk_live_workspace_settings_key_0123456789";
const WS = "c0ffee05-0000-4000-8000-000000000b01";

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let route: typeof import("./route");

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  route = await import("./route");
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await licenseInstance("pro");
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "Anna's workspace", slug: `ws-${WS}`, message_retention_days: 90 });
  await db.insert(s.apiKeys).values({ workspace_id: WS, name: "k", key_hash: createHash("sha256").update(KEY).digest("hex"), key_prefix: "sk_live_wsset" });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
});

const patch = (body: unknown) => route.PATCH(new Request("http://x/api/v1/workspace", {
  method: "PATCH", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body),
}));
const stored = async () => db.query.workspaces.findFirst({ where: eq(s.workspaces.id, WS), columns: { name: true, message_retention_days: true } });

describe.skipIf(!TEST_DB)("PATCH /api/v1/workspace", () => {
  it("renames the workspace without touching retention", async () => {
    const res = await patch({ name: "  Acme Agency  " });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ name: "Acme Agency", message_retention_days: 90 });
    expect(await stored()).toEqual({ name: "Acme Agency", message_retention_days: 90 });
  });

  it("changes retention without touching the name, and both together", async () => {
    expect((await patch({ message_retention_days: null })).status).toBe(200);
    expect(await stored()).toEqual({ name: "Anna's workspace", message_retention_days: null });
    expect((await patch({ name: "Client B", message_retention_days: 30 })).status).toBe(200);
    expect(await stored()).toEqual({ name: "Client B", message_retention_days: 30 });
  });

  it.each([[{}], [{ name: "   " }], [{ name: "x".repeat(101) }], [{ name: 5 }]])("rejects %j with 422 and changes nothing", async (body) => {
    const res = await patch(body);
    expect(res.status).toBe(422);
    expect(await stored()).toEqual({ name: "Anna's workspace", message_retention_days: 90 });
  });
});
