import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { watchConsole } from "./helpers";

// Nothing is published: the publish button is never clicked and both direct requests are refused.
test("Compose allows a text-only Telegram post and blocks channels without text posts", async ({ page }) => {
  await page.route("https://example.com/file", route => route.fulfill({ status: 200, contentType: "video/mp4", body: "" }));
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
    const type = page.locator("label.fld").filter({ has: page.locator("select[aria-label='Content type']") }).locator("button.ps-trigger");
    const media = page.locator("input[x-model='mediaUrl']");
    const cover = page.locator("input[x-model='coverUrl']");
    const add = page.getByRole("button", { name: "Add media", exact: true, includeHidden: true });
    await media.fill("https://example.com/file");
    await cover.fill(new URL("/favicon.svg", page.url()).href);
    await add.click();
    await type.click();
    await page.getByRole("option", { name: "Text", exact: true }).click();
    for (const field of [media, cover, add, page.locator(".compose-media-add")]) await expect(field).toBeHidden();
    for (const field of [media, cover]) await expect(field).toBeDisabled(); // a hidden invalid URL must not block saving
    await type.click();
    await page.getByRole("option", { name: "Video", exact: true }).click();
    await expect(media).toHaveValue("https://example.com/file");
    await expect(cover).toHaveValue(new URL("/favicon.svg", page.url()).href);
    await add.click();
    await media.clear();
    await cover.clear();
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

// Nothing is published: the post is only scheduled a year ahead and removed again.
test("Compose schedules a Facebook text post with the Facebook limit", async ({ page }, testInfo) => {
  const { errors } = watchConsole(page);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  let channelId = "";
  try {
    const { rows: [channel] } = await client.query("select id from channels where brand_key='e2e-brand' and platform='facebook' and deleted_at is null");
    channelId = channel.id;

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/compose");
      await page.getByRole("button", { name: "Brand", exact: true }).click();
      await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
      await page.locator("label.fld").filter({ has: page.locator("select[aria-label='Content type']") }).locator("button.ps-trigger").click();
      await page.getByRole("option", { name: "Text", exact: true }).click();
      const others = page.locator(".target.on").filter({ hasNotText: "Facebook" });
      while (await others.count()) await others.first().click();
      await expect(page.locator(".target.on")).toHaveText(/Facebook/);
      await page.getByLabel("Title (internal)").fill("Facebook text");
      await page.getByPlaceholder("Write the caption every channel shares…").fill("News: https://example.com/a?b=1.");
      const counter = page.locator(".cap-foot .compose-counter");
      await expect(counter).toHaveText("32 / 20000");
      await expect(page.locator(".pv-cap")).toHaveText("News: https://example.com/a?b=1.");
      await expect(page.locator(".pv-media")).toBeHidden();
      await expect(page.locator(".pv-foot .compose-counter")).toHaveText("32 / 20000");
      const caption = page.getByPlaceholder("Write the caption every channel shares…");
      await caption.fill("W".repeat(150));
      const preview = page.locator(".pv-cap");
      await expect(preview).toHaveText("W".repeat(150));
      expect(await preview.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight > 50)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      for (const theme of ["light", "dark"]) {
        await page.evaluate(t => document.documentElement.dataset.theme = t, theme);
        await page.screenshot({ fullPage: true, animations: "disabled", path: `${process.env.E2E_SHOTS ?? testInfo.outputDir}/facebook-word-${width}-${theme}.png` });
      }
      await caption.fill("News: https://example.com/a?b=1.");
      await testInfo.attach(`facebook-text-${width}`, { body: await page.screenshot({ fullPage: true, path: `${process.env.E2E_SHOTS ?? testInfo.outputDir}/facebook-text-${width}.png` }), contentType: "image/png" });
    }

    await page.getByRole("button", { name: "Schedule", exact: true }).first().click();
    const at = new Date(Date.now() + 300 * 86_400_000).toISOString().slice(0, 16);
    await page.getByLabel("Schedule time").fill(at);
    await page.locator("form.compose-form button[type='submit']").click();
    await expect.poll(async () => (await client.query("select format from deliveries where channel_id=$1", [channelId])).rows).toEqual([{ format: "text" }]);
    expect(errors).toEqual([]);
  } finally {
    const { rows } = await client.query("select d.id from deliveries d join posts p on p.delivery_id = d.id join content c on c.id = p.content_id where c.title='Facebook text'");
    await client.query("delete from posts where content_id in (select id from content where title='Facebook text')");
    await client.query("delete from content where title='Facebook text'");
    await client.query("delete from deliveries where id = any($1)", [rows.map(r => r.id)]);
    await client.end();
  }
});

// The request never reaches the server, so no post is created.
test("Compose shows progress from the click until the answer arrives", async ({ page }) => {
  await page.goto("/compose");
  await page.getByRole("button", { name: "Brand", exact: true }).click();
  await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
  await page.locator("label.fld").filter({ has: page.locator("select[aria-label='Content type']") }).locator("button.ps-trigger").click();
  await page.getByRole("option", { name: "Text", exact: true }).click();
  await page.getByLabel("Title (internal)").fill("Slow answer");
  await page.getByPlaceholder("Write the caption every channel shares…").fill("Hello");
  const on = page.locator(".target.on");
  while (await on.filter({ hasNotText: "FB Page" }).count()) await on.filter({ hasNotText: "FB Page" }).first().click();
  await page.getByRole("button", { name: "Schedule", exact: true }).click();
  await page.locator("input[x-model='scheduleAt']").fill(new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 16));
  const submit = page.locator("form.compose-form button[type='submit']");
  await expect(submit).toHaveText("Schedule");
  await page.route("**/session/check*", (route) => route.fulfill({ status: 401, headers: { "X-PS-Session-Expired": "1" } }));
  await submit.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Close" }).click();
  await expect(submit).toHaveText("Schedule"); // nothing was sent, so nothing is in progress
  await page.unroute("**/session/check*");
  // Playwright cannot read a page with a navigation under way, so the page notes its own label when it is left.
  await submit.evaluate((button) => window.addEventListener("pagehide", () => sessionStorage.setItem("last-label", button.textContent!.trim())));
  let checked = () => {};
  const check = new Promise<void>((resolve) => { checked = resolve; });
  await page.route("**/session/check*", async (route) => { await check; await route.continue(); });
  await page.route(/\/compose(\?|$)/, (route) => route.fulfill({ contentType: "text/html", body: "<p>Answered</p>" }));
  await submit.click();
  await expect(submit).toHaveText("Scheduling…");
  checked();
  await expect(page.getByText("Answered")).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("last-label"))).toBe("Scheduling…");
  await page.unroute(/\/compose(\?|$)/);
  await page.goBack();
  await expect(submit).toHaveText(/Schedule|Create & open/);
});
