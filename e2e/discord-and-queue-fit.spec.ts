import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { setPro, gotoOk, watchConsole } from "./helpers";

const WIDTHS = [390, 1440];
const WORD = "a".repeat(3000);
let client: Client;
let workspace: string;
const cleanup: Array<[string, string]> = [];

test.beforeAll(async () => {
  client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  workspace = (await client.query("SELECT workspace_id FROM channels WHERE platform_id='fb_e2e_1'")).rows[0].workspace_id;
});
test.afterAll(async () => {
  for (const [table, id] of cleanup.reverse()) await client.query(`DELETE FROM ${table} WHERE id=$1`, [id]);
  await client.end();
});

async function add(table: string, row: Record<string, unknown>): Promise<string> {
  const keys = Object.keys(row);
  const { rows: [created] } = await client.query(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`, Object.values(row));
  cleanup.push([table, created.id]);
  return created.id;
}
const shot = (page: Page, name: string, fullPage = true) =>
  page.screenshot({ path: `${process.env.SHOTS ?? "test-results"}/${name}.png`, fullPage, animations: "disabled" });
const fits = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
const discord = (status: string) => add("channels", {
  workspace_id: workspace, platform: "discord", platform_id: `fit-${status}-${Date.now()}-${Math.random()}`, display_name: "News",
  token_encrypted: "unused", webhook_secret: "test", status, connection_mode: "manual_token",
});

test("a content page with a very long word keeps the width of the screen", async ({ page }) => {
  await setPro(page.request);
  const content = await add("content", { workspace_id: workspace, title: WORD.slice(0, 200), base_description: WORD, base_hashtags: `#${WORD}`, script: WORD });
  await add("posts", { workspace_id: workspace, content_id: content, platform: "facebook", status: "planned", description: WORD, hashtags: `#${WORD}` });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 844 });
    await gotoOk(page, `/content/${content}`);
    await shot(page, `339-content-${width}`);
    await fits(page);
  }
});

test("an unconfirmed publication offers Retry and Delete post", async ({ page }) => {
  await setPro(page.request);
  const channel = await discord("active");
  const delivery = await add("deliveries", { workspace_id: workspace, channel_id: channel, format: "text", status: "unknown", payload: { format: "text", media: [], caption: "Unconfirmed" }, scheduled_at: new Date(), run_at: new Date(), last_error: "No confirmation from the platform" });
  for (let i = 0; i < 2; i++) await add("posts", { workspace_id: workspace, platform: "discord", status: "needs_attention", delivery_id: delivery });
  const { errors } = watchConsole(page);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 844 });
    await gotoOk(page, "/queue?status=attention");
    await shot(page, `340-list-${width}`);
    if (width > 390) {
      const row = page.locator(`[data-row="${delivery}"]`);
      await expect(row.getByRole("button", { name: "Retry" })).toBeVisible();
      await expect(row.getByRole("button", { name: "Delete post" })).toBeVisible();
      await expect(row.getByRole("button", { name: "Cancel post" })).toHaveCount(0);
    }
    await gotoOk(page, `/queue?open=${delivery}`);
    await shot(page, `340-panel-${width}`);
    await page.locator(".dl-detail").getByRole("button", { name: "Delete post" }).click();
    await expect(page.getByRole("alertdialog")).toContainText("Delete the 2 posts that share this publication");
    await shot(page, `340-delete-dialog-${width}`, false);
    await page.keyboard.press("Escape");
    await gotoOk(page, `/queue?open=${delivery}`);
    await page.locator(".dl-detail").getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("alertdialog")).toContainText("second time");
    await shot(page, `340-retry-dialog-${width}`, false);
    await page.keyboard.press("Escape");
    await gotoOk(page, `/queue/${delivery}`);
    await expect(page.getByRole("button", { name: "Delete post" })).toBeVisible();
    await shot(page, `340-detail-${width}`);
    await fits(page);
  }
  await page.getByRole("button", { name: "Delete post" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete post" }).click();
  await expect(page.locator("#post-detail-head .badge")).toHaveText("canceled");
  expect((await client.query("SELECT 1 FROM posts WHERE delivery_id=$1", [delivery])).rowCount).toBe(0);
  expect(errors).toEqual([]);
});

test("a wrong Discord webhook address is reported in view, next to the field", async ({ page }) => {
  await setPro(page.request);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 844 });
    await gotoOk(page, "/channels");
    const tile = page.locator("button.ct-tile", { hasText: "Discord" });
    if (!(await tile.isVisible())) await page.getByRole("button", { name: /connect/i }).first().click();
    await tile.click();
    await page.getByLabel("Webhook URL").fill("https://example.com/not-a-webhook");
    await page.getByRole("button", { name: "Connect Discord" }).click();
    const alert = page.getByRole("alert").filter({ hasText: /webhook/i });
    await expect(alert).toBeVisible();
    await shot(page, `342-connect-${width}`, false);
    await expect(alert).toBeInViewport({ ratio: 1 });
    const [field, message, button] = await Promise.all([page.getByLabel("Webhook URL"), alert, page.getByRole("button", { name: "Connect Discord" })].map((l) => l.boundingBox()));
    expect(message!.y).toBeGreaterThanOrEqual(field!.y);
    expect(message!.y).toBeLessThan(button!.y);
  }
});

test("a Discord channel that needs reauth leads to the form from the top", async ({ page }) => {
  await setPro(page.request);
  const channel = await discord("needs_reauth");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 844 });
    await gotoOk(page, `/channels/${channel}`);
    await expect(page.getByText("AI-drafted replies")).toHaveCount(0);
    await expect(page.getByText("New Webhook")).toBeVisible();
    await shot(page, `343-channel-${width}`);
    const reconnect = page.locator("#ch-detail-head").getByRole("link", { name: "Reconnect" });
    await expect(reconnect).toBeInViewport();
    await reconnect.click();
    await expect(page.getByLabel("Webhook URL")).toBeInViewport();
    await shot(page, `343-form-${width}`, false);
  }
});
