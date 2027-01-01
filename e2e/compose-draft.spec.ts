import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { setFree, setPro, watchConsole } from "./helpers";

// Nothing is published: the draft stays a draft and only "Create & open" is clicked.
test("a draft saved without a channel shows its caption and is continued in Compose", async ({ page }) => {
  const { errors } = watchConsole(page);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    await setPro(page.request); // a second brand is locked on the free plan
    const { rows: [ws] } = await client.query("select workspace_id from brands where key='e2e-brand' limit 1");
    await client.query("insert into brands (workspace_id, key, name) values ($1, 'e2e-draft', 'E2E Draft brand')", [ws.workspace_id]);

    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Draft brand", exact: true }).click();
    await page.getByLabel("Title (internal)").fill("Draft without a channel");
    await page.getByPlaceholder("Write the caption every channel shares…").fill("First line\nSecond line");
    await page.locator("form.compose-form button[type='submit']").click();

    await expect(page).toHaveURL(/\/content\/[0-9a-f-]{36}$/);
    const contentUrl = page.url();
    await expect(page.getByText("First line")).toHaveText("First line\nSecond line", { useInnerText: true });

    await client.query(
      `insert into channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status, connection_mode, brand_key)
       values ($1, 'instagram', 'e2e-ig-draft', 'E2E draft IG', 'x', 'wh', 'active', 'manual_token', 'e2e-draft')`, [ws.workspace_id]);
    await page.getByRole("link", { name: "Continue in Compose" }).click();
    await expect(page.getByLabel("Title (internal)")).toHaveValue("Draft without a channel");
    await expect(page.getByPlaceholder("Write the caption every channel shares…")).toHaveValue("First line\nSecond line");
    const caption = page.getByPlaceholder("Write the caption every channel shares…");
    await caption.fill("Local changes");
    await page.goto("/settings/license");
    await page.goBack();
    await expect(caption).toHaveValue("Local changes");
    await page.goto(contentUrl);
    await page.getByRole("link", { name: "Continue in Compose" }).click();
    await expect(caption).toHaveValue("First line\nSecond line");
    await expect(page.locator(".target.on")).toContainText("Instagram");
    await page.locator("form.compose-form button[type='submit']").click();

    await expect(page).toHaveURL(contentUrl);
    await expect(page.getByRole("link", { name: "Continue in Compose" })).toHaveCount(0);
    expect((await client.query("select 1 from content where title='Draft without a channel'")).rowCount).toBe(1);
    expect((await client.query("select 1 from posts where content_id=$1", [contentUrl.split("/").pop()])).rowCount).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await setFree(page.request);
    await client.query("delete from content where title='Draft without a channel'");
    await client.query("delete from channels where platform_id='e2e-ig-draft'");
    await client.query("delete from brands where key='e2e-draft'");
    await client.end();
  }
});

test("a continued text draft turns on only the channels that take text posts", async ({ page }) => {
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    const { rows: [ws] } = await client.query("select workspace_id from brands where key='e2e-brand' limit 1");
    await client.query(
      `insert into channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status, connection_mode, brand_key, publish_target)
       values ($1, 'telegram', 'e2e-tg-draft', 'E2E draft Telegram', 'x', 'wh', 'active', 'manual_token', 'e2e-brand', '@acme_news')`, [ws.workspace_id]);
    const { rows: [draft] } = await client.query(
      `insert into content (workspace_id, title, content_type, profile, base_description, status)
       values ($1, 'Text draft to continue', 'text', 'e2e-brand', 'Hello', 'draft') returning id`, [ws.workspace_id]);

    await page.goto(`/compose?draft=${draft.id}`);
    await expect(page.locator(".target").filter({ hasText: "Instagram" })).toBeVisible();
    await expect(page.locator(".target.on")).toHaveCount(2);
    await expect(page.locator(".target.on")).toContainText(["Facebook", "Telegram"]);
    await expect(page.locator("form.compose-form button[type='submit']")).toBeEnabled();
  } finally {
    await client.query("delete from content where title='Text draft to continue'");
    await client.query("delete from channels where platform_id='e2e-tg-draft'");
    await client.end();
  }
});
