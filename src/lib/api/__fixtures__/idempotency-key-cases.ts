import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";

interface Kind {
  /** Collection path under /api/v1. */
  path: string;
  table: "posts" | "content" | "auto_reply_rules";
  workspaces: [string, string];
  keys: [string, string];
  /** Status of a repeated request (a create answers 201). */
  repeatStatus: number;
  body: Record<string, unknown>;
  other: Record<string, unknown>;
  patch: Record<string, unknown>;
  /** The field `patch` changes, as the response spells it. */
  field: string;
  /** Creates a row the way an earlier version did: with the key and no fingerprint. */
  insertWithoutHash: (workspaceId: string, key: string) => Promise<unknown>;
  request: (method: string, path: string, body: unknown, apiKey: string, headers: Record<string, string>) => Response | Promise<Response>;
}

export function describeIdempotencyKeyReuse(kind: () => Kind) {
  describe.skipIf(!process.env.TEST_DATABASE_URL)("Idempotency-Key reused", () => {
    const KEY = "order-42";
    const send = async (body: unknown, apiKey = kind().keys[0], key = KEY) => {
      const res = await kind().request("POST", kind().path, body, apiKey, { "idempotency-key": key });
      const text = await res.text();
      expect(text).not.toMatch(/idempotency_?hash/i);
      return { status: res.status, ...JSON.parse(text) };
    };
    const read = async (method: string, path: string, body?: unknown) => {
      const res = await kind().request(method, path, body, kind().keys[0], {});
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).not.toMatch(/idempotency_?hash/i);
      return JSON.parse(text).data;
    };
    const rows = async () => {
      const { db } = await import("@/lib/db");
      const { rows } = await db.execute(sql`select id from ${sql.identifier(kind().table)} where ${eq(sql`workspace_id`, kind().workspaces[0])}`);
      return rows.length;
    };
    const reversed = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(reversed)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversed(v)]))
      : value;

    it("refuses other content and creates nothing", async () => {
      expect((await send(kind().body)).status).toBe(201);
      const res = await send(kind().other);
      expect([res.status, res.error?.code]).toEqual([422, "idempotency_key_reused"]);
      expect(await rows()).toBe(1);
    });

    it("accepts exactly one of two parallel requests with different content", async () => {
      const results = await Promise.all([send(kind().body), send(kind().other)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
      expect(await rows()).toBe(1);
    });

    it("returns the first object for the same request, in any key order", async () => {
      const first = await send(kind().body);
      for (const body of [kind().body, reversed(kind().body)]) {
        const again = await send(body);
        expect([again.status, again.data.id]).toEqual([kind().repeatStatus, first.data.id]);
      }
      expect(await rows()).toBe(1);
    });

    it("returns the edited object for the original request", async () => {
      const { data } = await send(kind().body);
      const { path, field } = kind();
      const patched = await read("PATCH", `${path}/${data.id}`, kind().patch);
      await read("GET", path);
      await read("GET", `${path}/${data.id}`);
      const again = await send(kind().body);
      expect([again.status, again.data.id, again.data[field]]).toEqual([kind().repeatStatus, data.id, patched[field]]);
    });

    it("keeps returning a row that has no fingerprint, whatever the content", async () => {
      await kind().insertWithoutHash(kind().workspaces[0], KEY);
      expect((await send(kind().other)).status).toBe(kind().repeatStatus);
      expect(await rows()).toBe(1);
    });

    it("keeps the key scoped to one workspace", async () => {
      const first = await send(kind().body);
      const elsewhere = await send(kind().other, kind().keys[1]);
      expect(elsewhere.status).toBe(201);
      expect(elsewhere.data.id).not.toBe(first.data.id);
    });
  });
}
