import { test, expect, type Page } from "@playwright/test";
import { truncateSync, writeFileSync } from "node:fs";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { setPro } from "./helpers";

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

async function sql(query: string) {
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try { return (await client.query(query)).rows; } finally { await client.end(); }
}

test.beforeAll(() => sql(`INSERT INTO channels (workspace_id, platform, platform_id, display_name, brand_key, token_encrypted, webhook_secret)
  SELECT workspace_id, 'linkedin', 'e2e-li', 'E2E LinkedIn', 'e2e-brand', 'x', 'w' FROM brands WHERE key = 'e2e-brand'`));
test.afterAll(() => sql("DELETE FROM channels WHERE platform_id = 'e2e-li'"));

for (const width of [1440, 390]) {
  test(`Compose schedules a PDF document and shows its name (${width}px)`, async ({ page }, testInfo) => {
    const name = `Quarterly plan ${width}.pdf`;
    const shot = (step: string) => page.screenshot({ path: `${process.env.E2E_SHOTS ?? testInfo.outputDir}/${step}-${width}.png`, fullPage: true });
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(e.message));
    await setPro(page.request);
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    await page.getByRole("button", { name: "Add media", exact: true }).click();
    await page.getByLabel("Upload media").setInputFiles({ name, mimeType: "application/pdf", buffer: Buffer.concat([PDF, Buffer.from(`%${width}\n`)]) });
    await expect(page.getByLabel("Title (document title on LinkedIn)")).toHaveValue(`Quarterly plan ${width}`);
    await expect(page.getByRole("button", { name: "Content type", exact: true })).toContainText("Document (PDF)");
    await expect(page.locator(".pv-media [data-document]")).toBeVisible();
    await page.getByRole("button", { name: "Schedule", exact: true }).click();
    await page.locator('input[type="datetime-local"]').fill("2030-01-15T14:30");
    await expect(page.locator("#compose-blockers")).toContainText("A PDF works only on LinkedIn. Turn off");
    const tiktok = page.getByRole("region", { name: "TikTok publishing" });
    await expect(tiktok.getByText("TikTok does not take documents.")).toBeVisible();
    await expect(tiktok.locator("video")).toBeHidden();
    await shot("compose-blocked");
    for (const other of ["Instagram", "Facebook", "TikTok"]) await page.locator(".target").filter({ hasText: other }).click();
    await expect(page.locator("#compose-blockers")).toBeHidden();
    await page.getByRole("button", { name: "Add media", exact: true }).click(); // the panel closes after an upload
    await page.getByRole("button", { name: "Media library", exact: true }).click();
    await expect(page.locator("[data-library-media]").filter({ hasText: name })).toBeVisible();
    await shot("compose-library");
    await page.locator(".compose-pubbar button[type=submit]").click();
    await expect(page).toHaveURL(/\/content\/[0-9a-f-]+$/);
    await expect(page.locator(".post-card [data-document]")).toContainText(name);
    await shot("content-card");
    const [row] = await sql(`SELECT p.delivery_id FROM posts p WHERE p.content_id = '${new URL(page.url()).pathname.split("/").pop()}'`);
    await page.goto(`/queue/${row!.delivery_id}`);
    await expect(page.locator(".media-item [data-document]")).toContainText(name);
    await shot("queue-detail");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    expect(errors).toEqual([]);
  });
}

const openCompose = async (page: Page) => {
  await setPro(page.request);
  await page.goto("/compose");
  await page.getByRole("button", { name: "Brand", exact: true }).click();
  await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
  await page.getByRole("button", { name: "Add media", exact: true }).click();
};
const png = { name: "a.png", mimeType: "image/png", buffer: Buffer.alloc(3 * 1024 * 1024) };

test("a PDF over the limit is refused before the upload starts", async ({ page }, testInfo) => {
  let uploads = 0;
  await page.route("**/api/v1/media?*", (route) => { uploads++; return route.abort(); });
  await openCompose(page);
  const big = testInfo.outputPath("big.pdf");
  writeFileSync(big, PDF);
  truncateSync(big, 101 * 1024 * 1024);
  await page.getByLabel("Upload media").setInputFiles(big);
  await expect(page.getByText("A PDF can be up to 100 MB. This one has 101 MB.")).toBeVisible();
  await expect(page.locator("#compose-blockers")).not.toContainText("Wait for the media upload");
  expect(uploads).toBe(0);
});

test("an upload a proxy refuses or lets hang ends with a message", async ({ page }) => {
  await page.clock.install();
  await openCompose(page);
  const field = page.getByLabel("Upload media");
  const message = page.getByText("The upload was stopped before it reached PostStack (3 MB).");
  await page.route("**/api/v1/media?*", (route) => route.fulfill({ status: 413, contentType: "text/html", body: "<h1>413</h1>" }));
  await field.setInputFiles(png);
  await expect(message).toBeVisible();
  await page.unroute("**/api/v1/media?*");
  await page.route("**/api/v1/media?*", () => {});
  await field.setInputFiles(png);
  await expect(page.locator("#compose-blockers")).toContainText("Wait for the media upload to finish");
  await expect(message).toBeHidden();
  await page.clock.fastForward(31_000);
  await expect(message).toBeVisible();
  await expect(page.locator("#compose-blockers")).not.toContainText("Wait for the media upload");
});

test("Automations are shown only for channels that have them", async ({ page }) => {
  await openCompose(page);
  const heading = page.getByRole("heading", { name: "Automations" });
  await expect(heading).toBeVisible();
  for (const other of ["Instagram", "Facebook", "TikTok"]) await page.locator(".target").filter({ hasText: other }).click();
  await expect(page.locator(".target").filter({ hasText: "LinkedIn" })).toBeVisible();
  await expect(heading).toBeHidden();
});
