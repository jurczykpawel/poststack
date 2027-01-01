import { chromium, expect, firefox, test, webkit, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";

// Compose writes its history entry while leaving, which ends Playwright's own wait before the page changes.
async function move(page: Page, how: "goBack" | "goForward" | "reload") {
  await page.evaluate(() => { document.documentElement.dataset.left = "1"; });
  await page[how]();
  await page.waitForFunction(() => document.readyState === "complete" && !document.documentElement.dataset.left);
}

for (const width of [1440, 390]) {
  for (const scheduled of [false, true]) {
    test(`Compose restores a ${scheduled ? "scheduled post" : "draft"} after Back at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/compose");
      const title = page.getByPlaceholder("Internal title");
      const caption = page.getByPlaceholder("Write the caption every channel shares…");
      const name = `Back ${width} ${scheduled}`;
      const at = new Date(Date.now() + 300 * 86400000).toISOString().slice(0, 16);
      await page.getByRole("button", { name: "Brand", exact: true }).click();
      await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
      await page.locator("label:has(select[aria-label='Content type']) button.ps-trigger").click();
      await page.getByRole("option", { name: "Text", exact: true }).click();
      const others = page.locator(".target.on").filter({ hasNotText: "Facebook" });
      while (await others.count()) await others.first().click();
      await title.fill(name);
      await caption.fill("Visible caption");
      await page.locator("select[x-model=language]").selectOption("pl", { force: true });
      await page.getByLabel("Hashtags").fill("#history");
      if (scheduled) {
        await page.locator(".cap-tab").filter({ hasText: "Facebook" }).click();
        await page.getByPlaceholder(/Override for Facebook/).fill("Only Facebook");
        await page.getByRole("button", { name: "Schedule", exact: true }).first().click();
        await page.getByLabel("Schedule time").fill(at);
      }
      await page.goto("/settings/license");
      await move(page, "goBack");
      await expect(caption).toHaveValue("Visible caption");
      await expect(title).toHaveValue(name);
      await expect(page.locator("label:has(select[x-model=brand]) button.ps-trigger")).toContainText("E2E Brand");
      await expect(page.locator("label:has(select[x-model=language]) button.ps-trigger")).toContainText("Polski");
      await expect(page.getByLabel("Hashtags")).toHaveValue("#history");
      await expect(page.locator(".target.on")).toHaveText(/Facebook/);
      await expect(page.locator("select[aria-label='Content type']")).toHaveValue("text");
      if (scheduled) {
        await expect(page.getByLabel("Schedule time")).toHaveValue(at);
        await expect(page.getByPlaceholder(/Override for Facebook/)).toHaveValue("Only Facebook");
      } else {
        await title.fill(name + "!");
      }
      const visible = await caption.inputValue();
      const client = new Client({ connectionString: E2E_DATABASE_URL });
      await client.connect();
      try {
        await page.locator("form.compose-form button[type=submit]").click();
        await expect(page).toHaveURL(/\/content\/[0-9a-f-]{36}$/);
        const { rows } = await client.query(
          `select p.language, c.base_hashtags, c.base_description, p.description, d.scheduled_at at time zone 'UTC' as scheduled_at from content c
           join posts p on p.content_id=c.id left join deliveries d on d.id=p.delivery_id where c.title=$1`,
          [scheduled ? name : name + "!"]);
        expect(rows).toHaveLength(1);
        expect(rows[0].base_description).toBe(visible);
        expect(rows[0]).toMatchObject({ language: "pl", base_hashtags: "#history" });
        if (scheduled) {
          expect(rows[0].description).toBe("Only Facebook");
          expect(rows[0].scheduled_at.toISOString()).toBe(await page.evaluate(t => new Date(t).toISOString(), at));
        }
        await move(page, "goBack");
        await expect(title).toHaveValue("");
        await page.goto("/settings/license");
        await page.goto("/compose");
        await expect(caption).toHaveValue("");
      } finally {
        const { rows } = await client.query("delete from posts where content_id in (select id from content where title in ($1,$2)) returning delivery_id", [name, name + "!"]);
        await client.query("delete from content where title in ($1,$2)", [name, name + "!"]);
        await client.query("delete from deliveries where id = any($1)", [rows.map(r => r.delivery_id)]);
        await client.end();
      }
    });
  }
}

test("Forward and reload keep an incomplete Compose entry without a brand", async ({ page }) => {
  await page.goto("/settings/license");
  await page.goto("/compose");
  const brand = page.locator("select[aria-label=Brand]");
  await brand.selectOption("e2e-brand", { force: true });
  await page.getByPlaceholder("Internal title").fill("Work in progress");
  await page.getByRole("button", { name: "Schedule", exact: true }).first().click();
  await page.getByLabel("Schedule time").fill("2020-01-02T03:04");
  await brand.selectOption("", { force: true });
  await move(page, "goBack");
  await move(page, "goForward");
  await move(page, "reload");
  await expect(brand).toHaveValue("");
  await brand.selectOption("e2e-brand", { force: true });
  await expect(page.getByPlaceholder("Internal title")).toHaveValue("Work in progress");
  await expect(page.getByLabel("Schedule time")).toHaveValue("2020-01-02T03:04");
  await expect(page.locator("form.compose-form button[type=submit]")).toBeDisabled();
});

for (const engine of [chromium, firefox, webkit]) {
  test(`Compose keeps the newest text until it is stored in ${engine.name()}`, async ({ baseURL, storageState }) => {
    test.setTimeout(60_000);
    const browser = await engine.launch();
    const client = new Client({ connectionString: E2E_DATABASE_URL });
    await client.connect();
    const stored = `Stored in ${engine.name()}`;
    try {
      const page = await browser.newPage({ baseURL, storageState });
      await page.goto("/queue");
      await page.goto("/compose");
      const title = page.getByPlaceholder("Internal title");
      const caption = page.getByPlaceholder("Write the caption every channel shares…");
      const brand = page.locator("select[aria-label=Brand]");
      const type = page.locator("select[aria-label='Content type']");
      const submit = page.locator("form.compose-form button[type=submit]");
      const write = async (text: string) => { await title.fill(text); await caption.fill(text); };
      const seen = async (text: string) => {
        await expect(title).toHaveValue(text);
        await expect(caption).toHaveValue(text);
        await expect(brand).toHaveValue("e2e-brand");
        await expect(type).toHaveValue("text");
        await expect(page.locator(".target.on")).toHaveText(/Facebook/);
      };
      await brand.selectOption("e2e-brand", { force: true });
      await type.selectOption("text", { force: true });
      const others = page.locator(".target.on").filter({ hasNotText: "Facebook" });
      while (await others.count()) await others.first().click();
      await page.getByRole("button", { name: "Schedule", exact: true }).first().click();
      await page.getByLabel("Schedule time").fill("2030-01-02T03:04");
      for (const text of ["First reload", "Second reload"]) {
        await write(text);
        await move(page, "reload");
        await seen(text);
        await expect(page.getByLabel("Schedule time")).toHaveValue("2030-01-02T03:04");
      }
      for (const text of ["First forward", "Second forward"]) {
        await write(text);
        await move(page, "goBack");
        await move(page, "goForward");
        await seen(text);
      }
      await write("Reload after Forward");
      await move(page, "reload");
      await seen("Reload after Forward");

      await page.getByRole("button", { name: "Draft", exact: true }).click();
      await write(stored);
      const answer = (url: URL) => url.pathname === "/compose";
      await page.route(answer, route => route.request().method() === "POST"
        ? route.fulfill({ contentType: "text/html", body: "<h1>Not stored</h1>" }) : route.continue());
      await submit.click();
      await expect(page.getByRole("heading", { name: "Not stored" })).toBeVisible();
      await page.unroute(answer);
      await move(page, "goBack");
      await seen(stored);
      await submit.click();
      await expect(page).toHaveURL(/\/content\/[0-9a-f-]{36}$/);
      expect((await client.query("select 1 from content where title=$1", [stored])).rows).toHaveLength(1);
      await move(page, "goBack");
      await expect(title).toHaveValue("");
    } finally {
      await client.query("delete from posts where content_id in (select id from content where title=$1)", [stored]);
      await client.query("delete from content where title=$1", [stored]);
      await client.end();
      await browser.close();
    }
  });
}
