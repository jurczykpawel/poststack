import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

describe("Instagram post options reconciliation", () => {
  it("adds columns to an existing post and preserves choices on repeated runs", async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const workspace = randomUUID();
      const post = randomUUID();
      await client.query("INSERT INTO workspaces(id, name, slug) VALUES ($1, 'Migration test', $2)", [workspace, workspace]);
      await client.query("INSERT INTO posts(id, workspace_id, platform, description) VALUES ($1, $2, 'instagram', 'Keep this caption')", [post, workspace]);
      await client.query("ALTER TABLE posts DROP COLUMN instagram_collaborators, DROP COLUMN instagram_alt_texts, DROP COLUMN instagram_trial_reel");
      await client.query("DROP TYPE instagram_trial_reel");
      const delta = await readFile(new URL("./0043_instagram_post_options.sql", import.meta.url), "utf8");
      await client.query(delta);
      await client.query(`UPDATE posts SET instagram_collaborators='["a"]', instagram_trial_reel='performance' WHERE id=$1 AND workspace_id=$2`, [post, workspace]);
      await client.query(delta);
      await client.query(delta);
      const after = await client.query("SELECT description, instagram_collaborators, instagram_alt_texts, instagram_trial_reel FROM posts WHERE id=$1 AND workspace_id=$2", [post, workspace]);
      expect(after.rows).toEqual([{ description: "Keep this caption", instagram_collaborators: ["a"], instagram_alt_texts: null, instagram_trial_reel: "performance" }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await pool.end();
    }
  });
});
