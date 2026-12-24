import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { gotoOk, setFree, setPro, watchConsole } from "./helpers";

// G30: a Meta DM past the 24h window cannot be answered by hand (Human Agent is not approved by default).
for (const [label, hoursAgo, closed] of [["closed", 30, true], ["open", 2, false]] as const) {
  test(`Inbox reply box is ${closed ? "disabled with the reason" : "usable"} when the 24h window is ${label}`, async ({ page }) => {
    await setPro(page.request);
    const client = new Client({ connectionString: E2E_DATABASE_URL });
    await client.connect();
    let channelId: string | undefined;
    try {
      const { rows: [ws] } = await client.query<{ id: string }>("SELECT id FROM workspaces ORDER BY created_at LIMIT 1");
      const { rows: [ch] } = await client.query<{ id: string }>(
        `INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status)
         VALUES ($1, 'instagram', $2, $2, 'x', 's', 'active') RETURNING id`, [ws.id, `win-${label}`]);
      channelId = ch.id;
      const { rows: [ct] } = await client.query<{ id: string }>(
        "INSERT INTO contacts (workspace_id, display_name) VALUES ($1, $2) RETURNING id", [ws.id, `Window ${label}`]);
      await client.query("INSERT INTO contact_channels (contact_id, channel_id, platform_sender_id) VALUES ($1, $2, $3)", [ct.id, channelId, `win-${label}`]);
      const { rows: [cv] } = await client.query<{ id: string }>(
        `INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, last_message_at, last_inbound_at)
         VALUES ($1, $2, $3, 'instagram', now(), now() - ($4 || ' hours')::interval) RETURNING id`, [ws.id, channelId, ct.id, String(hoursAgo)]);
      await client.query(
        `INSERT INTO messages (conversation_id, direction, platform_message_id, text, created_at)
         VALUES ($1, 'inbound', $2, 'Hello there', now() - ($3 || ' hours')::interval)`, [cv.id, `win-${label}-1`, String(hoursAgo)]);
      await gotoOk(page, `/inbox?open=${cv.id}`);
      await expect(page.locator("#thread-msgs")).toContainText("Hello there");
      const send = page.getByRole("button", { name: "Send", exact: true });
      if (closed) {
        await expect(page.locator(".reply-bar textarea")).toBeDisabled();
        await expect(send).toBeDisabled();
        await expect(page.locator("#thread")).toContainText(/24h reply window closed/i);
        await expect(page.locator("#thread")).not.toContainText(/human-agent/i);
      } else {
        await expect(page.locator(".reply-bar textarea")).toBeEnabled();
        await expect(send).toBeEnabled();
      }
    } finally {
      if (channelId) await client.query("DELETE FROM channels WHERE id = $1", [channelId]);
      await client.end();
    }
  });
}

test("free plan on a phone: thread controls are locked and the reply hint is fully visible", async ({ page }) => {
  await setFree(page.request);
  const errors = watchConsole(page);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let channelId: string | undefined, contactId: string | undefined;
  try {
    const { rows: [ws] } = await client.query<{ id: string }>("SELECT id FROM workspaces ORDER BY created_at LIMIT 1");
    channelId = (await client.query(
      `INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status)
       VALUES ($1, 'facebook', 'free-thread', 'Free page', 'x', 's', 'active') RETURNING id`, [ws.id])).rows[0].id;
    contactId = (await client.query("INSERT INTO contacts (workspace_id, display_name) VALUES ($1, 'Free person') RETURNING id", [ws.id])).rows[0].id;
    const { rows: [cv] } = await client.query<{ id: string }>(
      "INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, last_message_at) VALUES ($1, $2, $3, 'facebook', now()) RETURNING id", [ws.id, channelId, contactId]);
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoOk(page, `/inbox?open=${cv.id}`);
    const done = page.getByRole("button", { name: "Done" });
    const toggle = page.getByRole("checkbox", { name: "Auto-replies on" });
    await expect(done).toBeDisabled();
    await expect(toggle).toBeDisabled();
    await expect(page.locator(".thread-head").getByRole("link", { name: /^PRO: upgrade to/ })).toHaveCount(2);
    const writes: string[] = [];
    page.on("request", (r) => { if (r.method() !== "GET") writes.push(r.url()); });
    await done.click({ force: true });
    await toggle.click({ force: true });
    await page.locator(".pause-row span").click({ force: true });
    await expect(toggle).toBeChecked();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      // A placeholder does not grow scrollHeight, so measure the same text as a value.
      const hidden = await page.locator(".reply-locked textarea").evaluate((el: HTMLTextAreaElement) => {
        el.value = el.placeholder;
        const over = el.scrollHeight - el.clientHeight;
        el.value = "";
        return over;
      });
      expect(hidden, `${width}px`).toBeLessThanOrEqual(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${width}px`).toBeLessThanOrEqual(0);
    }
    expect(writes).toEqual([]);
    expect(errors.errors).toEqual([]);
  } finally {
    if (channelId) await client.query("DELETE FROM channels WHERE id = $1", [channelId]);
    if (contactId) await client.query("DELETE FROM contacts WHERE id = $1", [contactId]);
    await client.end();
    await setPro(page.request);
  }
});

test("webhook subscription actions stay fully on screen on a phone", async ({ page }) => {
  await setPro(page.request);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let channelId: string | undefined;
  try {
    const { rows: [ws] } = await client.query<{ id: string }>("SELECT id FROM workspaces ORDER BY created_at LIMIT 1");
    // An unreadable token: the row reports every field missing and offers Fix, with no Graph call.
    channelId = (await client.query(
      `INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status)
       VALUES ($1, 'facebook', 'subs-phone', 'Subscriptions phone page', 'x', 's', 'active') RETURNING id`, [ws.id])).rows[0].id;
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoOk(page, "/webhooks#subscriptions");
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      const panel = page.locator("#wh-subs").first(); // the loader wraps the panel in the same id
      await expect(panel.locator("tr", { hasText: "Subscriptions phone page" })).toBeVisible();
      expect(await panel.evaluate((el) => [...el.querySelectorAll("button")].filter((b) => {
        const r = b.getBoundingClientRect();
        const box = el.querySelector(".table-wrap")!.getBoundingClientRect();
        return r.width === 0 || r.left < box.left || r.right > Math.min(innerWidth, box.right);
      }).map((b) => b.textContent)), `${width}px`).toEqual([]);
    }
  } finally {
    if (channelId) await client.query("DELETE FROM channels WHERE id = $1", [channelId]);
    await client.end();
  }
});
