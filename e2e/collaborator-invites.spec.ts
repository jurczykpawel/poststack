import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { watchConsole } from "./helpers";

const SHOTS = process.env.IG_SHOTS_DIR;
const WAITING = "Waiting for @friend.one";
const ACCEPTED = "Accepted by @friend.two";
const IN_APP = "@a_rather_long_collaborator_login: check and accept the invitation in the Instagram app (automatic acceptance does not work with an Instagram Login connection).";

async function check(page: Page, name: string): Promise<void> {
  for (const text of [WAITING, ACCEPTED, IN_APP]) await expect(page.getByText(text, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

test("collaboration invitations are shown with the post in Queue and Content", async ({ page }) => {
  const db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  let contentId = "";
  let deliveryId = "";
  try {
    const { rows: [ch] } = await db.query(`select c.id, c.workspace_id from channels c join brands b on b.workspace_id = c.workspace_id and b.key = c.brand_key
      where b.key = 'e2e-brand' and c.platform = 'instagram' limit 1`);
    ({ rows: [{ id: deliveryId }] } = await db.query(
      `insert into deliveries (workspace_id, channel_id, format, status, payload, scheduled_at, sent_at, provider_handle)
       values ($1, $2, 'reel', 'sent', '{"format":"reel","caption":"Made together","media":[]}', now(), now(), '900') returning id`, [ch.workspace_id, ch.id]));
    ({ rows: [{ id: contentId }] } = await db.query("insert into content (workspace_id, title, profile) values ($1, 'IG together', 'e2e-brand') returning id", [ch.workspace_id]));
    await db.query("insert into posts (workspace_id, content_id, delivery_id, platform, status, description) values ($1, $2, $3, 'instagram', 'published', 'Made together')",
      [ch.workspace_id, contentId, deliveryId]);
    for (const [login, status] of [["friend.one", "pending"], ["friend.two", "accepted"], ["a_rather_long_collaborator_login", "unknown"]]) {
      await db.query("insert into post_collaborators (workspace_id, delivery_id, login, status) values ($1, $2, $3, $4)", [ch.workspace_id, deliveryId, login, status]);
    }
    const { errors } = watchConsole(page);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/queue?open=${deliveryId}`);
      await check(page, `queue-panel-${width}`);
      await page.goto(`/queue/${deliveryId}`);
      await check(page, `queue-post-${width}`);
      await page.goto(`/content/${contentId}`);
      await check(page, `content-${width}`);
    }
    expect(errors).toEqual([]);
  } finally {
    await db.query("delete from posts where content_id = $1", [contentId || null]);
    await db.query("delete from content where id = $1", [contentId || null]);
    await db.query("delete from deliveries where id = $1", [deliveryId || null]);
    await db.end();
  }
});
