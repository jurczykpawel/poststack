import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHash } from "crypto";
import recorded from "../../../../../tests/fixtures/mqa-delivery-approval.json";
import { eq, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
const KEY = "sk_live_webhooks_full_key_abcd000001";
const READONLY_KEY = "sk_live_webhooks_ro_key_abcd000002";
const OTHER_KEY = "sk_live_webhooks_other_key_abcd0003";

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let gate: typeof import("@/lib/license/gate");
let app: Hono;

const WS = "c0ffee04-0000-4000-8000-000000000a01";
const OTHER_WS = "c0ffee04-0000-4000-8000-000000000a02";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  gate = await import("@/lib/license/gate");
  const { buildApp } = await import("@/server/app");
  app = buildApp();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await licenseInstance("pro"); // outbound_webhooks is core/pro; warm + persist a Pro token (no network)
  for (const ws of [WS, OTHER_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, ws));
  await db.insert(s.workspaces).values([
    { id: WS, name: "W", slug: `w-${WS}` },
    { id: OTHER_WS, name: "O", slug: `o-${OTHER_WS}` },
  ]);
  const hash = (k: string) => createHash("sha256").update(k).digest("hex");
  await db.insert(s.apiKeys).values([
    { workspace_id: WS, name: "full", key_hash: hash(KEY), key_prefix: "sk_live_wh" },
    { workspace_id: WS, name: "ro", key_hash: hash(READONLY_KEY), key_prefix: "sk_live_wr", scopes: ["webhooks:read"] },
    { workspace_id: OTHER_WS, name: "other", key_hash: hash(OTHER_KEY), key_prefix: "sk_live_wo" },
  ]);
});

afterAll(async () => {
  if (!TEST_DB) return;
  for (const ws of [WS, OTHER_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, ws));
  await db.delete(s.users).where(eq(s.users.email, "webhook-deliveries@example.test"));
  await db.delete(s.instanceLicense);
  await db.$client.end();
});

function call(method: string, path: string, body?: unknown, key: string | null = KEY) {
  return app.request(`/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createOne(body: Record<string, unknown> = { url: "https://hook.example.com/a" }, key = KEY) {
  const res = await call("POST", "/webhooks", body, key);
  return { res, json: await res.json() };
}

describe.skipIf(!TEST_DB)("/api/v1/webhooks", () => {
  it.each(["POST", "PATCH"])("rejects unknown fields without writing on %s", async (method) => {
    const post = method === "POST";
    const path = post ? "/webhooks" : `/webhooks/${(await createOne()).json.data.id}`;
    const list = async () => (await (await call("GET", "/webhooks")).json()).data;
    const before = await list();
    const field = post ? "events" : "eventTypes";
    const res = await call(method, path, { url: "https://hook.example.com/new", [field]: ["contact.created"] });
    expect(res.status).toBe(422);
    expect((await res.json()).error.details).toEqual([
      { path: field, message: expect.stringContaining(post ? "event_types" : field) },
    ]);
    expect(await list()).toEqual(before);
  });

  it.each([
    { "Host": "hooks.example.com" },
    { "Bad Name": "value" },
    { "Bad:Name": "value" },
    { "X-Test": "a\r\nb" },
    { "X-Test": "a\nb" },
    { "X-Test": "a\u0000b" },
    { "X-Test": "a\u007fb" },
    { "X-Test": "value\u0100" },
  ].flatMap((headers) => ["POST", "PATCH"].map((method) => ({ headers, method }))))("validates custom headers before $method ($headers)", async ({ headers, method }) => {
    const { json } = await createOne();
    const before = await db.query.webhookEndpoints.findMany({ where: eq(s.webhookEndpoints.workspace_id, WS) });
    const path = method === "POST" ? "/webhooks" : `/webhooks/${json.data.id}`;
    const res = await call(method, path, { url: "https://hook.example.com/changed", headers });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toMatch(/header/i);
    expect(await db.query.webhookEndpoints.findMany({ where: eq(s.webhookEndpoints.workspace_id, WS) })).toEqual(before);
  });

  it("stores each event type once in its first supplied position on create and edit", async () => {
    const eventTypes = ["contact.updated", "contact.created", "contact.updated"];
    const { res, json } = await createOne({ url: "https://hook.example.com/events", event_types: eventTypes });
    expect(res.status).toBe(201);
    expect.soft(json.data.event_types).toEqual(eventTypes.slice(0, 2));
    const path = `/webhooks/${json.data.id}`;
    const patch = await call("PATCH", path, { event_types: ["contact.created", "contact.updated", "contact.created"] });
    expect(patch.status).toBe(200);
    expect((await (await call("GET", path)).json()).data.event_types).toEqual(["contact.created", "contact.updated"]);
  });

  it("creates an endpoint, returns the secret once, and stores it encrypted", async () => {
    const { res, json } = await createOne({ url: "https://hook.example.com/a", event_types: ["post.published"] });
    expect(res.status).toBe(201);
    expect(json.data.url).toBe("https://hook.example.com/a");
    expect(json.data.event_types).toEqual(["post.published"]);
    expect(json.data.secret).toMatch(/^whsec_[0-9a-f]{48}$/);

    const row = await db.query.webhookEndpoints.findFirst({ where: eq(s.webhookEndpoints.id, json.data.id) });
    expect(row!.workspace_id).toBe(WS);
    expect(row!.secret).not.toContain("whsec_"); // ciphertext at rest
  });

  it("list omits the signing secret and is workspace-scoped", async () => {
    await createOne();
    await createOne({ url: "https://other.example.com/x" }, OTHER_KEY);
    const res = await call("GET", "/webhooks");
    const { data } = await res.json();
    expect(data).toHaveLength(1); // OTHER_WS endpoint excluded
    expect(data[0].secret).toBeUndefined();
  });

  it("GET item returns the endpoint (no secret) and 404 for an unknown id", async () => {
    const { json } = await createOne();
    const got = await call("GET", `/webhooks/${json.data.id}`);
    expect(got.status).toBe(200);
    expect((await got.json()).data.secret).toBeUndefined();
    const missing = await call("GET", "/webhooks/00000000-0000-4000-8000-000000000000");
    expect(missing.status).toBe(404);
  });

  it("PATCH updates active + event types", async () => {
    const { json } = await createOne();
    const res = await call("PATCH", `/webhooks/${json.data.id}`, { active: false, event_types: ["channel.needs_reauth"] });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.active).toBe(false);
    expect(data.event_types).toEqual(["channel.needs_reauth"]);
  });

  it("rotate-secret returns a new secret distinct from the original", async () => {
    const { json } = await createOne();
    const res = await call("POST", `/webhooks/${json.data.id}/rotate-secret`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(data.secret).not.toBe(json.data.secret);
    expect(json.data.previous_secret_expires_at).toBeNull();
    expect(Date.parse(data.previous_secret_expires_at)).toBeGreaterThan(Date.now());
    const current = await call("GET", `/webhooks/${json.data.id}`);
    expect((await current.json()).data.previous_secret_expires_at).toBe(data.previous_secret_expires_at);
  });

  it("DELETE removes the endpoint (then GET is 404)", async () => {
    const { json } = await createOne();
    const del = await call("DELETE", `/webhooks/${json.data.id}`);
    expect(del.status).toBe(204);
    const got = await call("GET", `/webhooks/${json.data.id}`);
    expect(got.status).toBe(404);
  });

  it("accepts custom headers + extra payload fields on create; GET/list echo header NAMES only, never values", async () => {
    const { json } = await createOne({
      url: "https://hook.example.com/hdr",
      headers: { Authorization: "Bearer secret123" },
      extra_payload_fields: { source: "poststack" },
    });
    expect(json.data.header_names).toEqual(["Authorization"]);
    expect(json.data.headers).toBeUndefined(); // values never serialized
    expect(json.data.extra_payload_fields).toEqual({ source: "poststack" }); // not secret, echoed in full

    const row = await db.query.webhookEndpoints.findFirst({ where: eq(s.webhookEndpoints.id, json.data.id) });
    expect(row!.custom_headers_encrypted).not.toContain("secret123");

    const got = await call("GET", `/webhooks/${json.data.id}`);
    expect((await got.json()).data.header_names).toEqual(["Authorization"]);
  });

  it("PATCH replaces custom headers and extra payload fields", async () => {
    const { json } = await createOne({ url: "https://hook.example.com/hp", headers: { "X-Old": "1" } });
    const res = await call("PATCH", `/webhooks/${json.data.id}`, {
      headers: { "X-New": "2" },
      extra_payload_fields: { note: "hi" },
    });
    const { data } = await res.json();
    expect(data.header_names).toEqual(["X-New"]);
    expect(data.extra_payload_fields).toEqual({ note: "hi" });
  });

  it("lets a read-only consumer page delivery outcomes and correlate the original event", async () => {
    const { json } = await createOne();
    const ep = json.data.id;
    const event = recorded.event;
    await db.insert(s.events).values({ id: event.id, workspace_id: WS, type: event.type,
      subject_type: event.data.type, subject_id: event.data.id, payload: event.data });
    await db.insert(s.webhookDeliveries).values([
      { workspace_id: WS, endpoint_id: ep, event_id: event.id, status: "delivering", attempts: 2, last_error: "HTTP 500" },
    ]);
    const response = await call("GET", `/webhooks/${ep}/deliveries?limit=1`, undefined, READONLY_KEY);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data[0]).toMatchObject({ event_id: event.id, event_type: "post.published", status: "delivering", attempts: 2, last_error: "HTTP 500", http_status: null, next_attempt_at: null });
    expect(body.data[0].created_at).toEqual(expect.any(String));
    expect(body.data[0].updated_at).toEqual(expect.any(String));
    expect(body.meta).toEqual({ has_more: false, next_cursor: null });
    expect(JSON.stringify(body)).not.toContain("whsec_");
    expect((await call("GET", `/webhooks/${ep}/deliveries`, undefined, OTHER_KEY)).status).toBe(404);
    expect((await call("GET", `/webhooks/${ep}/deliveries`, undefined, null)).status).toBe(401);
    expect((await call("GET", `/webhooks/${ep}/deliveries?cursor=bad`)).status).toBe(422);
    const writeKey = "sk_live_webhooks_write_only";
    await db.insert(s.apiKeys).values({ workspace_id: WS, name: "write only", key_hash: createHash("sha256").update(writeKey).digest("hex"), key_prefix: "sk_live_ww", scopes: ["webhooks:write"] });
    expect((await call("GET", `/webhooks/${ep}/deliveries`, undefined, writeKey)).status).toBe(403);
  });

  it("pages equal timestamps without omissions and reports the queue schedule", async () => {
    const { json } = await createOne();
    const ep = json.data.id;
    const at = new Date("2026-10-28T18:23:47.851Z");
    const deliveries: string[] = [];
    for (let n = 0; n < 3; n++) {
      const [event] = await db.insert(s.events).values({ workspace_id: WS, type: recorded.event.type, payload: recorded.event.data }).returning();
      const [delivery] = await db.insert(s.webhookDeliveries).values({ workspace_id: WS, endpoint_id: ep, event_id: event.id, created_at: at, status: "delivering", attempts: 1 }).returning();
      deliveries.push(delivery.id);
    }
    const next = "2026-10-29T12:00:00.000Z";
    await db.execute(sql`select graphile_worker.add_job('webhook-delivery', ${JSON.stringify({ deliveryId: deliveries[0] })}::json, run_at := ${next}::timestamptz)`);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const response = await call("GET", `/webhooks/${ep}/deliveries?limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      expect(response.status).toBe(200);
      const body = await response.json();
      seen.push(body.data[0].id);
      expect(body.data[0].next_attempt_at).toBe(body.data[0].id === deliveries[0] ? next : null);
      cursor = body.meta.next_cursor;
      expect(body.meta.has_more).toBe(cursor !== null);
    } while (cursor);
    expect(seen).toEqual([...deliveries].sort().reverse());
    await db.update(s.webhookDeliveries).set({ status: "failed" }).where(eq(s.webhookDeliveries.id, deliveries[0]));
    const terminal = await (await call("GET", `/webhooks/${ep}/deliveries`)).json();
    expect(terminal.data.find((d: { id: string }) => d.id === deliveries[0]).next_attempt_at).toBeNull();
    await gate.clearLicense();
    const user = "c0ffee04-0000-4000-8000-000000000a10";
    await db.insert(s.users).values({ id: user, email: "webhook-deliveries@example.test" }).onConflictDoNothing();
    await db.insert(s.workspaceMembers).values({ workspace_id: WS, user_id: user });
    const { signSession } = await import("@/lib/auth");
    const cookie = `session=${await signSession(user, WS)}`;
    const locked = await app.request(`/api/v1/webhooks/${ep}/deliveries`, { headers: { cookie } });
    expect(locked.status).toBe(402);
    expect((await locked.json()).error.details.feature).toBe("outbound_webhooks");
  });

  it("pauses an existing key with 402 while the plan has no API access", async () => {
    await gate.clearLicense();
    const res = await call("POST", "/webhooks", { url: "https://hook.example.com/nope" });
    expect(res.status).toBe(402);
    expect((await res.json()).error.details.feature).toBe("api_access");
  });

  it("rejects a write with a read-only key (scope) and a bad URL (422)", async () => {
    const ro = await call("POST", "/webhooks", { url: "https://hook.example.com/ro" }, READONLY_KEY);
    expect(ro.status).toBe(403); // webhooks:read key has no webhooks:write
    const bad = await call("POST", "/webhooks", { url: "ftp://evil.example.com" });
    expect(bad.status).toBe(422);
  });

  it("is tenant-isolated: another workspace's key cannot read or delete the endpoint (404)", async () => {
    const { json } = await createOne();
    const got = await call("GET", `/webhooks/${json.data.id}`, undefined, OTHER_KEY);
    expect(got.status).toBe(404);
    const del = await call("DELETE", `/webhooks/${json.data.id}`, undefined, OTHER_KEY);
    expect(del.status).toBe(404);
    expect(await db.query.webhookEndpoints.findFirst({ where: eq(s.webhookEndpoints.id, json.data.id) })).toBeTruthy();
  });
});
