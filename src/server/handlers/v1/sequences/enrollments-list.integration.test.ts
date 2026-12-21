import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHash } from "crypto";
import { eq } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;
const KEY = "sk_live_enroll_list_key_abcdef0123";
const WS = "eeeeeeee-0000-4000-8000-0000000000f1";
const WS2 = "eeeeeeee-0000-4000-8000-0000000000f9";
const CH = "eeeeeeee-0000-4000-8000-0000000000f2";
const REASON = "Outside Meta's 24 h messaging window";

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let list: typeof import("./[sequenceId]/enrollments/route");
let seqId: string;

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  list = await import("./[sequenceId]/enrollments/route");
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await licenseInstance("pro");
  await db.delete(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.channel_id, CH)); // channel FK is RESTRICT
  for (const w of [WS, WS2]) await db.delete(s.workspaces).where(eq(s.workspaces.id, w));
  await db.insert(s.workspaces).values([{ id: WS, name: "EL", slug: `el-${WS}` }, { id: WS2, name: "EL2", slug: `el-${WS2}` }]);
  await db.insert(s.channels).values({ id: CH, workspace_id: WS, platform: "facebook", platform_id: "PG-EL", token_encrypted: "x", webhook_secret: "s" });
  await db.insert(s.apiKeys).values({ workspace_id: WS, name: "k", key_hash: createHash("sha256").update(KEY).digest("hex"), key_prefix: "sk_live_en" });
  const [seq] = await db.insert(s.sequences).values({ workspace_id: WS, name: "Seq", status: "active", steps: [{ type: "message", content: "hi" }] }).returning({ id: s.sequences.id });
  seqId = seq.id;
  for (let i = 0; i < 3; i++) {
    const [c] = await db.insert(s.contacts).values({ workspace_id: WS, display_name: `C${i}` }).returning({ id: s.contacts.id });
    await db.insert(s.sequenceEnrollments).values({
      sequence_id: seqId, contact_id: c.id, channel_id: CH, current_step_index: i, status: i === 0 ? "active" : "completed",
      enrolled_at: new Date(Date.UTC(2026, 11, 1 + i)), last_skip_reason: i === 2 ? REASON : null,
    });
  }
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.channel_id, CH)); // channel FK is RESTRICT
  for (const w of [WS, WS2]) await db.delete(s.workspaces).where(eq(s.workspaces.id, w));
  await db.$client.end?.();
});

const get = (qs = "") => list.GET(new Request(`http://x/${qs}`, { headers: { authorization: `Bearer ${KEY}` } }), { params: Promise.resolve({ sequenceId: seqId }) });

describe("GET /sequences/:id/enrollments", () => {
  it("returns status, current_step and last_skip_reason, newest first, paginated", async () => {
    if (!TEST_DB) return;
    const p1 = await (await get("?limit=2")).json();
    expect(p1.data).toHaveLength(2);
    expect(p1.data[0]).toMatchObject({ status: "completed", current_step: 2, last_skip_reason: REASON });
    expect(p1.data[0].contact).toMatchObject({ display_name: "C2" });
    expect(p1.data[1]).toMatchObject({ current_step: 1, last_skip_reason: null });
    expect(p1.meta.has_more).toBe(true);
    const p2 = await (await get(`?limit=2&cursor=${encodeURIComponent(p1.meta.next_cursor)}`)).json();
    expect(p2.data).toHaveLength(1);
    expect(p2.data[0]).toMatchObject({ status: "active", current_step: 0 });
    expect(p2.meta.has_more).toBe(false);
  });

  it("skipped=true lists only enrollments with a skip reason", async () => {
    if (!TEST_DB) return;
    const r = await (await get("?skipped=true")).json();
    expect(r.data.map((e: { last_skip_reason: string }) => e.last_skip_reason)).toEqual([REASON]);
  });

  it("404 for another workspace's sequence, 422 for a bad cursor", async () => {
    if (!TEST_DB) return;
    const [other] = await db.insert(s.sequences).values({ workspace_id: WS2, name: "O", status: "active", steps: [{ type: "message", content: "x" }] }).returning({ id: s.sequences.id });
    seqId = other.id;
    expect((await get()).status).toBe(404);
    seqId = (await db.query.sequences.findFirst({ where: eq(s.sequences.workspace_id, WS) }))!.id;
    expect((await get("?cursor=garbage")).status).toBe(422);
  });
});
