import { test, expect, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { setPro, gotoOk, watchConsole } from "./helpers";
import { Client } from "pg";
import { E2E_AI_PORT, E2E_DATABASE_URL, serverEnv } from "./env";
import openaiModels from "../src/lib/ai/__fixtures__/openai-models.json";
import openaiChat from "../src/lib/ai/__fixtures__/openai-chat.json";

// AIPROVIDER1: the AI provider form on /settings/integrations/ai against a fake OpenAI-compatible provider
// (recorded response shapes). Screenshots go to the test output folder, in both themes and at phone width.
const GOOD = "sk-e2e-0123456789abcdefABCD";
const BASE = `http://127.0.0.1:${E2E_AI_PORT}/v1`;
let server: Server;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const json = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${GOOD}`) return json(401, { error: { message: "bad key" } });
    if (req.url === "/v1/models") return json(200, openaiModels);
    let raw = ""; req.on("data", b => raw += b); req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      if (body.model === "no-credits") return json(429, { error: { code: "insufficient_quota" } });
      json(200, openaiChat);
    });
  });
  await new Promise<void>((r) => server.listen(E2E_AI_PORT, "127.0.0.1", r));
});
test.afterAll(() => { server.close(); });

// A failed run must not leave a saved AI config behind: the e2e server starts before global-setup and caches settings.
async function clearSavedAiConfig() {
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try { await client.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:ai-providers:%'"); await client.query("DELETE FROM ai_providers WHERE workspace_id IS NULL"); await client.query("DELETE FROM instance_settings WHERE key LIKE 'AI\\_%'"); } finally { await client.end(); }
}

async function shoot(page: Page, base: string) {
  for (const theme of ["dark", "light"]) {
    await page.context().addCookies([{ name: "ps_theme", value: theme, url: page.url() }]);
    await page.reload({ waitUntil: "domcontentloaded" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${base}-${theme} fits`).toBe(true);
    await page.screenshot({ path: `${base}-${theme}.png`, animations: "disabled", fullPage: true });
  }
  await page.context().clearCookies({ name: "ps_theme" });
}

for (const width of [1440, 390]) test(`AI provider list: connect, order, edit, replace and remove at ${width}`, async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  try {
    await clearSavedAiConfig(); await setPro(page.request);
    const { errors } = watchConsole(page);
    await page.setViewportSize({ width, height: 1000 });
    await gotoOk(page, "/settings/integrations/ai");
    for (const model of ["first", "second", "third"]) {
      await page.getByRole("button", { name: "+ Connect provider", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Connect AI provider", exact: true })).toBeVisible();
      await page.locator(".prov label", { hasText: "Custom" }).click();
      await page.locator("#ai-base-url").fill(BASE); await page.locator("#ai-key").fill(GOOD);
      await page.locator("#ai-key").press("Tab");
      await expect(page.locator(".ai-foot").first()).toContainText("2 models");
      await page.locator("#ai-model").fill(model);
      if (model === "first") {
        await page.locator("#ai-key").fill("sk-invalid-fixture-key");
        await page.getByRole("button", { name: "Test connection", exact: true }).click();
        await expect(page.locator("#ai-result")).toContainText("Test failed: The API key is invalid or has no access.");
        await page.getByRole("button", { name: "Connect provider", exact: true }).click();
        await expect(page.locator("#ai-result")).toContainText("The API key is invalid or has no access.");
        await expect(page.locator(".ai-provider-row")).toHaveCount(0);
        await page.locator("#ai-key").fill(GOOD);
      }
      await page.getByRole("button", { name: "Test connection", exact: true }).click();
      await expect(page.locator("#ai-result")).toContainText("Test passed");
      if (model === "first") {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`connect-${width}.png`), fullPage: true, animations: "disabled" });
      }
      await page.getByRole("button", { name: "Connect provider", exact: true }).click();
      await expect(page.locator(".ai-provider-row")).toHaveCount(["first", "second", "third"].indexOf(model) + 1);
    }
    const rows = page.locator(".ai-provider-row");
    await rows.nth(1).locator("summary").click();
    await rows.nth(1).getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Edit AI provider", exact: true })).toBeVisible();
    await page.locator("#ai-model").fill("second-edited");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(rows.nth(1)).toContainText("second-edited");
    await rows.nth(1).locator("summary").click();
    await rows.nth(1).getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(rows.nth(1).getByRole("button", { name: "Edit", exact: true })).toBeFocused();
    await page.getByRole("button", { name: "+ Connect provider", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Connect AI provider", exact: true })).toBeVisible();
    await expect(page.locator("#ai-key")).toHaveValue("");
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await rows.nth(2).getByRole("button", { name: "Move up", exact: true }).click();
    await expect(rows.nth(1)).toContainText("third");
    await rows.nth(1).getByRole("button", { name: "Move down", exact: true }).click();
    await expect(rows.nth(2)).toContainText("third");
    await rows.nth(2).locator("summary").click(); await rows.nth(2).getByRole("button", { name: "Make main", exact: true }).click();
    await expect(rows.first()).toContainText("third"); await expect(rows.first()).toContainText("Main");
    await rows.first().locator("summary").click(); await rows.first().getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Edit AI provider", exact: true })).toBeVisible();
    await expect(page.locator("#ai-key")).toHaveValue(""); await page.locator("#ai-model").fill("edited");
    await page.getByRole("button", { name: "Save", exact: true }).click(); await expect(rows.first()).toContainText("edited");
    const pg = new Client({ connectionString: E2E_DATABASE_URL }); await pg.connect();
    try {
      await pg.query("UPDATE ai_providers SET model='no-credits' WHERE workspace_id IS NULL AND position=1");
      const ws = (await pg.query("SELECT id FROM workspaces LIMIT 1")).rows[0].id;
      const script = `import { chatComplete } from './src/lib/ai/client'; const r = await chatComplete({workspaceId:${JSON.stringify(ws)},kind:'draft',system:'Reply',user:'Hi'}); if(!r) process.exit(1);`;
      await new Promise<void>((resolve, reject) => execFile("bun", ["--no-env-file", "--preload", "./e2e/fixtures/license-seller.ts", "-e", script], { env: serverEnv() }, error => error ? reject(error) : resolve()));
    } finally { await pg.end(); }
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(rows.first()).toContainText("no credits"); await expect(rows.nth(1)).toContainText("Answering now");
    await shoot(page, testInfo.outputPath(`providers-${width}`));
    await rows.nth(1).locator("summary").click(); await rows.nth(1).getByRole("button", { name: "Test again", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Test passed" }).first()).toBeVisible();
    await rows.nth(2).locator("summary").click(); await rows.nth(2).getByRole("button", { name: "Remove", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click(); await expect(rows).toHaveCount(2);
    await page.locator(".ai-advanced summary").click();
    const json = JSON.parse(await page.getByRole("textbox", { name: "Provider JSON" }).inputValue());
    expect(JSON.stringify(json)).not.toContain(GOOD);
    await page.getByRole("textbox", { name: "Provider JSON" }).fill(JSON.stringify([json[1]]));
    await page.getByRole("button", { name: "Apply JSON", exact: true }).click(); await expect(rows).toHaveCount(1);
    expect(await page.content()).not.toContain(GOOD); expect(errors, errors.join("\n")).toEqual([]);
  } finally { await clearSavedAiConfig(); }
});

for (const width of [1440, 390]) test(`AI provider status follows the list without a reload at ${width}`, async ({ page }, testInfo) => {
  await clearSavedAiConfig();
  try {
    await page.setViewportSize({ width, height: 1000 });
    await gotoOk(page, "/settings/integrations/ai");
    const { errors } = watchConsole(page);
    const statuses = [page.locator(".int-detail-head .int-state"), page.locator('.int-item[href="/settings/integrations/ai"] .int-state')];
    for (const status of statuses) await expect(status).toContainText("Not set");
    await page.evaluate(() => { document.body.dataset.sameDocument = "yes"; });
    await page.getByRole("button", { name: "+ Connect provider", exact: true }).click();
    await page.locator(".prov label", { hasText: "Custom" }).click();
    await page.locator("#ai-base-url").fill(BASE); await page.locator("#ai-key").fill(GOOD);
    await page.locator("#ai-model").fill("first");
    await page.getByRole("button", { name: "Connect provider", exact: true }).click();
    const rows = page.locator(".ai-provider-row");
    await expect(rows).toHaveCount(1);
    for (const status of statuses) await expect(status).toContainText("Set up");
    await expect(statuses[width === 1440 ? 1 : 0]).toBeVisible();
    await expect(page.locator(".int-list")).toBeVisible({ visible: width === 1440 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`connected-${width}.png`), fullPage: true, animations: "disabled" });
    await rows.first().locator("summary").click(); await rows.first().getByRole("button", { name: "Remove", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click();
    await expect(rows).toHaveCount(0);
    for (const status of statuses) await expect(status).toContainText("Not set");
    await expect(page.locator("body")).toHaveAttribute("data-same-document", "yes");
    expect(errors, errors.join("\n")).toEqual([]);
  } finally { await clearSavedAiConfig(); }
});

test("API keys: the operator sees the Instance group in the Custom table", async ({ page }, testInfo) => {
  await setPro(page.request);
  await gotoOk(page, "/settings/api-keys");
  await page.getByRole("button", { name: "Create API key" }).click();
  const sheet = page.locator("#api-key-sheet");
  await sheet.locator(".preset-card", { hasText: "Custom" }).click();
  await expect(sheet.locator("table.scope-mx")).toContainText("Instance (operator only)");
  await expect(sheet.getByLabel("View AI provider settings")).not.toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("api-keys-instance-group.png") });
});

for (const close of ["Escape", "Close"]) test(`AI connect restores focus after ${close}`, async ({ page }) => {
  await gotoOk(page, "/settings/integrations/ai");
  const trigger = page.getByRole("button", { name: "+ Connect provider", exact: true });
  await trigger.focus(); await trigger.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Connect AI provider", exact: true });
  await expect(dialog).toBeVisible();
  if (close === "Escape") await page.keyboard.press("Escape");
  else await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
});

test("AI connect identifies an overlong key and preserves the form", async ({ page }, testInfo) => {
  await clearSavedAiConfig();
  try {
    await gotoOk(page, "/settings/integrations/ai");
    await page.getByRole("button", { name: "+ Connect provider", exact: true }).click();
    await page.locator("#ai-key").fill("x".repeat(501));
    await page.locator("#ai-model").fill("gpt-4o-mini");
    await page.getByRole("button", { name: "Connect provider", exact: true }).click();
    await expect(page.locator("#ai-key-error")).toHaveText("API key must be at most 500 characters");
    await expect(page.locator("#ai-key")).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("#ai-key")).toHaveAttribute("aria-describedby", "ai-key-error");
    await expect(page.locator("#ai-key")).toHaveValue("x".repeat(501));
    await expect(page.locator("#ai-model")).toHaveValue("gpt-4o-mini");
    await expect(page.locator(".ai-provider-row")).toHaveCount(0);
    for (const width of [1440, 390]) for (const theme of ["dark", "light"]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate(theme => document.documentElement.setAttribute("data-theme", theme), theme);
      await expect(page.locator("#ai-key-error")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`key-error-${width}-${theme}.png`), fullPage: true, animations: "disabled" });
    }
    await page.locator("#ai-key").fill("x".repeat(500));
    await expect(page.locator("#ai-key-error")).not.toBeVisible();
    await expect(page.locator("#ai-key")).not.toHaveAttribute("aria-invalid", "true");
  } finally { await clearSavedAiConfig(); }
});

// htmx wires up swapped content when it settles, shortly after it becomes visible.
const settled = (page: Page, id: string) => page.evaluate((id) => new Promise<void>((done) => document.addEventListener("htmx:afterSettle", function once(e) {
  if ((e as CustomEvent<{ target: Element }>).detail.target.id !== id) return;
  document.removeEventListener("htmx:afterSettle", once); done();
})), id);

// Entering the field reloads the list, so wait for the new one before touching it.
async function openModelList(page: Page) {
  const model = page.locator("#ai-model");
  await model.blur();
  const reloaded = settled(page, "ai-models");
  await model.fill("gpt");
  await reloaded;
  await expect(page.locator("#ai-model-list")).toBeVisible();
}

for (const width of [1440, 390]) test(`AI model list: buttons take a held press and the keyboard can leave the list at ${width}`, async ({ page }) => {
  await clearSavedAiConfig();
  try {
    await page.setViewportSize({ width, height: 1000 });
    await gotoOk(page, "/settings/integrations/ai");
    const { errors } = watchConsole(page);
    const list = page.locator("#ai-model-list"), model = page.locator("#ai-model");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("+ Connect provider").click();
    await page.locator(".prov label", { hasText: "Custom" }).click();
    await page.locator("#ai-base-url").fill(BASE); await page.locator("#ai-key").fill(GOOD); await page.locator("#ai-key").press("Tab");
    await expect(page.locator(".ai-foot")).toContainText("2 models");

    await openModelList(page);
    await button("Connect provider").click({ delay: 200 });
    const rows = page.locator(".ai-provider-row");
    await expect(rows).toHaveCount(1);

    const edit = async () => {
      const menu = rows.first().locator("details");
      if (await menu.getAttribute("open") === null) await menu.locator("summary").click();
      const loaded = settled(page, "ai-provider-list");
      await menu.getByRole("button", { name: "Edit", exact: true }).click();
      await loaded;
    };
    await edit();
    await openModelList(page);
    await button("Test connection").click({ delay: 400 });
    await expect(page.locator("#ai-result")).toContainText("Test passed");
    await expect(list).not.toBeVisible();

    // Mouse choice, and a press on plain dialog content closes the list.
    await openModelList(page);
    const first = list.getByRole("option").first();
    const id = (await first.getAttribute("data-id"))!;
    await model.fill(id.slice(0, -1)); await first.click();
    await expect(model).toHaveValue(id); await expect(list).not.toBeVisible();
    await openModelList(page);
    await page.locator("#ai-form .int-note").click();
    await expect(list).not.toBeVisible();

    // A reload that lands after the list was closed leaves it closed.
    await page.route("**/providers/models", async (route) => { await new Promise((r) => setTimeout(r, 500)); await route.continue(); });
    await model.blur();
    const late = settled(page, "ai-models");
    await model.focus(); await page.locator("#ai-form .int-note").click();
    await late;
    await expect(list).not.toBeVisible();
    await page.unroute("**/providers/models");

    // Keyboard: focus may move into the list, choose there, and leaving closes it.
    await openModelList(page);
    await model.press("Tab");
    await expect(list.getByRole("option").first()).toBeFocused();
    await page.waitForFunction(() => new Promise(resolve => setTimeout(() => resolve(true), 300)));
    await expect(list).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(model).toHaveValue(id);
    await expect(model).toBeFocused(); await expect(list).not.toBeVisible();

    // Choosing with Enter or Space returns to the field; a later reload leaves the list closed.
    const idle = () => expect(page.locator("#ai-models")).not.toHaveClass(/htmx-(request|swapping|settling)/);
    for (const key of ["Enter", "Space"]) {
      await openModelList(page);
      await idle();
      await model.press("Tab");
      await page.route("**/providers/models", async (route) => { await new Promise((r) => setTimeout(r, 500)); await route.continue(); });
      const reload = page.waitForResponse("**/providers/models");
      await page.keyboard.press(key);
      await expect(model).toBeFocused(); await expect(model).toHaveValue(id);
      await reload; await idle();
      await expect(list).not.toBeVisible(); await expect(page.getByRole("dialog", { name: "Edit AI provider", exact: true })).toBeVisible();
      await page.unrouteAll({ behavior: "wait" });
    }
    await openModelList(page);
    await page.getByRole("checkbox", { name: "Show all" }).focus(); await page.keyboard.press("Tab");
    await expect(button("Test connection")).toBeFocused(); await expect(list).not.toBeVisible();
    await openModelList(page); await model.press("Shift+Tab");
    await expect(list).not.toBeVisible();

    await openModelList(page);
    await button("Save").click({ delay: 200 });
    await expect(rows.first()).toContainText("gpt");
    await expect(page.getByRole("dialog", { name: "Edit AI provider", exact: true })).not.toBeVisible();

    await edit(); await openModelList(page);
    await button("Close").click({ delay: 400 });
    await expect(page.getByRole("dialog", { name: "Edit AI provider", exact: true })).not.toBeVisible();

    // Escape closes the dialog, with the list open or closed.
    const dialog = page.getByRole("dialog", { name: "Edit AI provider", exact: true });
    await edit(); await openModelList(page);
    await model.press("Escape");
    await expect(dialog).not.toBeVisible();
    await edit(); await openModelList(page);
    await page.locator("#ai-form .int-note").click();
    await expect(list).not.toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    expect(errors, errors.join("\n")).toEqual([]);
  } finally { await clearSavedAiConfig(); }
});
