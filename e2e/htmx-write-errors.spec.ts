import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { setPro } from "./helpers";

// MQA18-B04: a failed htmx write (offline / 5xx) must show a toast, never look saved.
async function addHtmxForm(page: Page) {
  await page.goto("/overview");
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<form id="t-form" hx-post="/e2e-write" hx-swap="none"><button id="t-go" type="submit">go</button></form>');
    (window as unknown as { htmx: { process(el: Element): void } }).htmx.process(document.getElementById("t-form")!);
  });
}

test("offline write shows a 'no connection' toast", async ({ page, context }) => {
  await addHtmxForm(page);
  await context.setOffline(true);
  await page.evaluate(() => (document.getElementById("t-go") as HTMLButtonElement).click());
  await expect(page.locator(".toasts")).toContainText("Not saved — no connection");
  await context.setOffline(false);
});

test("server error on a write shows a toast; one the server already explained does not double up", async ({ page }) => {
  await addHtmxForm(page);
  await page.route("**/e2e-write", (r) => r.fulfill({ status: 500, body: "boom" }));
  await page.evaluate(() => (document.getElementById("t-go") as HTMLButtonElement).click());
  await expect(page.locator(".toasts")).toContainText("Not saved — server error");
  await page.unroute("**/e2e-write");
  await page.route("**/e2e-write", (r) => r.fulfill({ status: 422, headers: { "HX-Trigger": JSON.stringify({ "ps:toast": { tone: "bad", msg: "Server said no" } }) }, body: "" }));
  await page.evaluate(() => (document.getElementById("t-go") as HTMLButtonElement).click());
  await expect(page.locator(".toasts")).toContainText("Server said no");
  await expect(page.locator(".toasts")).not.toContainText("server error");
});

test("with a modal open, its requests report inside it without moving focus; other messages wait until it closes", async ({ page }, testInfo) => {
  await addHtmxForm(page);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<dialog id="t-modal" aria-label="Probe"><form id="t-inner" hx-post="/e2e-inner" hx-swap="none"><button id="t-inner-go" type="submit">inner</button></form></dialog>');
    const dialog = document.getElementById("t-modal") as HTMLDialogElement;
    (window as unknown as { htmx: { process(el: Element): void } }).htmx.process(dialog);
    dialog.showModal();
  });
  const trigger = (tone: string, msg: string) => ({ status: 200, headers: { "HX-Trigger": JSON.stringify({ "ps:toast": { tone, msg } }) }, body: "" });
  const submit = (id: string) => page.evaluate((target) => (document.getElementById(target) as HTMLButtonElement).click(), id);
  const feedback = page.locator("#t-modal .modal-feedback");
  const toasts = page.locator(".toasts");
  await expect(toasts).not.toHaveAttribute("popover");

  await page.route("**/e2e-write", (r) => r.fulfill(trigger("warn", "Outside warning")));
  await submit("t-go");
  await page.unroute("**/e2e-write");
  await page.route("**/e2e-write", (r) => r.fulfill({ status: 500, body: "boom" }));
  await submit("t-go");
  await page.waitForResponse("**/e2e-write");
  await expect(toasts).toHaveText("");
  await expect(feedback).toHaveCount(0);

  await page.route("**/e2e-inner", (r) => r.fulfill(trigger("bad", "Inside error")));
  await submit("t-inner-go");
  await expect(feedback).toHaveText("Inside error");
  await expect(feedback).toHaveAttribute("role", "alert");
  await page.unroute("**/e2e-inner");
  await page.route("**/e2e-inner", (r) => r.fulfill({ status: 500, body: "boom" }));
  await submit("t-inner-go");
  await expect(feedback).toHaveText("Not saved — server error. Try again in a moment.");

  await page.unroute("**/e2e-inner");
  await page.route("**/e2e-inner", (r) => r.fulfill(trigger("ok", "Inside saved")));
  await page.focus("#t-inner-go");
  await submit("t-inner-go");
  await expect(feedback).toHaveText("Inside saved");
  await expect(feedback).toHaveAttribute("role", "status");
  await expect(feedback).toHaveClass(/notice-ok/);
  await expect(page.locator("#t-inner-go")).toBeFocused();
  await expect(toasts).toHaveText("");
  await page.screenshot({ path: testInfo.outputPath("status-in-modal.png"), animations: "disabled" });

  // A modal that closes right after its save hands the confirmation to the page, with the deferred messages.
  await page.evaluate(() => (document.getElementById("t-modal") as HTMLDialogElement).close());
  await expect(feedback).toHaveCount(0);
  await expect(toasts).toContainText("Outside warning");
  await expect(toasts).toContainText("Not saved — server error");
  await expect(toasts).toContainText("Inside saved");
});

// The message must leave the reply box, Send and the conversation header free on a phone.
test("on a phone the no-connection message leaves the header and Send uncovered", async ({ page, context }) => {
  await setPro(page.request);
  const db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  const key = `toast-${crypto.randomUUID()}`;
  let channelId: string | undefined;
  try {
    const { rows: [ws] } = await db.query("SELECT workspace_id AS id FROM workspace_members WHERE user_id = (SELECT id FROM users WHERE email = 'admin@e2e.test')");
    channelId = (await db.query("INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status) VALUES ($1, 'facebook', $2, $2, 'x', 's', 'active') RETURNING id", [ws.id, key])).rows[0].id;
    const contactId = (await db.query("INSERT INTO contacts (workspace_id, display_name) VALUES ($1, 'Toast contact') RETURNING id", [ws.id])).rows[0].id;
    await db.query("INSERT INTO contact_channels (contact_id, channel_id, platform_sender_id) VALUES ($1, $2, $3)", [contactId, channelId, key]);
    const cv = (await db.query("INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, last_message_at, last_inbound_at) VALUES ($1, $2, $3, 'facebook', now(), now()) RETURNING id", [ws.id, channelId, contactId])).rows[0].id;
    for (const [width, height] of [[390, 844], [390, 667], [390, 500], [1440, 900]]) {
      await context.setOffline(false);
      await page.setViewportSize({ width, height });
      await page.goto(`/inbox?open=${cv}`);
      await page.locator("#thread textarea").fill("Reply to send again");
      await context.setOffline(true);
      const send = page.locator("#thread .reply-bar button[type=submit]");
      await send.click();
      const toast = page.locator(".toast");
      await expect(toast).toContainText("Not saved — no connection");
      await page.screenshot({ path: test.info().outputPath(`toast-${width}x${height}.png`), animations: "disabled" });
      const t = (await toast.boundingBox())!;
      if (width > 767) {
        expect([Math.round(width - t.x - t.width), Math.round(height - t.y - t.height)]).toEqual([16, 16]);
        continue;
      }
      const head = (await page.locator("#thread .thread-head").boundingBox())!;
      const box = (await page.locator("#thread textarea").boundingBox())!;
      const button = (await send.boundingBox())!;
      console.log(`rects ${width}x${height}: head ends ${head.y + head.height}, toast ${t.y}-${t.y + t.height}, reply ${box.y}, send ${button.y}`);
      expect(t.y).toBeGreaterThanOrEqual(head.y + head.height);
      expect(t.y + t.height).toBeLessThanOrEqual(Math.min(box.y, button.y));
    }
  } finally {
    await context.setOffline(false);
    if (channelId) await db.query("DELETE FROM channels WHERE id = $1", [channelId]);
    await db.query("DELETE FROM contacts WHERE display_name = 'Toast contact'");
    await db.end();
  }
});
