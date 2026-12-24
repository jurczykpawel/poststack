import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";

// Verify the Connect Gmail button and filter panel render correctly.

vi.mock("@/lib/queue/client", () => ({
  addJob: vi.fn(async () => {}),
  addJobTx: vi.fn(async () => {}),
  closeQueue: async () => {},
}));

import { vi } from "vitest";

const TEST_DB = process.env.TEST_DATABASE_URL;
const WS = "ff110000-0000-0000-0000-0000000000f1";
const USER = "ff110000-0000-0000-0000-0000000000f2";
const CH_GMAIL = "ff110000-0000-0000-0000-0000000000f3";
const CH_TWITTER = "ff110000-0000-0000-0000-0000000000f4";

let app: Hono;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let cookie: string;

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  const { buildApp } = await import("@/server/app");
  app = buildApp();
  const { signSession } = await import("@/lib/auth");
  cookie = `session=${await signSession(USER, WS)}`;
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(s.channels).where(eq(s.channels.workspace_id, WS));
  await db.delete(s.workspaceMembers).where(eq(s.workspaceMembers.workspace_id, WS));
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.users).where(eq(s.users.id, USER));
  await db.insert(s.users).values({ id: USER, email: `u-gmail-ui-${USER}@test.local` });
  await db.insert(s.workspaces).values({ id: WS, name: "Gmail UI WS", slug: `gmail-ui-${WS}` });
  await db.insert(s.workspaceMembers).values({ workspace_id: WS, user_id: USER, role: "owner" });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.channels).where(eq(s.channels.workspace_id, WS));
  await db.delete(s.workspaceMembers).where(eq(s.workspaceMembers.workspace_id, WS));
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.users).where(eq(s.users.id, USER));
  await db.$client.end?.();
});

describe("channels page — Gmail connect affordance", () => {
  it("shows Gmail in the connect section (PRO-locked on free tier)", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/channels", { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.text();
    // On a free instance Gmail is PRO-locked but still visible.
    expect(body).toContain("Gmail");
  });
});

describe("channels page — platform labels", () => {
  it("shows X in the counter and filter while preserving twitter as the filter value", async () => {
    if (!TEST_DB) return;
    await db.insert(s.channels).values({
      id: CH_TWITTER, workspace_id: WS, platform: "twitter", platform_id: "x-account",
      token_encrypted: "x", webhook_secret: "s", status: "active", connection_mode: "oauth",
    });
    const res = await app.request("/channels", { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('href="/channels?platform=twitter">X <b>1</b>');
    expect(body).toContain('<option value="twitter">X</option>');
    expect(body).not.toContain(">twitter <b>1</b>");
    expect(body).not.toContain('<option value="twitter">twitter</option>');
  });
});

describe("channel detail page — Gmail filter panel", () => {
  it("shows the ingest filter input for a Gmail channel", async () => {
    if (!TEST_DB) return;
    await db.insert(s.channels).values({
      id: CH_GMAIL, workspace_id: WS, platform: "gmail", platform_id: "user@gmail.com",
      token_encrypted: "x", webhook_secret: "s", status: "active", connection_mode: "oauth",
      gmail_query: "label:Support",
    });
    const res = await app.request(`/channels/${CH_GMAIL}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("gmail-filter-panel");
    expect(body).toContain('name="query"');
    expect(body).toContain("label:Support");
  });

  it("shows an empty filter input when gmail_query is null", async () => {
    if (!TEST_DB) return;
    await db.insert(s.channels).values({
      id: CH_GMAIL, workspace_id: WS, platform: "gmail", platform_id: "user@gmail.com",
      token_encrypted: "x", webhook_secret: "s", status: "active", connection_mode: "oauth",
    });
    const res = await app.request(`/channels/${CH_GMAIL}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("gmail-filter-panel");
    expect(body).toContain('name="query"');
  });
});

describe("channel detail page — Resume / Enable", () => {
  const OTHER_WS = "ff110000-0000-0000-0000-0000000000f5";
  const insert = (status: "active" | "paused" | "disabled", values: Partial<typeof s.channels.$inferInsert> = {}) =>
    db.insert(s.channels).values({
      id: CH_TWITTER, workspace_id: WS, platform: "twitter", platform_id: "x-account",
      token_encrypted: "x", webhook_secret: "s", status, connection_mode: "oauth", ...values,
    });
  const post = (action: "resume" | "enable") =>
    app.request(`/channels/${CH_TWITTER}/${action}`, { method: "POST", headers: { cookie, "HX-Request": "true" } });
  const status = async () => (await db.query.channels.findFirst({ where: eq(s.channels.id, CH_TWITTER) }))?.status;
  const queuedTasks = async () => vi.mocked((await import("@/lib/queue/client")).addJobTx).mock.calls.map((c) => c[1]);

  beforeEach(async () => {
    vi.mocked((await import("@/lib/queue/client")).addJobTx).mockClear();
  });
  afterAll(async () => {
    if (TEST_DB) await db.delete(s.workspaces).where(eq(s.workspaces.id, OTHER_WS));
  });

  it("Resume makes a paused channel active and queues both jobs", async () => {
    if (!TEST_DB) return;
    await insert("paused");
    const res = await post("resume");
    expect(res.status).toBe(200);
    expect(res.headers.get("HX-Trigger")).toContain("Channel resumed");
    expect(await status()).toBe("active");
    expect(await queuedTasks()).toEqual(["drain-channel", "resume-channel-enrollments"]);
  });

  it("Enable makes a disabled channel active and drains it", async () => {
    if (!TEST_DB) return;
    await insert("disabled");
    const res = await post("enable");
    expect(res.headers.get("HX-Trigger")).toContain("Channel enabled");
    expect(await status()).toBe("active");
    expect(await queuedTasks()).toEqual(["drain-channel"]);
  });

  it.each([
    ["paused", "Health check: the channel is paused. Resume it to publish."],
    // An undecryptable Meta token leaves the check inconclusive, so the channel stays disabled.
    ["disabled", "Health check: the channel is disabled. Enable it to publish."],
  ] as const)("Health-check of a %s channel says how to turn it back on", async (state, message) => {
    if (!TEST_DB) return;
    await insert(state, { platform: "facebook" });
    const res = await app.request(`/channels/${CH_TWITTER}/health-check`, { method: "POST", headers: { cookie, "HX-Request": "true" } });
    expect(res.headers.get("HX-Trigger")).toContain(message);
    expect(await status()).toBe(state);
  });

  it("the Disable confirmation says the channel stays off until enabled", async () => {
    if (!TEST_DB) return;
    await insert("active");
    const res = await app.request(`/channels/${CH_TWITTER}`, { headers: { cookie } });
    expect(await res.text()).toContain("It will stop publishing until you enable it.");
  });

  it("says why when the account is active in another workspace and changes nothing", async () => {
    if (!TEST_DB) return;
    await db.delete(s.workspaces).where(eq(s.workspaces.id, OTHER_WS));
    await db.insert(s.workspaces).values({ id: OTHER_WS, name: "Other", slug: `gmail-ui-${OTHER_WS}` });
    await insert("active", { id: CH_GMAIL, workspace_id: OTHER_WS });
    await insert("disabled");
    const res = await post("enable");
    expect(res.headers.get("HX-Trigger")).toContain("This account is already connected and active in another workspace");
    expect(res.headers.get("HX-Trigger")).not.toContain("Channel enabled");
    expect(await status()).toBe("disabled");
    expect(await queuedTasks()).toEqual([]);
  });
});
