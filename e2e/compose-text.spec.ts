import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { watchConsole } from "./helpers";

// Nothing is published: the publish button is never clicked and both direct requests are refused.
test("Compose allows a text-only Telegram post and blocks channels without text posts", async ({ page }) => {
  const { errors } = watchConsole(page);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let channelId = "";
  try {
    const { rows: [ws] } = await client.query("select workspace_id from brands where key='e2e-brand' limit 1");
    const { rows: [channel] } = await client.query(
      `insert into channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status, connection_mode, brand_key, publish_target)
       values ($1, 'telegram', 'e2e-tg-text', 'E2E Telegram text', 'x', 'wh', 'active', 'manual_token', 'e2e-brand', '@acme_news') returning id`, [ws.workspace_id]);
    channelId = channel.id;

    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    await expect(page.locator("select[aria-label='Content type']")).toHaveValue("video");
    await page.locator("label.fld").filter({ has: page.locator("select[aria-label='Content type']") }).locator("button.ps-trigger").click();
    await page.getByRole("option", { name: "Text", exact: true }).click();
    const on = page.locator(".target.on");
    while (await on.filter({ hasNotText: "Telegram" }).count()) await on.filter({ hasNotText: "Telegram" }).first().click();
    await page.getByLabel("Title (internal)").fill("Text only");
    await page.getByRole("button", { name: "Publish now", exact: true }).click();

    const submit = page.locator("form.compose-form button[type='submit']");
    const blockers = page.locator("#compose-blockers");
    await expect(blockers).toHaveText("Still needed: Add a caption");
    await page.getByPlaceholder("Write the caption every channel shares…").fill("Hello");
    await expect(submit).toBeEnabled();
    await expect(page.locator("input[x-model='mediaUrl']")).not.toHaveAttribute("required", /.*/);

    await page.locator(".target").filter({ hasText: "Instagram" }).click();
    await expect(submit).toBeDisabled();
    await expect(blockers).toHaveText("Still needed: Turn off Instagram: text-only posts are not supported there");

    const post = (platform: string, baseDescription: string) => page.request.post("/compose", {
      headers: { Origin: new URL(page.url()).origin },
      form: { payload: JSON.stringify({ brand: "e2e-brand", title: "Text only", contentType: "text", mediaUrl: "", baseDescription, posts: [{ platform }], publish: { mode: "now" } }) },
    });
    const unsupported = await post("instagram", "Hello");
    expect(unsupported.status()).toBe(422);
    expect(await unsupported.text()).toContain("Turn off Instagram: text-only posts are not supported there");
    const empty = await post("telegram", " ");
    expect(empty.status()).toBe(422);
    expect(await empty.text()).toContain("Add a caption");
    expect((await client.query("select 1 from content where title='Text only'")).rowCount).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    if (channelId) await client.query("delete from channels where id=$1", [channelId]);
    await client.end();
  }
});
