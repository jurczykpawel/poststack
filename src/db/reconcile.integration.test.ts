import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, Pool } from "pg";
import { getTableConfig } from "drizzle-orm/pg-core";
import { channels, workspaces, pendingApprovals, webhookEndpoints, aiGenerationLogs, posts, media } from "./schema";

const exec = promisify(execFile);
const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
let client: Client;
let databaseUrl: string;
let databaseName: string;

function runMigration(cwd = process.cwd()) {
  return exec("bun", [resolve("scripts/migrate.ts")], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    timeout: 20_000,
  });
}

async function columns() {
  return (await client.query(`SELECT table_name, column_name, udt_name, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = 'public'
    ORDER BY table_name, ordinal_position`)).rows;
}

beforeEach(async () => {
  databaseName = `reconcile_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `/${databaseName}`;
  databaseUrl = url.toString();
  client = new Client({ connectionString: databaseUrl });
  await client.connect();
  await runMigration();
});

afterEach(async () => {
  await client?.end();
  if (databaseName) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
});

afterAll(async () => { await admin.end(); });

describe("startup schema reconciliation", () => {
  it("matches Drizzle columns on a fresh database and logs each reconciliation", async () => {
    const actual = await columns();
    for (const table of [channels, workspaces, pendingApprovals, webhookEndpoints, aiGenerationLogs, posts, media]) {
      const config = getTableConfig(table);
      expect(actual.filter((c) => c.table_name === config.name).map((c) => c.column_name).sort())
        .toEqual(config.columns.map((c) => c.name).sort());
    }
    const result = await runMigration();
    const deltas = (await readdir(resolve("drizzle/reconcile"))).filter((f) => f.endsWith(".sql"));
    expect(result.stdout.match(/\[migrate\] reconcile .* ok/g)).toHaveLength(deltas.length);
  });

  it("restores a column missing from an already migrated database", async () => {
    await client.query('ALTER TABLE channels DROP COLUMN ai_draft_dm_enabled');
    await runMigration();
    const column = (await columns()).find((c) => c.table_name === "channels" && c.column_name === "ai_draft_dm_enabled");
    expect(column).toMatchObject({ udt_name: "bool", is_nullable: "NO", column_default: "false" });
  });

  it("leaves the schema and saved configuration unchanged on repeated startups", async () => {
    await client.query(`INSERT INTO workspaces (name, slug, ai_draft_prompt_dm, ai_draft_prompt_public)
      VALUES ('Reconcile', 'reconcile', 'Saved DM', 'Saved public')`);
    const before = await columns();
    await runMigration();
    await runMigration();
    expect(await columns()).toEqual(before);
    expect((await client.query('SELECT ai_draft_prompt_dm, ai_draft_prompt_public FROM workspaces')).rows)
      .toEqual([{ ai_draft_prompt_dm: "Saved DM", ai_draft_prompt_public: "Saved public" }]);
  });

  it("restores the media ingestion columns and preserves existing media on repeated startups", async () => {
    await client.query("INSERT INTO workspaces (name, slug) VALUES ('Media', 'media')");
    await client.query("INSERT INTO media (workspace_id, checksum, storage_key, url, kind) SELECT id, 'kept', 'kept', 'https://example.com/kept.png', 'image' FROM workspaces");
    await client.query("ALTER TABLE media DROP COLUMN source_url; ALTER TABLE media DROP COLUMN error; ALTER TABLE media DROP COLUMN canonical_id");
    await runMigration();
    await runMigration();
    expect((await client.query("SELECT checksum, status, source_url, error, canonical_id FROM media")).rows)
      .toEqual([{ checksum: "kept", status: "ready", source_url: null, error: null, canonical_id: null }]);
  });

  it("preserves enabled surfaces from legacy channel settings", async () => {
    await client.query(`INSERT INTO workspaces (id, name, slug)
      VALUES ('ffffffff-0000-0000-0000-0000000000f9', 'Legacy', 'legacy')`);
    await client.query(`ALTER TABLE channels DROP COLUMN ai_draft_dm_enabled;
      ALTER TABLE channels DROP COLUMN ai_draft_public_enabled;
      CREATE TYPE ai_draft_target AS ENUM ('dm', 'public', 'both');
      ALTER TABLE channels ADD COLUMN ai_draft_enabled boolean NOT NULL DEFAULT false;
      ALTER TABLE channels ADD COLUMN ai_draft_target ai_draft_target NOT NULL DEFAULT 'dm'`);
    await client.query(`INSERT INTO channels
      (workspace_id, platform, platform_id, token_encrypted, webhook_secret, ai_draft_enabled, ai_draft_target)
      VALUES ('ffffffff-0000-0000-0000-0000000000f9', 'facebook', 'legacy', 'test', 'test', true, 'public')`);
    await runMigration();
    await runMigration();
    expect((await client.query('SELECT ai_draft_dm_enabled, ai_draft_public_enabled FROM channels')).rows)
      .toEqual([{ ai_draft_dm_enabled: false, ai_draft_public_enabled: true }]);
  });

  it("rolls back a failed file, stops subsequent files and exits nonzero", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "poststack-reconcile-"));
    try {
      await cp("drizzle", join(cwd, "drizzle"), { recursive: true });
      await writeFile(join(cwd, "drizzle/reconcile/9998_failure.sql"),
        'ALTER TABLE channels ADD COLUMN reconcile_rollback text; SELECT missing_reconcile_function();');
      await writeFile(join(cwd, "drizzle/reconcile/9999_later.sql"),
        'ALTER TABLE channels ADD COLUMN reconcile_later text;');
      await expect(runMigration(cwd)).rejects.toMatchObject({ code: 1 });
      expect((await columns()).filter((c) => c.column_name.startsWith("reconcile_"))).toEqual([]);
      await runMigration();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("carries a legacy prompt forward to its DM column", async () => {
    await client.query('ALTER TABLE channels RENAME COLUMN ai_draft_prompt_dm TO ai_draft_prompt');
    await client.query('ALTER TABLE workspaces RENAME COLUMN ai_draft_prompt_dm TO ai_draft_prompt');
    await client.query(`INSERT INTO workspaces (name, slug, ai_draft_prompt) VALUES ('Legacy', 'legacy', 'Legacy DM')`);
    await runMigration();
    expect((await client.query('SELECT ai_draft_prompt_dm FROM workspaces')).rows)
      .toEqual([{ ai_draft_prompt_dm: "Legacy DM" }]);
    expect((await columns()).some((c) => c.column_name === "ai_draft_prompt")).toBe(false);
  });
});

describe("startup migration failure", () => {
  it("exits non-zero and names the failing file without the values", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "migrate-fail-"));
    await cp("drizzle", join(cwd, "drizzle"), { recursive: true });
    await writeFile(join(cwd, "drizzle/reconcile/9999_broken.sql"),
      "CREATE TEMP TABLE t (v text UNIQUE); INSERT INTO t VALUES ('marker-value-123'), ('marker-value-123');");
    const failure = await runMigration(cwd).then(() => undefined, (e: { code: number; stdout: string; stderr: string }) => e);
    await rm(cwd, { recursive: true, force: true });
    expect(failure?.code).toBe(1);
    expect(failure!.stderr).toContain("reconcile 9999_broken.sql failed");
    expect(failure!.stderr).toContain("23505");
    expect(failure!.stderr).not.toContain("marker-value-123");
    expect(failure!.stdout).not.toContain("database up to date");
  });
});
