import { test, expect } from "@playwright/test";
import { setPro } from "./helpers";

test("sequence editor warns when a delay pushes a message past Meta's 24 h window", async ({ page }) => {
  await setPro(page.request);
  await page.goto("/sequences");
  await page.locator("summary", { hasText: "New sequence" }).click();
  const warning = page.locator("[data-window-warning]");
  await expect(warning).toBeHidden();
  await page.getByRole("button", { name: "+ step" }).click();
  const form = page.locator("form[hx-post='/sequences']");
  await form.locator("select").nth(1).selectOption("delay");
  await form.locator("input[type=number]").nth(1).fill("1500");
  await expect(warning).toBeHidden(); // a trailing delay leaves no message after it
  await page.getByRole("button", { name: "+ step" }).click();
  await form.locator("input[placeholder='Message text']").nth(2).fill("late message");
  await expect(warning).toBeVisible();
  await form.locator("input[type=number]").nth(1).fill("60");
  await expect(warning).toBeHidden();
  await form.locator("input[type=number]").nth(1).fill("1440"); // exactly 24 h: Meta's window is already closed
  await expect(warning).toBeVisible();
  await form.locator("input[type=number]").nth(1).fill("1439");
  await expect(warning).toBeHidden();
});
