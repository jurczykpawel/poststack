import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let normalizedSkipReason: typeof import("./skip-reason").normalizedSkipReason;

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  ({ db } = await import("@/lib/db"));
  ({ normalizedSkipReason } = await import("./skip-reason"));
});
afterAll(async () => { if (TEST_DB) await db.$client.end?.(); });

const norm = async (reason: string) => {
  const r = await db.execute(sql`select ${normalizedSkipReason(sql`${reason}::text`)} as v`);
  return (r as unknown as { rows: { v: string }[] }).rows[0].v;
};

describe("normalizedSkipReason", () => {
  it("drops the step number and the per-contact detail so equal causes group together", async () => {
    if (!TEST_DB) return;
    const a = await norm("Step 2 not sent: outside Meta's 24h messaging window (last customer message 2026-12-18T09:12:33.123Z)");
    const b = await norm("Step 5 not sent: outside Meta's 24h messaging window (last customer message none on record)");
    expect(a).toBe("not sent: outside Meta's 24h messaging window");
    expect(b).toBe(a);
    expect(await norm("Step 1 not sent: no DM thread with this contact, so Meta's 24h messaging window was never opened"))
      .toBe("not sent: no DM thread with this contact, so Meta's 24h messaging window was never opened");
  });
});
