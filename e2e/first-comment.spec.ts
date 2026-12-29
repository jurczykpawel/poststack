import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { expectSharedFieldStyle, setPro, watchConsole } from "./helpers";

test("Threads offers to allow comments until the permission is there", async ({ page }, testInfo) => {
  await setPro(page.request);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let id = "";
  try {
    const { rows: [ws] } = await client.query("select workspace_id from brands where key='e2e-brand' limit 1");
    ({ rows: [{ id }] } = await client.query(
      `insert into channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status, connection_mode, brand_key, metadata)
       values ($1, 'threads', 'e2e-fc-threads', 'threads', 'x', 'wh', 'active', 'oauth', 'e2e-brand', $2) returning id`,
      [ws.workspace_id, { granted_scopes: ["threads_basic", "threads_content_publish"] }]));
    const { errors } = watchConsole(page);
    for (const width of [1440, 390]) {
      await client.query("update channels set metadata = $2 where id = $1", [id, { granted_scopes: ["threads_basic", "threads_content_publish"] }]);
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/channels/${id}`);
      const panel = page.locator("#first-comment-panel");
      await expect(panel).toContainText("Up to 500 characters.");
      await expect(panel.getByRole("link", { name: "Allow comments on Threads" })).toHaveAttribute("href", "/api/oauth/connect/threads?comments=1");
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`threads-before-${width}.png`) });

      await client.query("update channels set metadata = $2 where id = $1", [id, { granted_scopes: ["threads_manage_replies"] }]);
      await page.reload();
      await expect(panel).toContainText("Up to 500 characters.");
      await expect(panel.getByRole("link", { name: "Allow comments on Threads" })).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Reconnect" }).first()).toHaveAttribute("href", "/api/oauth/connect/threads?comments=1");
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`threads-after-${width}.png`) });

      await page.goto("/compose");
      await page.getByRole("button", { name: "Brand", exact: true }).click();
      await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
      const threads = page.locator("details.auto").filter({ has: page.locator(".auto-t", { hasText: /^Threads/ }) });
      await threads.locator("summary").click();
      await threads.getByRole("textbox", { name: /First comment/ }).fill("a".repeat(505));
      await expect(threads.locator(".compose-counter")).toHaveText("505 / 500");
      await threads.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`threads-compose-${width}.png`) });
    }
    expect(errors).toEqual([]);
  } finally {
    await client.query("delete from channels where id=$1", [id]);
    await client.end();
  }
});

// Nothing is published: the publish button is never clicked.
test("first comment is offered for X with its limit and cost note, not for LinkedIn", async ({ page }, testInfo) => {
  await setPro(page.request);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  const ids: Record<string, string> = {};
  try {
    const { rows: [ws] } = await client.query("select workspace_id from brands where key='e2e-brand' limit 1");
    for (const platform of ["twitter", "linkedin"]) {
      const { rows: [channel] } = await client.query(
        `insert into channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status, connection_mode, brand_key)
         values ($1, $2, $3, $3, 'x', 'wh', 'active', 'oauth', 'e2e-brand') returning id`, [ws.workspace_id, platform, `e2e-fc-${platform}`]);
      ids[platform] = channel.id;
    }
    const { errors } = watchConsole(page);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/compose");
      await page.getByRole("button", { name: "Brand", exact: true }).click();
      await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
      const automation = (name: RegExp) => page.locator("details.auto").filter({ has: page.locator(".auto-t", { hasText: name }) });
      const x = automation(/^X/);
      await x.locator("summary").click();
      const field = x.getByRole("textbox", { name: /First comment/ });
      await expect(x).toContainText("X charges the app owner for every comment, and more when it contains a link.");
      await expect(field).toHaveAttribute("placeholder", /Full guide/);
      await field.fill("a".repeat(285));
      await expect(x.locator(".compose-counter")).toHaveText("285 / 280");
      await page.getByRole("button", { name: "Publish now", exact: true }).click();
      await expect(page.locator("#compose-blockers")).toContainText("first comment by 5 characters");
      await expect(automation(/LinkedIn/).getByText("First comment")).toHaveCount(0);
      await x.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`compose-${width}.png`), fullPage: true });

      await page.goto(`/channels/${ids.twitter}`);
      const panel = page.locator("#first-comment-panel");
      await expect(panel).toContainText("Up to 280 characters.");
      await expect(panel).toContainText("X charges the app owner");
      await expectSharedFieldStyle(panel.getByLabel("Default first comment"));
      await expect(panel.getByLabel("Default first comment")).toHaveCSS("resize", "vertical");
      await panel.getByLabel("Default first comment").fill("b".repeat(283));
      await panel.getByRole("button", { name: "Save first comment" }).click();
      await expect(page.getByText("shorten it by 3 characters")).toBeVisible();
      await expect(panel.getByLabel("Default first comment")).toHaveValue("b".repeat(283));
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`channel-${width}.png`) });

      await page.goto(`/channels/${ids.linkedin}`);
      await expect(page.locator("#ch-detail-head")).toBeVisible();
      await expect(page.locator("#first-comment-panel")).toHaveCount(0);
    }
    expect(errors).toEqual([]);
  } finally {
    for (const id of Object.values(ids)) await client.query("delete from channels where id=$1", [id]);
    await client.end();
  }
});
