import { test, expect, type Page } from "@playwright/test";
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

async function withOpenThread(page: Page, slug: string, run: () => Promise<void>, rejected = false) {
  await setPro(page.request);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let channelId: string | undefined;
  try {
    const { rows: [ws] } = await client.query<{ id: string }>("SELECT id FROM workspaces ORDER BY created_at LIMIT 1");
    channelId = (await client.query(
      `INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status)
       VALUES ($1, 'instagram', $2, $2, 'x', 's', 'active') RETURNING id`, [ws.id, slug])).rows[0].id;
    const { rows: [ct] } = await client.query<{ id: string }>("INSERT INTO contacts (workspace_id, display_name) VALUES ($1, $2) RETURNING id", [ws.id, slug]);
    if (!rejected) await client.query("INSERT INTO contact_channels (contact_id, channel_id, platform_sender_id) VALUES ($1, $2, $3)", [ct.id, channelId, slug]);
    const { rows: [cv] } = await client.query<{ id: string }>(
      `INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'instagram', now(), now()) RETURNING id`, [ws.id, channelId, ct.id]);
    await client.query("INSERT INTO messages (conversation_id, direction, platform_message_id, text) VALUES ($1, 'inbound', $2, 'Hello there')", [cv.id, slug]);
    await gotoOk(page, `/inbox?open=${cv.id}`);
    await expect(page.locator("#thread-msgs")).toContainText("Hello there");
    await run();
  } finally {
    if (channelId) await client.query("DELETE FROM channels WHERE id = $1", [channelId]);
    await client.end();
  }
}

/** Hold the reply request for 2.5 s; returns the number of requests seen so far. */
async function slowReply(page: Page, status?: number) {
  let sent = 0;
  await page.route("**/inbox/*/reply", async (route) => {
    sent++;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await (status ? route.fulfill({ status, body: "failed" }) : route.continue());
  });
  return () => sent;
}

const replyBox = (page: Page) => page.getByRole("textbox", { name: "Reply text" });
const submit = (page: Page) => page.locator(".reply-bar button[type=submit]");
const replied = (page: Page) => page.waitForResponse((r) => r.url().endsWith("/reply"));

test("Inbox reply: a slow send shows Sending..., sends once and returns focus to the box", async ({ page }) => {
  await withOpenThread(page, "reply-slow", async () => {
    const sent = await slowReply(page);
    await replyBox(page).fill("On my way");
    await page.keyboard.press("Tab");
    await expect(submit(page)).toBeFocused();
    const done = replied(page);
    await page.keyboard.press("Enter");
    await expect(submit(page)).toBeDisabled();
    await expect(submit(page)).toHaveText("Sending...", { useInnerText: true });
    await page.keyboard.press("Enter");
    await done;
    await expect(replyBox(page)).toHaveValue("");
    await expect(replyBox(page)).toBeFocused();
    await expect(submit(page)).toHaveText("Send", { useInnerText: true });
    await expect(submit(page)).toBeEnabled();
    expect(sent()).toBe(1);
  });
});

test("Inbox reply: a server error brings Send back and keeps the text", async ({ page }) => {
  await withOpenThread(page, "reply-error", async () => {
    await slowReply(page, 500);
    await replyBox(page).fill("Keep me");
    const done = replied(page);
    await submit(page).click();
    await expect(submit(page)).toBeDisabled();
    await done;
    await expect(submit(page)).toBeEnabled();
    await expect(submit(page)).toHaveText("Send", { useInnerText: true });
    await expect(replyBox(page)).toHaveValue("Keep me");
    await expect(replyBox(page)).toBeFocused();
  });
});

test("Inbox reply: focus stays where the user moved it during a send", async ({ page }) => {
  await withOpenThread(page, "reply-moved", async () => {
    await slowReply(page);
    await replyBox(page).fill("Later");
    const done = replied(page);
    await submit(page).click();
    const elsewhere = page.getByRole("button", { name: "Toggle light or dark theme" });
    await elsewhere.focus();
    await done;
    await expect(replyBox(page)).toHaveValue("");
    await expect(elsewhere).toBeFocused();
  });
});

for (const outcome of ["sent", "rejected", "rejected unchanged"]) {
  test(`Inbox reply in flight: ${outcome}`, async ({ page }) => {
    const rejected = outcome !== "sent";
    const edited = outcome !== "rejected unchanged";
    await withOpenThread(page, `typing-${outcome}`, async () => {
      const sent = await slowReply(page);
      const box = replyBox(page);
      await box.fill("First <reply>");
      const done = replied(page);
      await submit(page).dblclick();
      if (edited) {
        await box.fill("Next reply");
        await box.press("Home");
        await box.press("ArrowRight");
      }
      await done;
      const error = page.locator("#reply-error");
      const messages = page.locator("#thread-msgs");
      if (rejected) await expect(error).toBeVisible();
      else await expect(messages).toContainText("First <reply>");
      await expect(box).toHaveValue(edited ? "Next reply" : "First <reply>");
      expect(sent()).toBe(1);
      if (!edited) return;
      await expect(box).toBeFocused();
      expect(await box.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(1);
      if (rejected) {
        await expect(error).toContainText("First <reply>");
      } else {
        await submit(page).click();
        await expect(messages.getByText("Next reply", { exact: true })).toHaveCount(1);
        await expect(box).toHaveValue("");
        expect(sent()).toBe(2);
      }
    }, rejected);
  });
}

for (const rejected of [false, true]) {
  test(`Inbox reply in flight: another conversation keeps its draft (${rejected ? "rejected" : "sent"})`, async ({ page }) => {
    await withOpenThread(page, "other-thread", async () => {
      await withOpenThread(page, "sending-thread", async () => {
        await slowReply(page);
        await replyBox(page).fill("First <reply>");
        const done = replied(page);
        await submit(page).click();
        await page.locator(".conv-item").filter({ hasText: "other-thread" }).click();
        await expect(page.locator("#thread")).toContainText("other-thread");
        await replyBox(page).fill("Other draft");
        await done;
        await page.waitForLoadState("networkidle");
        await expect(replyBox(page)).toHaveValue("Other draft");
        const failure = page.locator("#thread > .notice-err");
        if (rejected) await expect(failure).toContainText("Unsent reply to sending-thread: First <reply>");
        else await expect(failure).toHaveCount(0);
      }, rejected);
    });
  });
}

test("Inbox reply in flight: a composer that locks keeps both texts readable", async ({ page }) => {
  await withOpenThread(page, "locks-in-flight", async () => {
    await slowReply(page);
    await replyBox(page).fill("First reply");
    const done = replied(page);
    await submit(page).click();
    await replyBox(page).fill("Next reply");
    const client = new Client({ connectionString: E2E_DATABASE_URL });
    await client.connect();
    try {
      await client.query("UPDATE channels SET deleted_at = now() WHERE platform_id = 'locks-in-flight'");
    } finally {
      await client.end();
    }
    await done;
    const box = page.locator(".reply-locked textarea");
    await expect(box).toHaveValue("First reply\n\nNext reply");
    await expect(box).toBeEnabled();
    await expect(box).toHaveAttribute("readonly", "");
  });
});

test.describe("local times", () => {
  test.use({ timezoneId: "Europe/Warsaw" });
  test("Inbox thread refreshes never show a UTC time", async ({ page }) => {
    await withOpenThread(page, "reply-times", async () => {
      await page.evaluate(() => {
        const w = window as unknown as { utcSeen: string[] };
        w.utcSeen = [];
        const thread = document.getElementById("thread-msgs")!;
        new MutationObserver(() => { if (thread.textContent!.includes("UTC")) w.utcSeen.push(thread.textContent!); })
          .observe(thread, { childList: true, subtree: true, characterData: true });
      });
      for (let i = 0; i < 2; i++) await page.waitForResponse((r) => r.url().endsWith("/messages"));
      await expect(page.locator("#thread-msgs time")).toHaveText(/^\d{2}:\d{2}$/);
      expect(await page.evaluate(() => (window as unknown as { utcSeen: string[] }).utcSeen)).toEqual([]);
    });
  });
});
