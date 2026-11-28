import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

describe("auto_reply_rules.idempotency_key reconciliation", () => {
  it("adds the column and per-workspace unique index to an existing database, keeps data on repeated runs", async () => {
    if (!process.env.TEST_DATABASE_URL) return;
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const client = await pool.connect();
    const shape = async () =>
      (await client.query(`SELECT
        (SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'auto_reply_rules' AND column_name = 'idempotency_key') AS col,
        (SELECT indisunique FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'auto_reply_rules_workspace_idempotency_key') AS uniq`)).rows[0] as { col: string | null; uniq: boolean | null };
    try {
      await client.query("BEGIN");
      expect(await shape()).toEqual({ col: "text", uniq: true });
      await client.query('ALTER TABLE "auto_reply_rules" DROP COLUMN "idempotency_key"');
      expect(await shape()).toEqual({ col: null, uniq: null });
      const delta = await readFile(new URL("./0033_rule_idempotency_key.sql", import.meta.url), "utf8");
      await client.query(delta);
      const ws = randomUUID();
      await client.query("INSERT INTO workspaces(id, name, slug) VALUES ($1::uuid, 'Rules', $1::text)", [ws]);
      await client.query("INSERT INTO auto_reply_rules(workspace_id, name, trigger_type, idempotency_key) VALUES ($1, 'r', 'keyword', 'k1')", [ws]);
      await client.query(delta);
      expect(await shape()).toEqual({ col: "text", uniq: true });
      expect((await client.query("SELECT idempotency_key FROM auto_reply_rules WHERE workspace_id = $1", [ws])).rows).toEqual([{ idempotency_key: "k1" }]);
      await expect(client.query("INSERT INTO auto_reply_rules(workspace_id, name, trigger_type, idempotency_key) VALUES ($1, 'r2', 'keyword', 'k1')", [ws])).rejects.toThrow(/duplicate key/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await pool.end();
    }
  });
});
