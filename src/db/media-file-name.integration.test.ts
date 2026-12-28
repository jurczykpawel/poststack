import { describe, it, expect, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { Pool } from "pg";

const TEST_DB = process.env.TEST_DATABASE_URL;
const pool = TEST_DB ? new Pool({ connectionString: TEST_DB }) : undefined;

afterAll(async () => { await pool?.end(); });

describe("reconcile: media file name", () => {
  it("adds the nullable column once and keeps stored names when run again", async () => {
    if (!pool) return;
    const delta = readFileSync("drizzle/reconcile/0041_media_file_name.sql", "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE media DROP COLUMN file_name");
      await client.query(delta);
      const column = async () => (await client.query("SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'media' AND column_name = 'file_name'")).rows;
      expect(await column()).toEqual([{ data_type: "text", is_nullable: "YES", column_default: null }]);
      await client.query("CREATE TEMP TABLE before AS SELECT 1");
      await client.query("INSERT INTO workspaces (id, name, slug) VALUES ('00000000-0000-4000-8000-000000000041', 'n', 'media-file-name')");
      await client.query("INSERT INTO media (workspace_id, checksum, storage_key, url, kind, file_name) VALUES ('00000000-0000-4000-8000-000000000041', 'c', 'k', 'u', 'document', 'a.pdf')");
      await client.query(delta);
      expect((await client.query("SELECT file_name FROM media WHERE checksum = 'c' AND storage_key = 'k'")).rows).toContainEqual({ file_name: "a.pdf" });
      expect(await column()).toHaveLength(1);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
