import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const RAW_KEY = "sk_live_queue_ready_manual_reply_0123456";
const WS = "cccccccc-0000-0000-0000-0000000000e1";
const CH = "cccccccc-0000-0000-0000-0000000000e2";
const CONTACT = "cccccccc-0000-0000-0000-0000000000e3";
const CONV = "cccccccc-0000-0000-0000-0000000000e4";

function postReq(text = "thanks!") {
  return new Request(`http://x/api/v1/conversations/${CONV}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${RAW_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
}

it("queues the first manual reply after concurrent web starts without a worker", async () => {
  // Global setup already installed the queue in the shared test database.
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const admin = new Pool({ connectionString: url.href });
  const name = `startup_${randomUUID().replaceAll("-", "")}`;
  url.pathname = "/" + name;
  vi.stubEnv("DATABASE_URL", url.href);
  vi.stubEnv("JWT_SECRET", "test-secret-at-least-32-characters-long");
  vi.stubEnv("ENCRYPTION_KEY", "1".repeat(64));
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("CRON_SECRET", "test-cron-secret-at-least-32-characters-long");
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const { db } = await import("@/lib/db");
    pool = db.$client;
    const s = await import("@/db/schema");
    const { buildApp } = await import("@/server/app");
    const app = buildApp();
    expect.soft((await app.request("/api/health")).status).toBe(503);
    const start = () => promisify(execFile)("bun", ["scripts/migrate.ts"], { env: process.env, timeout: 20000 });
    await Promise.all([start(), start()]);
    const health = await app.request("/api/health");
    expect.soft(health.status).toBe(200);
    expect.soft(await health.json()).toEqual({ status: "ok", timestamp: expect.any(String) });
    await licenseInstance();
    await db.insert(s.workspaces).values({ id: WS, name: "M", slug: `m-${WS}` });
    await db.insert(s.channels).values({ id: CH, workspace_id: WS, platform: "facebook", platform_id: "PG-M", token_encrypted: "x", webhook_secret: "s" });
    await db.insert(s.contacts).values({ id: CONTACT, workspace_id: WS });
    await db.insert(s.contactChannels).values({ contact_id: CONTACT, channel_id: CH, platform_sender_id: "PSID-M" });
    await db.insert(s.conversations).values({ id: CONV, workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook", needs_manual_reply: true, last_inbound_at: new Date() });
    await db.insert(s.apiKeys).values({ workspace_id: WS, name: "k", key_hash: createHash("sha256").update(RAW_KEY).digest("hex"), key_prefix: "sk_live_queue" });

    const response = await app.request(postReq());
    expect(response.status).toBe(201);
    const jobs = await db.$client.query("SELECT id FROM graphile_worker.jobs WHERE task_identifier = 'outgoing-message'");
    expect(jobs.rowCount).toBe(1);
  } finally {
    const { closeQueue } = await import("@/lib/queue/client");
    await closeQueue();
    await pool?.end();
    vi.unstubAllEnvs();
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.end();
  }
});
