import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

describe("comment_logs.post_title reconciliation", () => {
  it("adds the column on an existing database and repeated runs keep it", async () => {
    if (!process.env.TEST_DATABASE_URL) return;
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const client = await pool.connect();
    const column = async () =>
      (await client.query("SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'comment_logs' AND column_name = 'post_title'")).rows[0]?.data_type as string | undefined;
    try {
      await client.query("BEGIN");
      expect(await column()).toBe("text");
      await client.query('ALTER TABLE "comment_logs" DROP COLUMN "post_title"');
      expect(await column()).toBeUndefined();
      const delta = await readFile(new URL("./0038_comment_post_title.sql", import.meta.url), "utf8");
      await client.query(delta);
      await client.query(delta);
      expect(await column()).toBe("text");
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await pool.end();
    }
  });
});
