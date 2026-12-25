import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Pool } from "pg";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const migrate = (url: string, cwd = process.cwd()) =>
  exec("bun", [resolve("scripts/migrate.ts")], { cwd, env: { ...process.env, DATABASE_URL: url }, timeout: 60_000 });

const catalog = `SELECT column_name AS name, udt_name || is_nullable || coalesce(column_default,'') AS definition FROM information_schema.columns WHERE table_name='insight_posts'
  UNION ALL SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='insight_posts'::regclass
  UNION ALL SELECT indexname, indexdef FROM pg_indexes WHERE tablename='insight_posts' OR indexname='insight_observations_post_latest_idx' ORDER BY 1,2`;

it("adds the post list to fresh and upgraded databases and keeps its rows on every rerun", async () => {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const before = await mkdtemp(join(tmpdir(), "poststack-insight-posts-"));
  const names: string[] = [];
  const catalogs: unknown[] = [];
  try {
    await cp("drizzle", join(before, "drizzle"), { recursive: true });
    const journalPath = join(before, "drizzle/meta/_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8"));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 8);
    await writeFile(journalPath, JSON.stringify(journal));
    await rm(join(before, "drizzle/reconcile/0040_insight_posts.sql"), { force: true });
    for (const mode of ["fresh", "upgraded", "delta-only"]) {
      const name = `insight_posts_${randomUUID().replaceAll("-", "")}`;
      names.push(name);
      await admin.query(`CREATE DATABASE "${name}"`);
      const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${name}`;
      const pool = new Pool({ connectionString: url.toString() });
      try {
        if (mode === "upgraded") await migrate(url.toString(), before);
        await migrate(url.toString());
        // A database whose migration journal is already current gets the table from the delta alone.
        if (mode === "delta-only") {
          await pool.query("DROP TABLE insight_posts; DROP TYPE insight_post_kind; DROP INDEX insight_observations_post_latest_idx");
          await Promise.all([migrate(url.toString()), migrate(url.toString())]);
        }
        const workspace = randomUUID(), channel = randomUUID();
        await pool.query("INSERT INTO workspaces(id,name,slug) VALUES($1,'Posts','posts')", [workspace]);
        await pool.query("INSERT INTO channels(id,workspace_id,platform,platform_id,token_encrypted,webhook_secret) VALUES($1,$2,'instagram','account','unused','unused')", [channel, workspace]);
        const insert = `INSERT INTO insight_posts(workspace_id,channel_id,platform,subject_key,kind,published_at,caption,permalink,last_seen_at)
          VALUES($1,$2,'instagram','post','reel',now(),'kept','https://www.instagram.com/p/x/',now())`;
        await pool.query(insert, [workspace, channel]);
        await expect(pool.query(insert, [workspace, channel])).rejects.toMatchObject({ code: "23505" });
        await expect(pool.query(insert, [randomUUID(), channel])).rejects.toMatchObject({ code: "23503" });
        const saved = (await pool.query("SELECT * FROM insight_posts")).rows;
        await migrate(url.toString());
        await migrate(url.toString());
        expect((await pool.query("SELECT * FROM insight_posts")).rows).toEqual(saved);
        catalogs.push((await pool.query(catalog)).rows);
        await pool.query("DELETE FROM channels WHERE id=$1", [channel]);
        expect((await pool.query("SELECT * FROM insight_posts")).rows).toEqual([]);
      } finally { await pool.end(); }
    }
    expect(catalogs[1]).toEqual(catalogs[0]);
    expect(catalogs[2]).toEqual(catalogs[0]);
  } finally {
    for (const name of names) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end(); await rm(before, { recursive: true, force: true });
  }
}, 120_000);
