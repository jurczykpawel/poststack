import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

describe("idempotency_hash reconciliation", () => {
  it("adds the column to an existing database and can run again", async () => {
    if (!process.env.TEST_DATABASE_URL) return;
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const client = await pool.connect();
    const tables = ["auto_reply_rules", "content", "posts"];
    const columns = async () =>
      (await client.query(`SELECT table_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema() AND column_name = 'idempotency_hash' ORDER BY table_name`)).rows;
    const expected = tables.map((table_name) => ({ table_name, data_type: "text", is_nullable: "YES" }));
    try {
      await client.query("BEGIN");
      expect(await columns()).toEqual(expected);
      for (const table of tables) await client.query(`ALTER TABLE "${table}" DROP COLUMN "idempotency_hash"`);
      expect(await columns()).toEqual([]);
      const delta = await readFile(new URL("./0039_idempotency_hash.sql", import.meta.url), "utf8");
      await client.query(delta);
      await client.query(delta);
      expect(await columns()).toEqual(expected);
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await pool.end();
    }
  });
});
