import { expect, test } from "@playwright/test";

test("a clicked select accepts keyboard selection and dismissal", async ({ page }) => {
  await page.setContent("<select><option>First</option><option>Second</option></select>");
  await page.addScriptTag({ path: "src/server/ui/static/ps-select.js" });
  const trigger = page.getByRole("button");
  await trigger.click();
  await expect(trigger).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.locator("select")).toHaveValue("Second");
  await trigger.click();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("select")).toHaveValue("Second");
});
