import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { gotoOk, setPro, watchConsole } from "./helpers";

const REASON = "Outside Meta's 24 h messaging window";

test("sequences page shows how many enrollments skipped a step and why", async ({ page }) => {
  await setPro(page.request);
  const errors = watchConsole(page);
  const db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  let seq: string | undefined, channel: string | undefined, contact: string | undefined;
  try {
    const ws = (await db.query("SELECT id FROM workspaces ORDER BY created_at LIMIT 1")).rows[0].id;
    seq = (await db.query(`INSERT INTO sequences (workspace_id,name,status,steps)
      VALUES ($1,'Skip reason seq','active','[{"type":"message","content":"hi"}]') RETURNING id`, [ws])).rows[0].id;
    channel = (await db.query(`INSERT INTO channels (workspace_id,platform,platform_id,display_name,token_encrypted,webhook_secret,status)
      VALUES ($1,'facebook','seq-skip-pg','Skip page','x','s','active') RETURNING id`, [ws])).rows[0].id;
    contact = (await db.query("INSERT INTO contacts (workspace_id,display_name) VALUES ($1,'Skip contact') RETURNING id", [ws])).rows[0].id;
    await db.query(`INSERT INTO sequence_enrollments (sequence_id,contact_id,channel_id,status,last_skip_reason)
      VALUES ($1,$2,$3,'completed',$4)`, [seq, contact, channel, REASON]);

    await gotoOk(page, "/sequences");
    const row = page.locator("tr", { hasText: "Skip reason seq" });
    await expect(row.locator("[data-skip-reason]")).toHaveText(`1 skipped: ${REASON}`);
    expect(errors.errors).toEqual([]);
  } finally {
    if (seq) await db.query("DELETE FROM sequences WHERE id=$1", [seq]); // cascades the enrollment
    if (channel) await db.query("DELETE FROM channels WHERE id=$1", [channel]);
    if (contact) await db.query("DELETE FROM contacts WHERE id=$1", [contact]);
    await db.end();
  }
});
