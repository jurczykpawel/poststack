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

const catalog = `SELECT column_name AS name, udt_name || is_nullable || coalesce(column_default,'') AS definition FROM information_schema.columns WHERE table_name='channels' AND column_name='google_account_id'
  UNION ALL SELECT indexname, indexdef FROM pg_indexes WHERE indexname='channels_google_account_id_idx' ORDER BY 1,2`;

it("adds the Google account id to fresh and upgraded databases and keeps it on every rerun", async () => {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const before = await mkdtemp(join(tmpdir(), "poststack-google-account-"));
  const names: string[] = [];
  const catalogs: unknown[] = [];
  try {
    await cp("drizzle", join(before, "drizzle"), { recursive: true });
    const journalPath = join(before, "drizzle/meta/_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8"));
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 11);
    await writeFile(journalPath, JSON.stringify(journal));
    await rm(join(before, "drizzle/reconcile/0045_google_account_id.sql"), { force: true });
    for (const mode of ["fresh", "upgraded", "delta-only"]) {
      const name = `google_account_${randomUUID().replaceAll("-", "")}`;
      names.push(name);
      await admin.query(`CREATE DATABASE "${name}"`);
      const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${name}`;
      const pool = new Pool({ connectionString: url.toString() });
      try {
        if (mode === "upgraded") await migrate(url.toString(), before);
        await migrate(url.toString());
        // A database whose migration journal is already current gets the column from the delta alone.
        if (mode === "delta-only") {
          await pool.query("ALTER TABLE channels DROP COLUMN google_account_id");
          await Promise.all([migrate(url.toString()), migrate(url.toString())]);
        }
        const workspace = randomUUID();
        await pool.query("INSERT INTO workspaces(id,name,slug) VALUES($1,'Google','google')", [workspace]);
        await pool.query("INSERT INTO channels(workspace_id,platform,platform_id,token_encrypted,webhook_secret,google_account_id) VALUES($1,'youtube','UC1','unused','unused','account-1')", [workspace]);
        await migrate(url.toString());
        await migrate(url.toString());
        expect((await pool.query("SELECT google_account_id FROM channels")).rows).toEqual([{ google_account_id: "account-1" }]);
        catalogs.push((await pool.query(catalog)).rows);
      } finally { await pool.end(); }
    }
    expect(catalogs[0]).toHaveLength(2);
    expect(catalogs[1]).toEqual(catalogs[0]);
    expect(catalogs[2]).toEqual(catalogs[0]);
  } finally {
    for (const name of names) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end(); await rm(before, { recursive: true, force: true });
  }
}, 120_000);
