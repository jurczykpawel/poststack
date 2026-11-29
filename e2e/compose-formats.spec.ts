import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { setPro, watchConsole } from "./helpers";

test("Compose authors a LinkedIn article without a thumbnail and offers Stories", async ({ page }, info) => {
  await setPro(page.request);
  const { errors } = watchConsole(page);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let workspaceId = "";
  try {
    const { rows: [channel] } = await client.query("select workspace_id, brand_key from channels where platform='instagram' limit 1");
    workspaceId = channel.workspace_id;
    await client.query("insert into channels(workspace_id,platform,platform_id,display_name,brand_key,token_encrypted,webhook_secret,status) values($1,'linkedin','compose-article','Article profile',$2,'unused','unused','active')", [workspaceId, channel.brand_key]);
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    const contentType = page.locator("label.fld").filter({ has: page.locator("select[aria-label='Content type']") });
    await contentType.locator("button.ps-trigger").click();
    await page.getByRole("option", { name: "Story", exact: true }).click();
    await expect(page.locator("select[aria-label='Content type']")).toHaveValue("story");
    await contentType.locator("button.ps-trigger").click();
    await page.getByRole("option", { name: "LinkedIn article", exact: true }).click();
    for (const platform of ["Instagram", "Facebook", "TikTok"]) await page.locator(".target").filter({ hasText: platform }).click();
    await page.getByLabel("Title (internal)").fill("Documented article format");
    await page.getByLabel("Article URL").fill("https://example.com/article");
    const language = page.locator("label.fld").filter({ has: page.locator("select[aria-label='Post language']") });
    await expect(page.locator("select[aria-label='Post language']")).toHaveValue("");
    await language.locator("button.ps-trigger").click();
    await page.getByRole("option", { name: "Polski", exact: true }).click();
    const submit = page.locator("form.compose-form button[type='submit']");
    await expect(submit).toBeEnabled();
    await page.screenshot({ path: info.outputPath("article-compose.png"), fullPage: true });
    await submit.click();
    await expect(page).toHaveURL(/\/content\//);
    const { rows } = await client.query("select title,article_url,media_url,video_url,language from posts where workspace_id=$1 and title='Documented article format'", [workspaceId]);
    expect(rows).toEqual([{ title: "Documented article format", article_url: "https://example.com/article", media_url: null, video_url: null, language: "pl" }]);
    const card = page.locator(".post-card").filter({ hasText: "LinkedIn" });
    await card.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(card.locator("select[name='language']")).toHaveValue("pl");
    await card.locator("label.fld button.ps-trigger").click();
    await page.getByRole("option", { name: "English", exact: true }).click();
    await card.getByRole("button", { name: "Save", exact: true }).click();
    await card.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(card.locator("select[name='language']")).toHaveValue("en");
    await card.locator("label.fld button.ps-trigger").click();
    await page.getByRole("option", { name: "Not set", exact: true }).click();
    await card.getByRole("button", { name: "Save", exact: true }).click();
    await card.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(card.locator("select[name='language']")).toHaveValue("");
    const { rows: [saved] } = await client.query("select language from posts where workspace_id=$1 and title='Documented article format'", [workspaceId]);
    expect(saved.language).toBe("");
    expect(errors).toEqual([]);
  } finally {
    await client.query("delete from content where workspace_id=$1 and title='Documented article format'", [workspaceId]);
    await client.query("delete from channels where workspace_id=$1 and platform_id='compose-article'", [workspaceId]);
    await client.end();
  }
});

test("Compose saves a Draft without media (browser validation does not block it)", async ({ page }) => {
  const { errors } = watchConsole(page);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  const title = "Draft without media e2e";
  try {
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    await page.getByLabel("Title (internal)").fill(title);
    await expect(page.getByRole("button", { name: "Draft", exact: true })).toHaveClass(/\bon\b/);
    const mediaUrl = page.locator("input[x-model='mediaUrl']");
    await expect(mediaUrl).toHaveValue("");
    await expect(mediaUrl).not.toHaveAttribute("required", /.*/);
    await page.locator("form.compose-form button[type='submit']").click();
    await expect(page).toHaveURL(/\/content\//);
    const { rows } = await client.query("select media_urls from content where title=$1", [title]);
    expect(rows).toEqual([{ media_urls: [] }]);
    const { rows: posts } = await client.query("select media_url, video_url from posts p join content c on c.id = p.content_id where c.title=$1", [title]);
    expect(posts.every(row => row.media_url === null && row.video_url === null)).toBe(true);

    // Leaving Draft makes the media field required again.
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    await page.getByRole("button", { name: "Publish now", exact: true }).click();
    await expect(page.locator("input[x-model='mediaUrl']")).toHaveAttribute("required", /.*/);
    expect(errors).toEqual([]);
  } finally {
    await client.query("delete from content where title=$1", [title]);
    await client.end();
  }
});

test("Compose saves an article Draft without its URL", async ({ page }) => {
  const { errors } = watchConsole(page);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  const title = "Article draft without URL e2e";
  try {
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    await page.locator("label.fld").filter({ has: page.locator("select[aria-label='Content type']") }).locator("button.ps-trigger").click();
    await page.getByRole("option", { name: "LinkedIn article", exact: true }).click();
    // The article type goes to LinkedIn only; a draft needs no channel.
    for (const name of await page.locator(".target.on .t-nm").allTextContents()) {
      await page.locator(".target").filter({ hasText: name }).click();
    }
    await expect(page.locator(".target.on")).toHaveCount(0);
    await page.getByLabel("Title (internal)").fill(title);
    const articleUrl = page.getByLabel("Article URL");
    await expect(articleUrl).toHaveValue("");
    await expect(articleUrl).not.toHaveAttribute("required", /.*/);
    await page.locator("form.compose-form button[type='submit']").click();
    await expect(page).toHaveURL(/\/content\//);
    const { rows } = await client.query("select content_type from content where title=$1", [title]);
    expect(rows).toEqual([{ content_type: "article" }]);

    // Leaving Draft makes the article URL required again.
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
    await page.locator("label.fld").filter({ has: page.locator("select[aria-label='Content type']") }).locator("button.ps-trigger").click();
    await page.getByRole("option", { name: "LinkedIn article", exact: true }).click();
    await page.getByRole("button", { name: "Publish now", exact: true }).click();
    await expect(page.getByLabel("Article URL")).toHaveAttribute("required", /.*/);
    expect(errors).toEqual([]);
  } finally {
    await client.query("delete from content where title=$1", [title]);
    await client.end();
  }
});
