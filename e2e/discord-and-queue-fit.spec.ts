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
