import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

const UNINDEXED = `
  select c.conrelid::regclass || '.' || a.attname as reference
  from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
  where c.contype = 'f'
    and c.confrelid in ('contacts'::regclass, 'conversations'::regclass, 'comment_logs'::regclass, 'messages'::regclass, 'outbound_deliveries'::regclass)
    and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and i.indkey[0] = a.attnum and i.indpred is null)
  order by 1`;
// Tables the app does not write to.
const UNUSED = ["broadcast_recipients.contact_id", "flow_sessions.conversation_id"];

describe("indexes behind the rows retention deletes", () => {
  it("cover every reference, and the delta restores them on an existing database, repeatedly", async () => {
    if (!process.env.TEST_DATABASE_URL) return;
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const client = await pool.connect();
    const unindexed = async () => (await client.query(UNINDEXED)).rows.map((row) => row.reference);
    try {
      expect(await unindexed()).toEqual(UNUSED);
      const delta = await readFile(new URL("./0036_channel_needs_reauth_at.sql", import.meta.url), "utf8");
      const names = [...delta.matchAll(/INDEX IF NOT EXISTS "(\w+)"/g)].map((match) => match[1]);
      await client.query("BEGIN");
      await client.query(`DROP INDEX ${names.join(", ")}`);
      expect(await unindexed()).toHaveLength(UNUSED.length + names.length);
      await client.query(delta);
      await client.query(delta);
      expect(await unindexed()).toEqual(UNUSED);
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await pool.end();
    }
  });
});
