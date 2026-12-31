import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { setFree, setPro, watchConsole } from "./helpers";

const SHOTS = process.env.IG_SHOTS_DIR;
const media = (name: string) => `https://cdn.example/ig-${name}`;
const FILES = ["a.png", "b.png", "c.png", "a.mp4"];
const PICTURE = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#427d93"/></svg>`;

async function shot(page: Page, name: string): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

async function compose(page: Page, title: string, url: string, type: string) {
  await page.goto("/compose");
  await page.getByRole("button", { name: "Brand", exact: true }).click();
  await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
  // Instagram alone: the other channels of the brand have their own media rules.
  for (const other of [/^Facebook E2E/, /^TikTok E2E/]) await page.getByRole("button", { name: other }).click();
  await page.getByPlaceholder("Internal title").fill(title);
  await page.getByPlaceholder("https://cdn…/reel.mp4").fill(url);
  await page.getByRole("button", { name: "Content type", exact: true }).click();
  await page.getByRole("option", { name: type, exact: true }).click();
  return page.getByRole("region", { name: "Instagram publishing" });
}

async function addMedia(page: Page, url: string) {
  const field = page.getByLabel("Additional media URL");
  await page.getByRole("button", { name: "Add media", exact: true }).click();
  await field.fill(url);
  await page.getByRole("button", { name: "Add URL" }).click();
  await expect(field).toBeHidden(); // adding closes the form again
}

// Drafts only: nothing is published.
test("Instagram options go from Compose to the saved post and back into Edit", async ({ page }) => {
  test.setTimeout(90_000);
  await page.route("https://cdn.example/**", route => route.fulfill({ contentType: "image/svg+xml", body: PICTURE }));
  await setPro(page.request);
  const db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  const created: string[] = [];
  const titles = ["IG slides", "IG trial", "IG free"];
  try {
    const { rows: [ws] } = await db.query("select workspace_id from brands where key='e2e-brand' limit 1");
    // A second account of the workspace, outside the brand: offered as a collaborator.
    const { rows: [other] } = await db.query(
      `insert into channels (workspace_id, platform, platform_id, display_name, username, token_encrypted, webhook_secret, status, connection_mode)
       values ($1, 'instagram', 'e2e-ig-other', 'Other', 'Other.Brand', 'x', 'wh', 'active', 'oauth') returning id`, [ws.workspace_id]);
    created.push(other.id);
    for (const file of FILES) await db.query("insert into media(workspace_id,checksum,storage_key,url,kind) values($1,$2,$2,$3,$4)",
      [ws.workspace_id, `ig-options-${file}`, media(file), file.endsWith(".mp4") ? "video" : "image"]);
    const { errors } = watchConsole(page);
    const saved = async (title: string) => (await db.query(
      `select p.instagram_collaborators, p.instagram_alt_texts, p.instagram_trial_reel from posts p join content c on c.id = p.content_id
       where c.title = $1 and p.platform = 'instagram'`, [title])).rows[0];

    const panel = await compose(page, "IG slides", media("a.png"), "Carousel (2–10 media)");
    await addMedia(page, media("b.png"));
    await addMedia(page, media("c.png"));
    await expect(panel.locator("#ig-collaborator-ideas option")).toHaveAttribute("value", "other.brand");
    await panel.getByLabel("Collaborator 1", { exact: true }).fill("@Other.Brand");
    await panel.getByLabel("Alt text for image 1").fill("First picture");
    await panel.getByLabel("Alt text for image 2").fill("Second picture");
    await panel.getByLabel("Alt text for image 3").fill("Third picture");
    await expect(panel.getByLabel("Trial reel")).toHaveCount(0);
    // Texts stay with their pictures through a reorder and a removal.
    await page.getByRole("button", { name: "Move media 2 up" }).click();
    await expect(panel.getByLabel("Alt text for image 1")).toHaveValue("Second picture");
    await page.getByRole("button", { name: "Remove media 3" }).click();
    await expect(panel.getByLabel("Alt text for image 2")).toHaveValue("First picture");

    // Instagram counts an emoji as one character, the browser as two.
    await expect.soft(panel.getByLabel("Alt text for image 1")).toHaveAttribute("maxlength", "2000", { timeout: 3000 });
    await panel.getByLabel("Alt text for image 1").fill("x".repeat(1001));
    await expect.soft(page.getByText("Shorten the alt text to 1000 characters")).toBeVisible({ timeout: 3000 });
    await panel.getByLabel("Alt text for image 1").fill("😀".repeat(1000));
    await expect.soft(page.getByText("Shorten the alt text to 1000 characters")).toBeHidden();
    await panel.getByLabel("Alt text for image 1").fill("Second picture");

    // A refusal by the server gives the form back as it was filled.
    await panel.getByLabel("Collaborator 2", { exact: true }).fill("not a login");
    await page.getByRole("button", { name: "Create & open" }).click();
    await expect(page.locator(".auth-error")).toContainText("Instagram username");
    await expect(panel.getByLabel("Collaborator 2", { exact: true })).toHaveValue("not a login");
    await expect(panel.getByLabel("Alt text for image 1")).toHaveValue("Second picture");
    await panel.getByLabel("Collaborator 2", { exact: true }).fill("");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await shot(page, `compose-pro-${width}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "Create & open" }).click();
    await expect(page).toHaveURL(/\/content\/[0-9a-f-]+$/);
    expect(await saved("IG slides")).toEqual({ instagram_collaborators: ["other.brand"], instagram_alt_texts: ["Second picture", "First picture"], instagram_trial_reel: null });

    const card = page.locator(".post-card").filter({ hasText: "Instagram" });
    await card.getByRole("button", { name: "Edit" }).click();
    await expect(card.getByLabel("Description")).toBeFocused();
    await expect(card).not.toHaveClass(/htmx-settling/);
    await expect(card.getByLabel("Collaborator 1", { exact: true })).toHaveValue("other.brand");
    await expect(card.getByLabel("Alt text for image 1")).toHaveValue("Second picture");
    await expect(card.getByLabel("Alt text for image 2")).toHaveValue("First picture");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await shot(page, `edit-pro-${width}`);
    }
    await card.getByLabel("Collaborator 1", { exact: true }).fill("fixed.login");
    await card.getByLabel("Alt text for image 2").fill("");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByRole("button", { name: "Edit" })).toBeVisible();
    expect(await saved("IG slides")).toMatchObject({ instagram_collaborators: ["fixed.login"], instagram_alt_texts: ["Second picture"] });

    // A reel: the trial choice instead of alt text.
    await page.setViewportSize({ width: 1440, height: 900 });
    const reel = await compose(page, "IG trial", media("a.mp4"), "Video");
    await expect(reel.getByLabel(/Alt text/)).toHaveCount(0);
    await reel.getByLabel("Trial reel").selectOption({ label: "Share automatically if it performs well" });
    await reel.getByLabel("Collaborator 1", { exact: true }).fill("other.brand");
    await expect.soft(reel.getByText("A trial reel cannot have collaborators")).toBeVisible({ timeout: 3000 });
    await shot(page, "compose-clash-1440");
    await reel.getByLabel("Collaborator 1", { exact: true }).fill("");
    await expect.soft(reel.getByText("A trial reel cannot have collaborators")).toHaveCount(0);
    await page.getByRole("button", { name: "Create & open" }).click();
    await expect(page).toHaveURL(/\/content\/[0-9a-f-]+$/);
    expect(await saved("IG trial")).toMatchObject({ instagram_trial_reel: "performance" });
    await card.getByRole("button", { name: "Edit" }).click();
    await expect(card.getByLabel("Description")).toBeFocused();
    await expect(card).not.toHaveClass(/htmx-settling/);
    await expect(card.locator('select[name="instagramTrialReel"]')).toHaveValue("performance");
    expect(errors).toEqual([expect.stringContaining("422")]); // the refusal above, nothing else

    // A trial reel with a collaborator can be saved, and the form says at once that it cannot be published.
    const alone = card.getByText("A trial reel cannot have collaborators");
    await expect.soft(alone).toBeHidden();
    await card.getByLabel("Collaborator 1", { exact: true }).fill("other.brand");
    await expect.soft(alone).toBeVisible({ timeout: 3000 });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await shot(page, `edit-clash-${width}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await card.getByLabel("Collaborator 1", { exact: true }).fill("");
    await expect.soft(alone).toBeHidden();
    // The form gives the keyboard focus back to the button that opened it.
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect.soft(card.getByRole("button", { name: "Edit" })).toBeFocused({ timeout: 3000 });
    await card.getByRole("button", { name: "Edit" }).click();
    await expect.soft(card.getByLabel("Description")).toBeFocused({ timeout: 3000 });
    await card.getByRole("button", { name: "Save" }).click();
    await expect.soft(card.getByRole("button", { name: "Edit" })).toBeFocused({ timeout: 3000 });

    // FREE: collaborators are locked, and saving the caption keeps the saved list.
    await db.query("update posts set instagram_collaborators = '[\"kept\"]' where content_id in (select id from content where title = 'IG trial')");
    await setFree(page.request);
    await page.reload();
    await card.getByRole("button", { name: "Edit" }).click();
    await expect(card.getByText("Collaborators")).toBeVisible();
    await expect(card.locator(".lock-chip")).toBeVisible();
    await expect(card.getByLabel("Collaborator 1", { exact: true })).toHaveCount(0);
    await card.getByLabel("Description").fill("Only the caption changed");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await shot(page, `edit-free-${width}`);
    }
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByText("Only the caption changed")).toBeVisible();
    expect(await saved("IG trial")).toMatchObject({ instagram_collaborators: ["kept"], instagram_trial_reel: "performance" });
    await page.setViewportSize({ width: 1440, height: 900 });
    const locked = await compose(page, "IG free", media("a.png"), "Image");
    await expect(locked.locator(".lock-chip")).toBeVisible();
    await expect(locked.getByLabel("Collaborator 1", { exact: true })).toHaveCount(0);
    await expect(locked.getByLabel("Alt text for image 1")).toBeVisible();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await shot(page, `compose-free-${width}`);
    }
  } finally {
    await setPro(page.request);
    await db.query("delete from posts where content_id in (select id from content where title = any($1))", [titles]);
    await db.query("delete from content where title = any($1)", [titles]);
    await db.query("delete from channels where id = any($1)", [created]);
    await db.query("delete from media where checksum like 'ig-options-%'");
    await db.end();
  }
});
