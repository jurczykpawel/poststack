import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { setPro, watchConsole } from "./helpers";

// An open page stays with the account it was rendered for, also when it only reads.
const run = crypto.randomUUID().slice(0, 8);
const emails = [0, 1].map(i => `stale-${i}-${run}@example.test`);
const secret = (i: number) => `only-in-${i === 0 ? "first" : "second"}-${run}`;
const wsIds: string[] = [];
let db: Client;

async function signIn(tab: Page, i: number) {
  await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
  expect((await tab.request.post("/api/auth/login", { data: { email: emails[i], password: "e2e-password-123" } })).status()).toBe(200);
}

async function conversation(i: number, label: string) {
  const key = `${secret(i)}-${label}`;
  const { rows: [channel] } = await db.query("INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status) VALUES ($1, 'facebook', $2, 'Page', 'x', 's', 'active') RETURNING id", [wsIds[i], key]);
  const { rows: [contact] } = await db.query("INSERT INTO contacts (workspace_id, display_name) VALUES ($1, $2) RETURNING id", [wsIds[i], key]);
  await db.query("INSERT INTO contact_channels (contact_id, channel_id, platform_sender_id) VALUES ($1, $2, $3)", [contact.id, channel.id, key]);
  const { rows: [row] } = await db.query("INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, last_message_at, last_inbound_at) VALUES ($1, $2, $3, 'facebook', now(), now()) RETURNING id", [wsIds[i], channel.id, contact.id]);
  await db.query("INSERT INTO messages (conversation_id, direction, platform_message_id, text) VALUES ($1, 'inbound', $2, $2)", [row.id, key]);
}

test.beforeAll(async () => {
  db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  for (const [i, email] of emails.entries()) {
    const { rows: [ws] } = await db.query("INSERT INTO workspaces (name, slug) VALUES ($1, $1) RETURNING id", [secret(i)]);
    const { rows: [user] } = await db.query("INSERT INTO users (email, password_hash) SELECT $1, password_hash FROM users WHERE email = 'admin@e2e.test' RETURNING id", [email]);
    await db.query("INSERT INTO workspace_members (user_id, workspace_id) VALUES ($1, $2)", [user.id, ws.id]);
    wsIds.push(ws.id);
    await db.query("INSERT INTO ai_generation_logs (workspace_id, kind, model, system_prompt, user_message, response, duration_ms) VALUES ($1, 'draft', 'gpt-5.2-mini', 'Be brief.', $2, $2, 100)", [ws.id, `${secret(i)} question`]);
    await conversation(i, "first");
  }
});

// The AI log in Activity is a PRO section.
test.beforeEach(({ page }) => setPro(page.request));

test.afterAll(async () => {
  await db.query("DELETE FROM channels WHERE workspace_id = ANY($1::uuid[])", [wsIds]);
  await db.query("DELETE FROM workspaces WHERE id = ANY($1::uuid[])", [wsIds]);
  await db.query("DELETE FROM users WHERE email = ANY($1)", [emails]);
  await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
  await db.end();
});

async function open(page: Page, path: string) {
  await page.context().clearCookies();
  await signIn(page, 0);
  await page.goto(path);
}
async function signInElsewhere(page: Page) {
  const tab = await page.context().newPage();
  await signIn(tab, 1);
  await tab.close();
  await page.bringToFront();
}

const notice = (page: Page) => page.getByRole("alertdialog", { name: "Different account signed in" });
const list = (page: Page) => page.locator("#conv-list-items");
const row = (page: Page) => list(page).locator(".conv-item", { hasText: `${secret(0)}-first` }).first();
const dmFilter = (page: Page) => page.locator("#conv-filter-form").getByRole("button", { name: "DMs", exact: true });
const refreshList = (page: Page) => page.evaluate(() => (window as unknown as { htmx: { trigger(e: Element, n: string): void } }).htmx.trigger(document.body, "conversation-updated"));

test("the inbox of an open page shows nothing of another account", async ({ page }, info) => {
  await open(page, "/inbox");
  await row(page).click();
  const reply = page.locator("#thread textarea");
  await reply.fill("typed and not sent");
  await signInElsewhere(page);
  for (const [name, act] of [["filter", () => dmFilter(page).click()], ["open", () => row(page).click()]] as const) {
    await act();
    await expect(notice(page)).toContainText("A different account is now signed in in this browser.");
    await expect(notice(page)).not.toContainText("Nothing was saved");
    await page.screenshot({ path: info.outputPath(`notice-${name}.png`) });
    await notice(page).getByRole("button", { name: "Close" }).click();
  }
  expect(await page.content()).not.toContain(secret(1));
  await expect(reply).toHaveValue("typed and not sent");
});

test("a search in Activity shows nothing of another account", async ({ page }) => {
  await open(page, "/activity?source=ai");
  await expect(page.locator("#data-list")).toContainText(`${secret(0)} question`);
  await signInElsewhere(page);
  await page.locator("#dl-search").pressSequentially("question");
  await expect(notice(page)).toContainText("A different account is now signed in in this browser.");
  expect(await page.content()).not.toContain(secret(1));
  await expect(page.locator("#dl-search")).toHaveValue("question");
});

test("with one account, reading and background refreshes work as before", async ({ page }) => {
  const { errors } = watchConsole(page);
  await open(page, "/inbox");
  await dmFilter(page).click();
  await row(page).click();
  await expect(page.locator("#thread")).toContainText(`${secret(0)}-first`);
  await conversation(0, "arrived");
  await refreshList(page);
  await expect(list(page)).toContainText(`${secret(0)}-arrived`);
  await page.goto("/activity?source=ai");
  await page.locator("#dl-search").pressSequentially("question");
  await expect(page).toHaveURL(/q=question/);
  await expect(page.locator("#data-list")).toContainText(`${secret(0)} question`);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(errors, errors.join("\n")).toEqual([]);
});

test("an update that arrives right after the list was redrawn still refreshes it", async ({ page }) => {
  await open(page, "/inbox");
  await expect(row(page)).toBeVisible();
  let reads = 0;
  page.on("request", request => { if (request.url().includes("/inbox/list")) reads++; });
  await page.evaluate(() => document.body.addEventListener("htmx:afterSwap", () => {
    setTimeout(() => (window as unknown as { htmx: { trigger(e: Element, n: string): void } }).htmx.trigger(document.body, "conversation-updated"));
  }, { once: true }));
  await dmFilter(page).click();
  await expect.poll(() => reads).toBe(2);
});

test("background refreshes of an outdated page open one notice", async ({ page }) => {
  await open(page, "/inbox");
  await expect(row(page)).toBeVisible();
  await signInElsewhere(page);
  const refresh = async () => {
    const answer = page.waitForResponse(response => response.url().includes("/inbox/list"));
    await refreshList(page);
    await answer;
  };
  await refresh();
  await refresh();
  await expect(notice(page)).toHaveCount(1);
  await expect(notice(page)).toBeVisible();
  await notice(page).getByRole("button", { name: "Close" }).click();
  await refresh();
  await expect(notice(page)).toBeHidden();
  // What the person does is answered every time: a click, and script reads made for them.
  for (const act of [
    () => dmFilter(page).click(),
    () => page.evaluate(() => { void (window as unknown as { htmx: { ajax(verb: string, path: string, to: object): Promise<void> } }).htmx.ajax("GET", location.href, { target: "#conv-panel", select: "#conv-panel", swap: "outerHTML" }); }),
    () => page.evaluate(() => fetch("/api/v1/media").then(response => response.status)),
  ]) {
    await act();
    await expect(notice(page)).toBeVisible();
    await notice(page).getByRole("button", { name: "Close" }).click();
  }
  expect(await page.content()).not.toContain(secret(1));
});
