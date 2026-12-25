import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { gotoOk, setPro, watchConsole } from "./helpers";

// The open conversation's 5 s refresh also keeps "Needs reply" current, without disturbing the reader.
for (const width of [1440, 390]) {
  test(`Needs reply follows the open conversation at ${width}px`, async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height: 700 });
    await setPro(page.request);
    const client = new Client({ connectionString: E2E_DATABASE_URL });
    await client.connect();
    const key = `needs-reply-${width}`;
    let channelId: string | undefined;
    try {
      const { rows: [ws] } = await client.query<{ id: string }>("SELECT id FROM workspaces ORDER BY created_at LIMIT 1");
      const { rows: [ch] } = await client.query<{ id: string }>(
        `INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status)
         VALUES ($1, 'facebook', $2, $2, 'x', 's', 'active') RETURNING id`, [ws.id, key]);
      channelId = ch.id;
      const { rows: [ct] } = await client.query<{ id: string }>("INSERT INTO contacts (workspace_id, display_name) VALUES ($1, $2) RETURNING id", [ws.id, key]);
      await client.query("INSERT INTO contact_channels (contact_id, channel_id, platform_sender_id) VALUES ($1, $2, $3)", [ct.id, channelId, key]);
      const { rows: [cv] } = await client.query<{ id: string }>(
        `INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, last_message_at, last_inbound_at, needs_manual_reply)
         VALUES ($1, $2, $3, 'facebook', now(), now(), true) RETURNING id`, [ws.id, channelId, ct.id]);
      for (let i = 0; i < 30; i++) {
        await client.query(
          `INSERT INTO messages (conversation_id, direction, platform_message_id, text, created_at)
           VALUES ($1, 'inbound', $2, $3, now() - ($4 || ' minutes')::interval)`, [cv.id, `${key}-${i}`, `Message ${i}`, String(60 - i)]);
      }
      const flag = (needs: boolean) => client.query("UPDATE conversations SET needs_manual_reply = $2 WHERE id = $1", [cv.id, needs]);
      const { errors } = watchConsole(page);
      await gotoOk(page, `/inbox?open=${cv.id}`);
      const header = page.locator(".th-controls .badge", { hasText: "Needs reply" });
      const row = page.locator(`.conv-item[data-row="${cv.id}"] .conv-flag`);
      const msgs = page.locator("#thread-msgs");
      await expect(msgs).toContainText("Message 29");
      await expect(header).toBeVisible();
      await expect(row).toHaveCount(1);
      const box = page.locator("#thread textarea");
      await box.fill("unsent words");
      await msgs.evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
      const url = page.url();

      await flag(false);
      await expect(header).toHaveCount(0, { timeout: 8_000 });
      await expect(row).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`cleared-${width}.png`) });
      await flag(true);
      await expect(header).toBeVisible({ timeout: 8_000 });
      await expect(row).toHaveCount(1);
      await page.screenshot({ path: testInfo.outputPath(`back-${width}.png`) });
      await expect(box).toHaveValue("unsent words");
      expect(await msgs.evaluate((el) => el.scrollTop)).toBeLessThan(4);
      expect(page.url()).toBe(url);

      // The open conversation may be missing from the list (search, filter): the refresh still works.
      await page.locator(`.conv-item[data-row="${cv.id}"]`).evaluate((el) => el.remove());
      await flag(false);
      await expect(header).toHaveCount(0, { timeout: 8_000 });
      expect(errors, errors.join("\n")).toEqual([]);
    } finally {
      if (channelId) await client.query("DELETE FROM channels WHERE id = $1", [channelId]);
      await client.end();
    }
  });
}
