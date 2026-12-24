import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { and, eq } from "drizzle-orm";
import { reference } from "../../../tests/helpers/versioned-values";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let seedWorkspace: typeof import("../../../tests/helpers/workspace").seedWorkspace;
let svc: typeof import("./endpoints");
let EVENT_TYPES: typeof import("@/lib/events").EVENT_TYPES;
let ApiError: typeof import("@/lib/api/response").ApiError;

const WS = "c0ffee02-0000-4000-8000-000000000e01";
const OTHER_WS = "c0ffee02-0000-4000-8000-000000000e02";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "test-encryption-key-at-least-32-characters-long"; // secrets encrypted at rest
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  ({ seedWorkspace } = await import("../../../tests/helpers/workspace"));
  svc = await import("./endpoints");
  ({ EVENT_TYPES } = await import("@/lib/events"));
  ({ ApiError } = await import("@/lib/api/response"));
});

beforeEach(async () => {
  if (!TEST_DB) return;
  for (const ws of [WS, OTHER_WS]) {
    await db.delete(s.workspaces).where(eq(s.workspaces.id, ws));
    await seedWorkspace(db, s, { id: ws, slug: `wh-${ws}` });
  }
});

afterAll(async () => {
  if (!TEST_DB) return;
  for (const ws of [WS, OTHER_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, ws));
  await db.$client.end();
});

describe.skipIf(!TEST_DB)("webhook endpoint service", () => {
  it("refuses credentials in a new or changed address, keeps a stored one through other edits", async () => {
    const withPw = Object.assign(new URL("https://hook.example.com/ps"), { username: "user", password: "pw-secret" }).href;
    const refusal = { status: 422, message: expect.stringContaining("Authorization header") };
    await expect(svc.createEndpoint(WS, { url: withPw })).rejects.toMatchObject(refusal);
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/ps" });
    await expect(svc.updateEndpoint(WS, ep.id, { url: withPw })).rejects.toMatchObject(refusal);
    // Saved before the rule: written straight to the row (legacy plaintext is still readable).
    await db.update(s.webhookEndpoints).set({ url: withPw }).where(eq(s.webhookEndpoints.id, ep.id));
    for (const url of ["https://***:***@hook.example.com/ps", withPw]) {
      const updated = await svc.updateEndpoint(WS, ep.id, { url, active: false });
      expect(updated).toMatchObject({ url: withPw, active: false });
    }
    await expect(svc.updateEndpoint(WS, ep.id, { url: "https://***:***@other.example.com/ps" })).rejects.toMatchObject(refusal);
    const { serializeEndpoint } = await import("@/server/handlers/v1/webhooks/serialize");
    expect(serializeEndpoint((await svc.getEndpoint(WS, ep.id))!).url).toBe("https://***:***@hook.example.com/ps");
  });

  it("createEndpoint mints a signing secret, is active, persists url + event types, scoped to the workspace", async () => {
    const ep = await svc.createEndpoint(WS, {
      url: "https://hook.example.com/ps",
      eventTypes: ["post.published", "post.failed"],
    });
    expect(ep.workspace_id).toBe(WS);
    expect(ep.url).toBe("https://hook.example.com/ps");
    expect(ep.active).toBe(true);
    expect(ep.event_types).toEqual(["post.published", "post.failed"]);
    expect(ep.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(ep.secret_secondary).toBeNull();

    // Stored encrypted at rest (not plaintext), but decrypts back to the returned secret.
    const fromDb = await db.query.webhookEndpoints.findFirst({ where: eq(s.webhookEndpoints.id, ep.id) });
    expect(fromDb!.secret).not.toBe(ep.secret);
    expect(fromDb!.secret).not.toMatch(/^whsec_/);
  });

  it("createEndpoint rejects a malformed host name instead of failing every delivery later", async () => {
    for (const url of ["https://q4r2do..example.com/x", `https://${"a".repeat(64)}.example.com/x`, "https://-lead.example.com/x"]) {
      await expect(svc.createEndpoint(WS, { url })).rejects.toMatchObject({ status: 422, message: "Endpoint URL is not a valid host name" });
    }
  });

  it("createEndpoint defaults to all events when eventTypes is empty", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/all" });
    expect(ep.event_types).toEqual([]);
  });

  it("listEndpoints returns only this workspace's endpoints, with secrets viewable", async () => {
    const a = await svc.createEndpoint(WS, { url: "https://a.example.com/h" });
    const b = await svc.createEndpoint(WS, { url: "https://b.example.com/h" });
    const other = await svc.createEndpoint(OTHER_WS, { url: "https://other.example.com/h" });
    const list = await svc.listEndpoints(WS);
    expect(list.map((e) => e.id).sort()).toEqual([a.id, b.id].sort()); // exactly this WS, OTHER_WS excluded
    expect(list.map((e) => e.id)).not.toContain(other.id);
    expect(list[0]!.secret).toBeTruthy();
  });

  it("updateEndpoint toggles active and replaces event types; the secret is untouched", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/u", eventTypes: ["post.published"] });
    const updated = await svc.updateEndpoint(WS, ep.id, {
      active: false,
      eventTypes: ["channel.needs_reauth"],
      url: "https://hook.example.com/u2",
    });
    expect(updated.active).toBe(false);
    expect(updated.event_types).toEqual(["channel.needs_reauth"]);
    expect(updated.url).toBe("https://hook.example.com/u2");
    expect(updated.secret).toBe(ep.secret);
  });

  it("updateEndpoint with no fields is a no-op that returns the current row", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/noop" });
    const updated = await svc.updateEndpoint(WS, ep.id, {});
    expect(updated.url).toBe(ep.url);
    expect(updated.active).toBe(ep.active);
  });

  it("rotateSecret moves the current secret to secondary and mints a new primary", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/r" });
    const rotated = await svc.rotateSecret(WS, ep.id);
    expect(rotated.secret).not.toBe(ep.secret);
    expect(rotated.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(rotated.secret_secondary).toBe(ep.secret); // grace window for in-flight verification
  });

  it("rotateSecret a second time drops the oldest secondary (keeps only the previous primary)", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/r2" });
    const first = await svc.rotateSecret(WS, ep.id);
    const second = await svc.rotateSecret(WS, ep.id);
    expect(second.secret).not.toBe(first.secret);
    expect(second.secret_secondary).toBe(first.secret);
  });

  it.each([null, new Date(0)])("omits the previous secret when expiry is %s", async (expiry) => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/grace" });
    await svc.rotateSecret(WS, ep.id);
    await db.update(s.webhookEndpoints).set({ secret_secondary_expires_at: expiry })
      .where(and(eq(s.webhookEndpoints.workspace_id, WS), eq(s.webhookEndpoints.id, ep.id)));
    expect((await svc.getEndpoint(WS, ep.id))?.secret_secondary).toBeNull();
  });

  it("keeps the immediately preceding primary when two rotations overlap", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/concurrent" });
    const rotations = await Promise.all([svc.rotateSecret(WS, ep.id), svc.rotateSecret(WS, ep.id)]);
    const latest = (await svc.getEndpoint(WS, ep.id))!;
    const preceding = rotations.find(({ secret }) => secret !== latest.secret)!;
    expect(preceding.secret_secondary).toBe(ep.secret);
    expect(latest.secret_secondary).toBe(preceding.secret);
  });

  const oldHeaders = { Authorization: "old" };
  const seeded = () => svc.createEndpoint(WS, { url: "https://a.example.com/x", headers: oldHeaders });
  const stored = async (id: string) => {
    const { url, headers } = (await svc.getEndpoint(WS, id))!;
    return { url, headers };
  };

  it.each([
    "https://a.example.com/y?q=1",
    "https://a.example.com:443/x",
    "https://A.example.com/x",
  ])("headers belong to one server: %s keeps them", async (url) => {
    const ep = await seeded();
    await svc.updateEndpoint(WS, ep.id, { url });
    expect(await stored(ep.id)).toEqual({ url, headers: oldHeaders });
  });

  it.each(["https://b.example.com/x", "http://a.example.com/x", "https://a.example.com:8443/x"])(
    "headers belong to one server: %s asks for them again",
    async (url) => {
      const ep = await seeded();
      await expect(svc.updateEndpoint(WS, ep.id, { url, active: false })).rejects.toMatchObject({
        status: 422,
        details: [{ path: "headers", message: expect.stringContaining("belong to one server") }],
      });
      expect(await svc.getEndpoint(WS, ep.id)).toMatchObject({ url: ep.url, headers: oldHeaders, active: true });
    },
  );

  it.each([{ Authorization: "new" }, {}] as Record<string, string>[])("headers belong to one server: a move with %o stores exactly those", async (headers) => {
    const ep = await seeded();
    await svc.updateEndpoint(WS, ep.id, { url: "https://b.example.com/x", headers });
    expect(await stored(ep.id)).toEqual({ url: "https://b.example.com/x", headers });
  });

  it("headers belong to one server: a move without saved headers needs none", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://a.example.com/x" });
    await svc.updateEndpoint(WS, ep.id, { url: "https://b.example.com/x" });
    expect(await stored(ep.id)).toEqual({ url: "https://b.example.com/x", headers: {} });
  });

  it("headers belong to one server: an edit waiting on a parallel move sees the moved row", async () => {
    const ep = await seeded();
    const moved = await svc.createEndpoint(WS, { url: "https://b.example.com/x", headers: { Authorization: "for-b" } });
    const source = (await db.query.webhookEndpoints.findFirst({ where: eq(s.webhookEndpoints.id, moved.id) }))!;
    const { encryptHeaderMap } = await import("./header-map");
    let edit!: Promise<unknown>;
    await db.transaction(async (tx) => {
      await tx.update(s.webhookEndpoints)
        .set({ url: source.url, custom_headers_encrypted: encryptHeaderMap({ Authorization: "for-b" }) })
        .where(eq(s.webhookEndpoints.id, ep.id));
      edit = svc.updateEndpoint(WS, ep.id, { url: "https://a.example.com/y" }).catch((err: unknown) => err);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await edit).toMatchObject({ status: 422 });
    expect(await stored(ep.id)).toEqual({ url: "https://b.example.com/x", headers: { Authorization: "for-b" } });
  });

  it("deleteEndpoint removes the endpoint and its deliveries", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/d" });
    const [e] = await db
      .insert(s.events)
      .values({ workspace_id: WS, type: "post.published", payload: {} })
      .returning();
    await db.insert(s.webhookDeliveries).values({ workspace_id: WS, event_id: e!.id, endpoint_id: ep.id });
    await svc.deleteEndpoint(WS, ep.id);
    expect(await db.query.webhookEndpoints.findFirst({ where: eq(s.webhookEndpoints.id, ep.id) })).toBeUndefined();
    expect(await db.query.webhookDeliveries.findFirst({ where: eq(s.webhookDeliveries.endpoint_id, ep.id) })).toBeUndefined();
  });

  it("rejects a non-http(s) url", async () => {
    await expect(svc.createEndpoint(WS, { url: "ftp://evil.example.com" })).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects a malformed url", async () => {
    await expect(svc.createEndpoint(WS, { url: "not a url" })).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects a literal cloud-metadata / link-local target (169.254.169.254)", async () => {
    await expect(svc.createEndpoint(WS, { url: "http://169.254.169.254/latest/meta-data" })).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects a literal IPv6 link-local target (fe80::1)", async () => {
    await expect(svc.createEndpoint(WS, { url: "http://[fe80::1]/x" })).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects a literal multicast target (224.0.0.1)", async () => {
    await expect(svc.createEndpoint(WS, { url: "http://224.0.0.1/x" })).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects a literal unspecified target (0.0.0.0)", async () => {
    await expect(svc.createEndpoint(WS, { url: "http://0.0.0.0/x" })).rejects.toBeInstanceOf(ApiError);
  });

  it("accepts a normal hostname (resolves at delivery, not create-time)", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/lit" });
    expect(ep.url).toBe("https://hook.example.com/lit");
  });

  it("accepts a public IP literal (full policy enforced at delivery)", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://1.2.3.4/lit" });
    expect(ep.url).toBe("https://1.2.3.4/lit");
  });

  it.each(["https://127.0.0.1/x", "https://localhost/x", "https://app.localhost/x", "https://10.1.2.3/h", "https://192.168.1.5/h", "https://100.64.0.1/h", "http://[::1]/x"])(
    "rejects %s while this instance does not deliver to private or local addresses",
    async (url) => {
      await expect(svc.createEndpoint(WS, { url })).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/private|local/i) });
      const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/ok" });
      await expect(svc.updateEndpoint(WS, ep.id, { url })).rejects.toMatchObject({ status: 422 });
    },
  );

  it("accepts a private address when the instance allows private webhook targets", async () => {
    const { env } = await import("@/lib/env");
    const previous = env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
    env.WEBHOOK_ALLOW_PRIVATE_TARGETS = true;
    try {
      expect((await svc.createEndpoint(WS, { url: "http://10.1.2.3:5678/n8n" })).url).toBe("http://10.1.2.3:5678/n8n");
      await expect(svc.createEndpoint(WS, { url: "http://169.254.169.254/x" })).rejects.toBeInstanceOf(ApiError);
    } finally {
      env.WEBHOOK_ALLOW_PRIVATE_TARGETS = previous;
    }
  });

  it("updateEndpoint rejects a literal link-local target", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/upd" });
    await expect(svc.updateEndpoint(WS, ep.id, { url: "http://169.254.169.254/x" })).rejects.toBeInstanceOf(ApiError);
  });

  it("rejects an unknown event type against the catalog", async () => {
    await expect(
      svc.createEndpoint(WS, { url: "https://hook.example.com/x", eventTypes: ["post.exploded"] }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it("accepts every event type in the published catalog", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/catalog", eventTypes: [...EVENT_TYPES] });
    expect(ep.event_types).toEqual([...EVENT_TYPES]);
  });

  it("updateEndpoint rejects an unknown event type", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/uv" });
    await expect(svc.updateEndpoint(WS, ep.id, { eventTypes: ["nope.nope"] })).rejects.toBeInstanceOf(ApiError);
  });

  it("updateEndpoint on a missing id throws not_found", async () => {
    await expect(
      svc.updateEndpoint(WS, "00000000-0000-4000-8000-000000000000", { active: false }),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it("rotateSecret on a missing id throws not_found", async () => {
    await expect(
      svc.rotateSecret(WS, "00000000-0000-4000-8000-000000000000"),
    ).rejects.toBeInstanceOf(ApiError);
  });

  it("createEndpoint encrypts custom headers at rest and decrypts them back on the returned/loaded row", async () => {
    const ep = await svc.createEndpoint(WS, {
      url: "https://hook.example.com/hdr",
      headers: { Authorization: "Bearer secret123" },
    });
    expect(ep.headers).toEqual({ Authorization: "Bearer secret123" });

    const fromDb = await db.query.webhookEndpoints.findFirst({ where: eq(s.webhookEndpoints.id, ep.id) });
    expect(fromDb!.custom_headers_encrypted).toBeTruthy();
    expect(fromDb!.custom_headers_encrypted).not.toContain("secret123"); // encrypted at rest

    const loaded = await svc.getEndpoint(WS, ep.id);
    expect(loaded!.headers).toEqual({ Authorization: "Bearer secret123" });
  });

  it("createEndpoint with no headers stores none (empty map, not an error)", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/nohdr" });
    expect(ep.headers).toEqual({});
  });

  it("createEndpoint persists extra payload fields", async () => {
    const ep = await svc.createEndpoint(WS, {
      url: "https://hook.example.com/extra",
      extraFields: { source: "poststack", note: "hi {{type}}" },
    });
    expect(ep.extra_payload_fields).toEqual({ source: "poststack", note: "hi {{type}}" });
  });

  it("updateEndpoint replaces custom headers", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/hu", headers: { "X-Old": "1" } });
    const updated = await svc.updateEndpoint(WS, ep.id, { headers: { "X-New": "2" } });
    expect(updated.headers).toEqual({ "X-New": "2" });
  });

  it("updateEndpoint with headers omitted leaves existing headers untouched", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/hp", headers: { "X-Keep": "1" } });
    const updated = await svc.updateEndpoint(WS, ep.id, { active: false });
    expect(updated.headers).toEqual({ "X-Keep": "1" });
  });

  it("updateEndpoint with an empty header map clears stored headers", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/hc", headers: { "X-Gone": "1" } });
    const updated = await svc.updateEndpoint(WS, ep.id, { headers: {} });
    expect(updated.headers).toEqual({});
  });

  it("updateEndpoint replaces extra payload fields", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/eu", extraFields: { a: 1 } });
    const updated = await svc.updateEndpoint(WS, ep.id, { extraFields: { b: 2 } });
    expect(updated.extra_payload_fields).toEqual({ b: 2 });
  });

  it("is tenant-isolated: another workspace can neither read, update, nor delete the endpoint", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/iso" });
    expect(await svc.getEndpoint(OTHER_WS, ep.id)).toBeUndefined();
    await expect(svc.updateEndpoint(OTHER_WS, ep.id, { active: false })).rejects.toBeInstanceOf(ApiError);
    await expect(svc.deleteEndpoint(OTHER_WS, ep.id)).rejects.toBeInstanceOf(ApiError);
    // The owning workspace's endpoint is untouched.
    expect(await svc.getEndpoint(WS, ep.id)).toBeTruthy();
    const still = await db.query.webhookEndpoints.findFirst({
      where: and(eq(s.webhookEndpoints.id, ep.id), eq(s.webhookEndpoints.workspace_id, WS)),
    });
    expect(still!.active).toBe(true);
  });

  it("reads an endpoint url stored in the versioned format", async () => {
    const ep = await svc.createEndpoint(WS, { url: "https://hook.example.com/plain" });
    const sealed = reference("https://hook.example.com/sealed", process.env.ENCRYPTION_KEY!, [`ws:${WS}`, "webhook_endpoints.url", ep.id]);
    await db.update(s.webhookEndpoints).set({ url: sealed }).where(eq(s.webhookEndpoints.id, ep.id));
    expect((await svc.getEndpoint(WS, ep.id))?.url).toBe("https://hook.example.com/sealed");
    expect((await svc.listEndpoints(WS)).find((e) => e.id === ep.id)?.url).toBe("https://hook.example.com/sealed");
    expect((await svc.updateEndpoint(WS, ep.id, { active: false })).url).toBe("https://hook.example.com/sealed");
  });
});
