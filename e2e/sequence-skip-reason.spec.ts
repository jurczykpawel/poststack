import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { gotoOk, setPro, watchConsole } from "./helpers";

// The worker's real strings: step number and a per-contact timestamp inside the text.
const REASONS = [
  "Step 2 not sent: outside Meta's 24h messaging window (last customer message 2026-12-18T09:12:33.123Z)",
  "Step 1 not sent: outside Meta's 24h messaging window (last customer message none on record)",
  "Step 3 not sent: outside Meta's 24h messaging window (last customer message 2026-12-19T10:00:00.000Z)",
];
const NORMALISED = "not sent: outside Meta's 24h messaging window";

test("sequences page shows the total skipped and the grouped reasons", async ({ page }) => {
  await setPro(page.request);
  const errors = watchConsole(page);
  const db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  let seq: string | undefined, channel: string | undefined;
  const contacts: string[] = [];
  try {
    const ws = (await db.query("SELECT id FROM workspaces ORDER BY created_at LIMIT 1")).rows[0].id;
    seq = (await db.query(`INSERT INTO sequences (workspace_id,name,status,steps)
      VALUES ($1,'Skip reason seq','active','[{"type":"message","content":"hi"}]') RETURNING id`, [ws])).rows[0].id;
    channel = (await db.query(`INSERT INTO channels (workspace_id,platform,platform_id,display_name,token_encrypted,webhook_secret,status)
      VALUES ($1,'facebook','seq-skip-pg','Skip page','x','s','active') RETURNING id`, [ws])).rows[0].id;
    for (const [i, reason] of REASONS.entries()) {
      const contact = (await db.query("INSERT INTO contacts (workspace_id,display_name) VALUES ($1,$2) RETURNING id", [ws, `Skip contact ${i}`])).rows[0].id;
      contacts.push(contact);
      await db.query(`INSERT INTO sequence_enrollments (sequence_id,contact_id,channel_id,status,last_skip_reason)
        VALUES ($1,$2,$3,'completed',$4)`, [seq, contact, channel, reason]);
    }

    await gotoOk(page, "/sequences");
    const row = page.locator("tr", { hasText: "Skip reason seq" });
    await expect(row.locator("[data-skip-total]")).toHaveText("3 skipped");
    // One line for the cause, not one per contact.
    await expect(row.locator("[data-skip-reason]")).toHaveCount(1);
    await expect(row.locator("[data-skip-reason]")).toHaveText(`3× ${NORMALISED}`);
    expect(errors.errors).toEqual([]);
  } finally {
    if (seq) await db.query("DELETE FROM sequences WHERE id=$1", [seq]); // cascades the enrollment
    if (channel) await db.query("DELETE FROM channels WHERE id=$1", [channel]);
    for (const c of contacts) await db.query("DELETE FROM contacts WHERE id=$1", [c]);
    await db.end();
  }
});

test("sequence row actions stay fully on screen on a phone", async ({ page }) => {
  await setPro(page.request);
  const errors = watchConsole(page);
  const db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  const names = ["Onboarding for customers who joined through the spring campaign", "Draftsequencewithonesinglewordthatdoesnotbreakanywhereatall", "Old archived"];
  const ids: string[] = [];
  let channel: string | undefined, contact: string | undefined;
  try {
    const ws = (await db.query("SELECT id FROM workspaces ORDER BY created_at LIMIT 1")).rows[0].id;
    for (const [i, status] of ["active", "draft", "archived"].entries()) {
      ids.push((await db.query(`INSERT INTO sequences (workspace_id,name,status,steps)
        VALUES ($1,$2,$3,'[{"type":"message","content":"hi"}]') RETURNING id`, [ws, names[i], status])).rows[0].id);
    }
    channel = (await db.query(`INSERT INTO channels (workspace_id,platform,platform_id,display_name,token_encrypted,webhook_secret,status)
      VALUES ($1,'facebook','seq-phone-pg','Phone page','x','s','active') RETURNING id`, [ws])).rows[0].id;
    contact = (await db.query("INSERT INTO contacts (workspace_id,display_name) VALUES ($1,'Phone contact') RETURNING id", [ws])).rows[0].id;
    await db.query(`INSERT INTO sequence_enrollments (sequence_id,contact_id,channel_id,status,last_skip_reason)
      VALUES ($1,$2,$3,'completed',$4)`, [ids[0], contact, channel, REASONS[0]]);

    // Buttons outside the viewport or the list box, and any sideways scroll.
    const clipped = () => page.evaluate(() => {
      const wrap = document.querySelector("#sequences-list .table-wrap")!;
      const box = wrap.getBoundingClientRect();
      const out = [...wrap.querySelectorAll("button")].filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width === 0 || r.left < Math.max(0, box.left) || r.right > Math.min(innerWidth, box.right);
      }).map((b) => b.textContent!.trim());
      return { out, list: wrap.scrollWidth - wrap.clientWidth, page: Math.max(0, document.documentElement.scrollWidth - innerWidth) };
    });
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await gotoOk(page, "/sequences");
      expect(await clipped(), `${width}px`).toEqual({ out: [], list: 0, page: 0 });
    }

    const row = page.locator("tr", { hasText: names[0] });
    for (const label of ["Sequence", "Status", "Steps", "Enrolled"]) {
      await expect(row.locator(`td[data-label="${label}"]`)).toBeVisible();
      expect(await row.locator(`td[data-label="${label}"]`).evaluate((td) => getComputedStyle(td, "::before").content)).toBe(`"${label}"`);
    }
    await row.getByRole("button", { name: "Archive" }).click();
    await expect(row.locator(".badge")).toHaveText("archived");
    await expect(row.getByRole("button", { name: "Restore" })).toBeVisible();
    expect(await clipped()).toEqual({ out: [], list: 0, page: 0 });
    expect(errors.errors).toEqual([]);
  } finally {
    if (ids.length) await db.query("DELETE FROM sequences WHERE id = ANY($1)", [ids]);
    if (channel) await db.query("DELETE FROM channels WHERE id=$1", [channel]);
    if (contact) await db.query("DELETE FROM contacts WHERE id=$1", [contact]);
    await db.end();
  }
});
