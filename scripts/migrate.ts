import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { runMigrations } from "graphile-worker";
import { Pool } from "pg";
import { loggable } from "../src/lib/redact";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required");

// Arbitrary fixed key shared by every replica — the lock namespace is the whole DB, so a constant
// is all that's needed to make them queue on the same lock.
const MIGRATION_LOCK_KEY = 4815162342;

const pool = new Pool({ connectionString });
const db = drizzle(pool);

// Serialize concurrent startup migrations across web replicas with a session advisory lock.
// The entrypoint runs this on EVERY replica before serving, and the baseline has non-idempotent
// CREATE TYPE statements — so a `--scale web=N` first boot / migration-bearing upgrade would have
// every replica race the same DDL, all but one aborting on "already exists" and crash-looping under
// `restart: always`. The first replica to grab the lock migrates; the rest block here, then see an
// already-migrated DB and skip. The lock is held on one dedicated session and released in `finally`;
// if the process dies mid-migrate the session ends and Postgres frees it automatically.
const lockClient = await pool.connect();
let step = "startup";
try {
  // Bound the lock wait: without lock_timeout a replica whose lock-holder hangs mid-migration
  // would block on pg_advisory_lock forever — a silent, churn-free hang of the whole web tier (worse
  // than the earlier crash-loop, which `restart: always` at least made visible). With it, a waiter
  // errors after 30s → the entrypoint exits non-zero → restart loop, i.e. the old VISIBLE behaviour,
  // while keeping the serialization. statement_timeout is a backstop on the lock call itself.
  await lockClient.query("SET lock_timeout = '30s'");
  await lockClient.query("SET statement_timeout = '60s'");
  await lockClient.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
  step = "drizzle migrations";
  await migrate(db, { migrationsFolder: "./drizzle" });
  const reconcileFolder = "./drizzle/reconcile";
  const files = (await readdir(reconcileFolder)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    step = `reconcile ${file}`;
    const sql = await readFile(join(reconcileFolder, file), "utf8");
    await lockClient.query("BEGIN");
    try {
      await lockClient.query(sql);
      await lockClient.query("COMMIT");
    } catch (error) {
      await lockClient.query("ROLLBACK");
      throw error;
    }
    console.log(`[migrate] reconcile ${file} ok`);
  }
  step = "queue migrations";
  await runMigrations({ connectionString });
} catch (error) {
  console.error(`[migrate] ${step} failed:`, loggable(error));
  process.exitCode = 1;
} finally {
  // Best-effort: if the lock was never acquired (timed out) this is a harmless no-op.
  await lockClient.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => {});
  lockClient.release();
  await pool.end();
}

if (!process.exitCode) console.log("[migrate] database up to date");
