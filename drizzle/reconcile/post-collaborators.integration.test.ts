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

const catalog = `SELECT column_name AS name, udt_name || is_nullable || coalesce(column_default,'') AS definition FROM information_schema.columns WHERE table_name='post_collaborators'
  UNION ALL SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='post_collaborators'::regclass
  UNION ALL SELECT indexname, indexdef FROM pg_indexes WHERE tablename='post_collaborators' ORDER BY 1,2`;

it("adds collaboration states to fresh and upgraded databases and keeps them on every rerun", async () => {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const before = await mkdtemp(join(tmpdir(), "poststack-collaborators-"));
  const names: string[] = [];
  const catalogs: unknown[] = [];
  try {
    await cp("drizzle", join(before, "drizzle"), { recursive: true });
    const journalPath = join(before, "drizzle/meta/_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8"));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 10);
    await writeFile(journalPath, JSON.stringify(journal));
    for (const file of ["0043_instagram_post_options.sql", "0044_post_collaborators.sql"]) await rm(join(before, "drizzle/reconcile", file), { force: true });
    for (const mode of ["fresh", "upgraded", "delta-only"]) {
      const name = `collaborators_${randomUUID().replaceAll("-", "")}`;
      names.push(name);
      await admin.query(`CREATE DATABASE "${name}"`);
      const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${name}`;
      const pool = new Pool({ connectionString: url.toString() });
      try {
        if (mode === "upgraded") await migrate(url.toString(), before);
        await migrate(url.toString());
        // A database whose migration journal is already current gets the table from the delta alone.
        if (mode === "delta-only") {
          await pool.query("DROP TABLE post_collaborators; DROP TYPE collaborator_invite_status");
          await Promise.all([migrate(url.toString()), migrate(url.toString())]);
        }
        const workspace = randomUUID(), channel = randomUUID(), coauthor = randomUUID(), delivery = randomUUID();
        await pool.query("INSERT INTO workspaces(id,name,slug) VALUES($1,'Collab','collab')", [workspace]);
        for (const id of [channel, coauthor]) await pool.query("INSERT INTO channels(id,workspace_id,platform,platform_id,token_encrypted,webhook_secret) VALUES($1,$2,'instagram',$3,'unused','unused')", [id, workspace, id]);
        await pool.query("INSERT INTO deliveries(id,workspace_id,channel_id,format,payload,scheduled_at) VALUES($1,$2,$3,'reel','{}',now())", [delivery, workspace, channel]);
        const insert = "INSERT INTO post_collaborators(workspace_id,delivery_id,login,channel_id) VALUES($1,$2,'friend',$3)";
        await pool.query(insert, [workspace, delivery, coauthor]);
        await expect(pool.query(insert, [workspace, delivery, coauthor])).rejects.toMatchObject({ code: "23505" });
        await expect(pool.query(insert, [workspace, randomUUID(), coauthor])).rejects.toMatchObject({ code: "23503" });
        await migrate(url.toString());
        await migrate(url.toString());
        expect((await pool.query("SELECT login, status FROM post_collaborators")).rows).toEqual([{ login: "friend", status: "pending" }]);
        catalogs.push((await pool.query(catalog)).rows);
        await pool.query("DELETE FROM channels WHERE id=$1", [coauthor]);
        expect((await pool.query("SELECT channel_id FROM post_collaborators")).rows).toEqual([{ channel_id: null }]);
        await pool.query("DELETE FROM deliveries WHERE id=$1", [delivery]);
        expect((await pool.query("SELECT * FROM post_collaborators")).rows).toEqual([]);
      } finally { await pool.end(); }
    }
    expect(catalogs[1]).toEqual(catalogs[0]);
    expect(catalogs[2]).toEqual(catalogs[0]);
  } finally {
    for (const name of names) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end(); await rm(before, { recursive: true, force: true });
  }
}, 120_000);
