import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
  it("fills the missing link of LinkedIn posts published earlier", async () => {
    const workspace = (await client.query("INSERT INTO workspaces (name, slug) VALUES ('links', 'links') RETURNING id")).rows[0].id;
    const add = (platform: string, postId: string, url: string | null) => client.query(
      "INSERT INTO posts (workspace_id, platform, status, platform_post_id, published_url) VALUES ($1, $2, 'published', $3, $4)", [workspace, platform, postId, url]);
    await add("linkedin", "urn:li:share:6844785523593134080", null);
    await add("linkedin", "urn:li:ugcPost:7390000000000000000", "https://example.com/own");
    await add("linkedin", "urn:li:video:C4E10AQGUkQY7trgh-Q", null);
    await add("instagram", "18027939643135016", null);
    await runMigration();
    const rows = (await client.query("SELECT platform_post_id, published_url FROM posts ORDER BY platform_post_id")).rows;
    expect(Object.fromEntries(rows.map((r) => [r.platform_post_id, r.published_url]))).toEqual({
      "urn:li:share:6844785523593134080": "https://www.linkedin.com/feed/update/urn:li:share:6844785523593134080/",
      "urn:li:ugcPost:7390000000000000000": "https://example.com/own",
      "urn:li:video:C4E10AQGUkQY7trgh-Q": null,
      "18027939643135016": null,
    });
  });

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

describe("AI logs follow their conversation", () => {
  const schema = async () => ({
    columns: await columns(),
    constraints: (await client.query(`SELECT conrelid::regclass::text AS name, conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`)).rows,
    indexes: (await client.query("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname")).rows,
  });
  const foreignKey = async () => (await client.query(`SELECT oid, confdeltype FROM pg_constraint
    WHERE conname = 'ai_generation_logs_conversation_id_fkey'`)).rows[0];
  const logs = async () => (await client.query("SELECT model FROM ai_generation_logs ORDER BY model")).rows.map((r) => r.model);

  /** The v0.27.18 schema: everything this release adds is still missing. */
  async function previousRelease() {
    const cwd = await mkdtemp(join(tmpdir(), "poststack-previous-"));
    await cp("drizzle", join(cwd, "drizzle"), { recursive: true });
    const journalPath = join(cwd, "drizzle/meta/_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8"));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < 7);
    await writeFile(journalPath, JSON.stringify(journal));
    for (const file of await readdir(join(cwd, "drizzle/reconcile"))) {
      if (file >= "0036") await rm(join(cwd, "drizzle/reconcile", file), { recursive: true });
    }
    await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP SCHEMA drizzle CASCADE");
    await runMigration(cwd);
    await rm(cwd, { recursive: true, force: true });
  }

  it("upgrades a v0.27.18 database to the fresh schema and drops only drafts that lost their conversation", async () => {
    const fresh = await schema();
    await previousRelease();
    expect((await foreignKey()).confdeltype).toBe("n");
    await client.query(`
      INSERT INTO workspaces (id, name, slug) VALUES ('ffffffff-0000-0000-0000-000000000037', 'Logs', 'logs');
      INSERT INTO channels (id, workspace_id, platform, platform_id, token_encrypted, webhook_secret)
        VALUES ('ffffffff-0000-0000-0000-000000000137', 'ffffffff-0000-0000-0000-000000000037', 'facebook', 'logs', 't', 's');
      INSERT INTO contacts (id, workspace_id) VALUES ('ffffffff-0000-0000-0000-000000000237', 'ffffffff-0000-0000-0000-000000000037');
      INSERT INTO conversations (id, workspace_id, channel_id, contact_id, platform)
        VALUES ('ffffffff-0000-0000-0000-000000000337', 'ffffffff-0000-0000-0000-000000000037',
          'ffffffff-0000-0000-0000-000000000137', 'ffffffff-0000-0000-0000-000000000237', 'facebook');
      INSERT INTO ai_generation_logs (workspace_id, kind, model, system_prompt, user_message, duration_ms, conversation_id)
        SELECT 'ffffffff-0000-0000-0000-000000000037', kind::ai_generation_kind, model, 's', 'u', 1, conversation::uuid
        FROM (VALUES ('draft', 'orphaned', NULL), ('draft', 'live', 'ffffffff-0000-0000-0000-000000000337'),
          ('rephrase', 'preview', NULL)) AS rows(kind, model, conversation)`);

    await runMigration();
    expect(await logs()).toEqual(["live", "preview"]);
    expect(await schema()).toEqual(fresh);
    const key = await foreignKey();
    expect(key.confdeltype).toBe("c");

    await runMigration();
    expect(await logs()).toEqual(["live", "preview"]);
    expect(await foreignKey()).toEqual(key);
  });

  // A database that already ran this release's migration before the key changed gets it from the delta.
  it("changes the key on a database that already recorded the migration", async () => {
    await client.query(`ALTER TABLE ai_generation_logs DROP CONSTRAINT ai_generation_logs_conversation_id_fkey;
      ALTER TABLE ai_generation_logs ADD CONSTRAINT ai_generation_logs_conversation_id_fkey FOREIGN KEY (conversation_id)
        REFERENCES conversations(id) ON DELETE SET NULL ON UPDATE CASCADE`);
    await runMigration();
    expect((await foreignKey()).confdeltype).toBe("c");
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
