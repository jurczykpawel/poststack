import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { setPro } from "./helpers";

test.use({ launchOptions: { ignoreDefaultArgs: ["--disable-back-forward-cache"] } });

test("document visibility returns after a pageshow without a reload", async ({ page }) => {
  await page.goto("/content");
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await expect(page.locator("html")).toHaveCSS("visibility", "hidden");
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false })));
  await expect(page.locator("html")).toHaveCSS("visibility", "visible");
  await expect(page.locator("#main")).toBeVisible();
});

test("an open event stream finishes after signing out in another tab", async ({ page, context }) => {
  test.setTimeout(45_000);
  expect((await page.request.post("/api/auth/login", { data: { email: "admin@e2e.test", password: "e2e-password-123" } })).status()).toBe(200);
  await page.goto("/overview");
  await page.evaluate(() => {
    const source = new EventSource("/events/stream");
    document.documentElement.dataset.streamState = "connecting";
    source.addEventListener("ready", () => { document.documentElement.dataset.streamState = "ready"; });
    source.onerror = () => {
      source.close();
      document.documentElement.dataset.streamState = "finished";
    };
  });
  await expect(page.locator("html")).toHaveAttribute("data-stream-state", "ready");
  const otherTab = await context.newPage();
  try {
    await otherTab.goto("/overview");
    await otherTab.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(otherTab).toHaveURL(/\/login$/);
    await expect(page.locator("html")).toHaveAttribute("data-stream-state", "finished", { timeout: 25_000 });
    expect((await page.request.get("/events/stream")).status()).toBe(401);
  } finally {
    await otherTab.close();
  }
});

test("endpoint signing values are available on create and rotate responses", async ({ page }) => {
  await setPro(page.request);
  const create = await page.request.post("/webhooks/outbound", {
    headers: { "HX-Request": "true" }, form: { url: "https://hooks.example.test/one-time" },
  });
  expect(create.status()).toBe(200);
  const createdHtml = await create.text();
  const { data: rows } = await (await page.request.get("/api/v1/webhooks")).json();
  const id = rows.find((row: { url: string }) => row.url === "https://hooks.example.test/one-time").id;
  const first = createdHtml.match(/whsec_[a-f0-9]{48}/)![0];
  try {
    const initialRead = await page.request.get("/webhooks/outbound", { headers: { "HX-Request": "true" } });
    expect(await initialRead.text()).not.toContain(first);
    const rotated = await page.request.post(`/webhooks/outbound/${id}/rotate`, { headers: { "HX-Request": "true" } });
    const rotatedHtml = await rotated.text();
    const second = rotatedHtml.match(/whsec_[a-f0-9]{48}/)![0];
    expect(second).not.toBe(first);
    expect(rotatedHtml).not.toContain(first);
    const read = await page.request.get("/webhooks/outbound", { headers: { "HX-Request": "true" } });
    expect(await read.text()).not.toContain(second);
    await page.goto("/webhooks#outgoing");
    await page.getByRole("button", { name: "Outgoing", exact: true }).click();
    await expect(page.locator("#wh-outbound")).toContainText("https://hooks.example.test/one-time");
    expect(await page.locator("#wh-outbound").innerHTML()).not.toContain(second);
  } finally {
    expect((await page.request.delete(`/api/v1/webhooks/${id}`)).status()).toBe(204);
  }
});

for (const hx of [false, true]) {
  test(`history revisits use the current account (hx=${hx})`, async ({ page, context }) => {
    const db = new Client({ connectionString: E2E_DATABASE_URL });
    await db.connect();
    const wsIds: string[] = [];
    const userIds: string[] = [];
    const accounts: Array<{ email: string; contentId: string }> = [];
    async function login(tab: Page, email: string) {
      await tab.goto("/login");
      await tab.locator('[name="email"]').fill(email);
      await tab.locator('[name="password"]').fill("e2e-password-123");
      await tab.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(tab).toHaveURL(/\/inbox$/);
    }
    try {
      for (let i = 0; i < 2; i++) {
        const email = `${crypto.randomUUID()}@example.test`;
        const { rows: [ws] } = await db.query("INSERT INTO workspaces (name, slug) VALUES ($1, $1) RETURNING id", [crypto.randomUUID()]);
        wsIds.push(ws.id);
        const { rows: [user] } = await db.query("INSERT INTO users (email, password_hash) SELECT $1, password_hash FROM users WHERE email = 'admin@e2e.test' RETURNING id", [email]);
        userIds.push(user.id);
        await db.query("INSERT INTO workspace_members (user_id, workspace_id) VALUES ($1, $2)", [user.id, ws.id]);
        const { rows: [content] } = await db.query("INSERT INTO content (workspace_id, title, script) VALUES ($1, $2, $3) RETURNING id", [ws.id, `Account ${i}`, `Private account ${i} script`]);
        accounts.push({ email, contentId: content.id });
      }
      await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
      await context.clearCookies();
      await login(page, accounts[0].email);
      const privatePath = `/content/${accounts[0].contentId}`;
      const response = await page.goto(privatePath);
      expect(response!.headers()["cache-control"]).toContain("no-store");
      expect(await page.content()).toContain("Private account 0 script");
      if (hx) {
        await page.evaluate(() => {
          const a = document.createElement("a");
          a.id = "history-destination";
          a.textContent = "Open content list";
          a.setAttribute("hx-get", "/content");
          a.setAttribute("hx-target", "#main");
          a.setAttribute("hx-push-url", "true");
          document.body.append(a);
          (window as unknown as { htmx: { process(e: Element): void } }).htmx.process(a);
        });
        await page.locator("#history-destination").click();
        await expect(page).toHaveURL(/\/content$/);
        expect((await page.evaluate(() => localStorage.getItem("htmx-history-cache"))) ?? "").not.toContain("Private account 0 script");
      } else {
        await page.goto("/settings/api-keys");
      }
      const otherTab = await context.newPage();
      await otherTab.goto("/overview");
      await otherTab.getByRole("button", { name: "Sign out", exact: true }).click();
      await expect(otherTab).toHaveURL(/\/login$/);
      await login(otherTab, accounts[1].email);
      await page.goBack();
      await expect(page.locator("body")).not.toContainText("Private account 0 script");
      expect(await page.content()).not.toContain("Private account 0 script");
      expect((await page.request.get(privatePath)).status()).toBe(404);
      await otherTab.close();
    } finally {
      await db.query("DELETE FROM workspaces WHERE id = ANY($1::uuid[])", [wsIds]);
      await db.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [userIds]);
      await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
      await db.end();
    }
  });
}

test("dashboard documents and fragments carry their response policy", async ({ page }) => {
  for (const path of ["/content", "/settings/api-keys", "/activity?source=webhooks&platform=unknown-platform", "/engagement", "/insights"]) {
    for (const hx of [false, true]) {
      const response = await page.request.get(path, { headers: hx ? { "HX-Request": "true" } : {} });
      expect(response.status()).toBe(200);
      const headers = response.headers();
      expect(headers["cache-control"]).toContain("no-store");
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["content-security-policy"]).toContain("connect-src 'self'");
    }
  }
  const home = await page.request.get("/", { maxRedirects: 0 });
  expect(home.status()).toBe(302);
  const asset = await page.request.get("/static/dashboard-session.js");
  expect(asset.headers()["cache-control"]).toContain("public");
});

test("a tab opened under another account saves nothing and offers a reload", async ({ page, context }) => {
  const db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  const wsIds: string[] = [];
  const userIds: string[] = [];
  const emails: string[] = [];
  const otherTab = await context.newPage();
  async function signIn(email: string) {
    await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
    expect((await otherTab.request.post("/api/auth/login", { data: { email, password: "e2e-password-123" } })).status()).toBe(200);
  }
  const count = async (table: "brands" | "content") =>
    Number((await db.query(`SELECT count(*) FROM ${table} WHERE workspace_id = ANY($1::uuid[])`, [wsIds])).rows[0].count);
  const notice = page.getByRole("alertdialog", { name: "Different account signed in" });
  try {
    for (let i = 0; i < 2; i++) {
      const email = `${crypto.randomUUID()}@example.test`;
      const { rows: [ws] } = await db.query("INSERT INTO workspaces (name, slug) VALUES ($1, $1) RETURNING id", [crypto.randomUUID()]);
      const { rows: [user] } = await db.query("INSERT INTO users (email, password_hash) SELECT $1, password_hash FROM users WHERE email = 'admin@e2e.test' RETURNING id", [email]);
      await db.query("INSERT INTO workspace_members (user_id, workspace_id) VALUES ($1, $2)", [user.id, ws.id]);
      await db.query("INSERT INTO brands (workspace_id, key, name) VALUES ($1, 'tabs', 'Tabs brand')", [ws.id]);
      wsIds.push(ws.id); userIds.push(user.id); emails.push(email);
    }
    await context.clearCookies();

    // htmx form
    await signIn(emails[0]);
    await page.goto("/brands");
    await page.getByRole("button", { name: "Add brand" }).click();
    await page.locator('.brand-new-form [name="key"]').fill("second-tab");
    await page.locator('.brand-new-form [name="name"]').fill("Second tab brand");
    await signIn(emails[1]);
    await page.getByRole("button", { name: "Create brand" }).click();
    await expect(notice).toContainText("A different account is now signed in in this browser. Nothing was saved.");
    await expect(page.locator('.brand-new-form [name="name"]')).toHaveValue("Second tab brand");
    expect(await count("brands")).toBe(2);
    await expect(notice.getByRole("button", { name: "Close" })).toBeFocused();
    await notice.getByRole("button", { name: "Reload page" }).click();
    await expect(notice).toHaveCount(0);

    // plain form
    await signIn(emails[0]);
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: "Tabs brand", exact: true }).click();
    await page.getByLabel("Title (internal)").fill("Typed in the first tab");
    const caption = page.getByPlaceholder("Write the caption every channel shares…");
    await caption.fill("Caption to keep");
    await signIn(emails[1]);
    await page.locator("form.compose-form button[type='submit']").click();
    await expect(notice).toBeVisible();
    await expect(caption).toHaveValue("Caption to keep");
    expect(await count("content")).toBe(0);

    // the same account again: the open tab saves
    await notice.getByRole("button", { name: "Close" }).click();
    await signIn(emails[0]);
    await page.locator("form.compose-form button[type='submit']").click();
    await expect(page).toHaveURL(/\/content\/[0-9a-f-]{36}$/);
    expect(await count("content")).toBe(1);
  } finally {
    await db.query("DELETE FROM workspaces WHERE id = ANY($1::uuid[])", [wsIds]);
    await db.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [userIds]);
    await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
    await db.end();
  }
});

test.describe("an expired session", () => {
  const notice = (page: Page) => page.getByRole("alertdialog", { name: "Your session has expired" });
  async function expectNotice(page: Page) {
    await expect(notice(page)).toContainText("Nothing was saved. Sign in again in a new tab, then come back and save.");
  }
  async function signIn(page: Page, db: Client) {
    await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
    expect((await page.request.post("/api/auth/login", { data: { email: "admin@e2e.test", password: "e2e-password-123" } })).status()).toBe(200);
  }
  const count = async (db: Client, sql: string) => Number((await db.query(sql)).rows[0].count);
  let db: Client;
  test.beforeEach(async ({ page, context }) => {
    db = new Client({ connectionString: E2E_DATABASE_URL });
    await db.connect();
    // A session of its own: signing out in an earlier test ends the saved one.
    await context.clearCookies();
    await signIn(page, db);
    await setPro(page.request);
  });
  test.afterEach(async () => {
    await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
    await db.end();
  });

  test("keeps the open conversation and the typed reply until the same account signs in again", async ({ page, context }) => {
    test.setTimeout(60_000);
    const key = `expired-${crypto.randomUUID()}`;
    const { rows: [ws] } = await db.query("SELECT workspace_id AS id FROM workspace_members WHERE user_id = (SELECT id FROM users WHERE email = 'admin@e2e.test')");
    const channelId = (await db.query("INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status) VALUES ($1, 'facebook', $2, $2, 'x', 's', 'active') RETURNING id", [ws.id, key])).rows[0].id;
    try {
      const contactId = (await db.query("INSERT INTO contacts (workspace_id, display_name) VALUES ($1, $2) RETURNING id", [ws.id, key])).rows[0].id;
      await db.query("INSERT INTO contact_channels (contact_id, channel_id, platform_sender_id) VALUES ($1, $2, $3)", [contactId, channelId, key]);
      const cv = (await db.query("INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, last_message_at, last_inbound_at) VALUES ($1, $2, $3, 'facebook', now(), now()) RETURNING id", [ws.id, channelId, contactId])).rows[0].id;
      await db.query("INSERT INTO messages (conversation_id, direction, platform_message_id, text) VALUES ($1, 'inbound', $2, 'Hello')", [cv, key]);
      const sent = () => count(db, `SELECT count(*) FROM messages WHERE conversation_id = '${cv}' AND direction = 'outbound'`);
      await page.goto(`/inbox?open=${cv}`);
      const reply = page.locator("#thread textarea");
      const send = page.locator("#thread .reply-bar button[type=submit]");
      await reply.fill("Half written reply");
      await context.clearCookies();
      const polled = () => page.waitForResponse((r) => r.url().includes(`/inbox/${cv}/messages`), { timeout: 8_000 });
      await polled();
      await polled();
      await expect(page).toHaveURL(new RegExp(`open=${cv}`));
      await expect(reply).toHaveValue("Half written reply");
      await expect(page.locator("#thread-msgs")).toContainText("Hello");
      await expect(notice(page)).toHaveCount(0);
      await send.click();
      await expectNotice(page);
      await expect(reply).toHaveValue("Half written reply");
      expect(await sent()).toBe(0);
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.screenshot({ path: test.info().outputPath(`expired-${width}.png`) });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      const opened = context.waitForEvent("page");
      await notice(page).getByRole("button", { name: "Sign in" }).click();
      const loginTab = await opened;
      await expect(loginTab).toHaveURL(/\/login$/);
      await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
      await loginTab.locator('[name="email"]').fill("admin@e2e.test");
      await loginTab.locator('[name="password"]').fill("e2e-password-123");
      await loginTab.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(loginTab).toHaveURL(/\/inbox$/);
      await loginTab.close();
      await send.click();
      await expect.poll(sent).toBe(1);
    } finally {
      await db.query("DELETE FROM channels WHERE id = $1", [channelId]);
      await db.query("DELETE FROM contacts WHERE display_name = $1", [key]);
    }
  });

  test("keeps the Add brand sheet", async ({ page, context }) => {
    const brands = () => count(db, "SELECT count(*) FROM brands WHERE key = 'expired-brand'");
    try {
      await page.goto("/brands");
      await page.getByRole("button", { name: "Add brand" }).click();
      await page.locator('.brand-new-form [name="key"]').fill("expired-brand");
      await page.locator('.brand-new-form [name="name"]').fill("Expired brand");
      await context.clearCookies();
      await page.getByRole("button", { name: "Create brand" }).click();
      await expectNotice(page);
      await expect(page.locator('.brand-new-form [name="name"]')).toHaveValue("Expired brand");
      expect(await brands()).toBe(0);
      await notice(page).getByRole("button", { name: "Close" }).click();
      await signIn(page, db);
      await page.getByRole("button", { name: "Create brand" }).click();
      await expect.poll(brands).toBe(1);
    } finally {
      await db.query("DELETE FROM brands WHERE key = 'expired-brand'");
    }
  });

  test("refuses a media upload sent with fetch", async ({ page, context }) => {
    const media = () => count(db, "SELECT count(*) FROM media");
    await page.goto("/compose");
    const before = await media();
    await context.clearCookies();
    await page.locator('input[type="file"]').first().setInputFiles({ name: "a.png", mimeType: "image/png", buffer: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) });
    await expectNotice(page);
    expect(await media()).toBe(before);
  });

  test("keeps the Compose form and saves it after signing in again", async ({ page, context }) => {
    const content = () => count(db, "SELECT count(*) FROM content WHERE title = 'Typed before expiry'");
    try {
      await page.goto("/compose");
      await page.getByRole("button", { name: "Brand", exact: true }).click();
      await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
      await page.getByLabel("Title (internal)").fill("Typed before expiry");
      const caption = page.getByPlaceholder("Write the caption every channel shares…");
      await caption.fill("Caption to keep");
      await context.clearCookies();
      await page.locator("form.compose-form button[type='submit']").click();
      await expectNotice(page);
      await expect(caption).toHaveValue("Caption to keep");
      await expect(page).toHaveURL(/\/compose$/);
      expect(await content()).toBe(0);
      await notice(page).getByRole("button", { name: "Close" }).click();
      await signIn(page, db);
      await page.locator("form.compose-form button[type='submit']").click();
      await expect(page).toHaveURL(/\/content\/[0-9a-f-]{36}$/);
      expect(await content()).toBe(1);
    } finally {
      await db.query("DELETE FROM content WHERE title = 'Typed before expiry'");
    }
  });

  test("still sends a clicked link to the sign-in page", async ({ page, context }) => {
    await page.goto("/overview");
    await context.clearCookies();
    await page.locator('.sidebar a[href="/brands"]').click();
    await expect(page).toHaveURL(/\/login/);
  });
});

test.describe("history entries after a different account signed in", () => {
  const TYPED = "typed-by-the-first-account";
  const run = crypto.randomUUID().slice(0, 8);
  const emails = [`entry-a-${run}@example.test`, `entry-b-${run}@example.test`];
  const brands = [`Brand A ${run}`, `Brand B ${run}`];
  const wsIds: string[] = [];
  let db: Client;
  async function signIn(tab: Page, email: string) {
    await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
    await tab.context().clearCookies();
    expect((await tab.request.post("/api/auth/login", { data: { email, password: "e2e-password-123" } })).status()).toBe(200);
  }
  test.beforeAll(async () => {
    db = new Client({ connectionString: E2E_DATABASE_URL });
    await db.connect();
    for (const [i, email] of emails.entries()) {
      const { rows: [ws] } = await db.query("INSERT INTO workspaces (name, slug) VALUES ($1, $1) RETURNING id", [crypto.randomUUID()]);
      const { rows: [user] } = await db.query("INSERT INTO users (email, password_hash) SELECT $1, password_hash FROM users WHERE email = 'admin@e2e.test' RETURNING id", [email]);
      await db.query("INSERT INTO workspace_members (user_id, workspace_id) VALUES ($1, $2)", [user.id, ws.id]);
      await db.query("INSERT INTO brands (workspace_id, key, name) VALUES ($1, $2, $3)", [ws.id, `entry-${i}`, brands[i]]);
      wsIds.push(ws.id);
    }
  });
  test.afterAll(async () => {
    await db.query("DELETE FROM workspaces WHERE id = ANY($1::uuid[])", [wsIds]);
    await db.query("DELETE FROM users WHERE email = ANY($1)", [emails]);
    await db.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:login:%'");
    await db.end();
  });
  test.beforeEach(async ({ page }) => {
    // The license belongs to the instance, so its admin sets it.
    await signIn(page, "admin@e2e.test");
    await setPro(page.request);
    await signIn(page, emails[0]);
  });

  async function switchAccount(page: Page) {
    const tab = await page.context().newPage();
    await signIn(tab, emails[1]);
    await tab.close();
    await page.bringToFront();
  }
  async function back(page: Page, path: RegExp) {
    await page.goBack();
    await expect(page).toHaveURL(path);
    await page.waitForLoadState("networkidle");
  }
  const ruleForm = (page: Page) => page.locator('form[hx-post="/rules"]');
  async function typeRule(page: Page) {
    await page.goto("/rules");
    await page.getByText("+ New rule").click();
    await ruleForm(page).locator('[name="name"]').fill(TYPED);
    await ruleForm(page).locator('[name="keywords"]').fill("price");
    await ruleForm(page).locator('textarea[name="text"]').fill(TYPED);
  }
  // No control of the page holds text from before.
  const leftovers = (page: Page) => page.evaluate(typed =>
    [...document.querySelectorAll<HTMLInputElement>("input, textarea, select")].filter(e => e.value.includes(typed)).map(e => e.name || e.id), TYPED);
  // "input" keeps Alpine state in step, as typing does.
  const fillEverything = (page: Page) => page.evaluate(typed => {
    const fields = document.querySelectorAll<HTMLInputElement>("main :is(input:not([type]), input[type=text], input[type=url], input[type=search], textarea)");
    for (const field of fields) { field.value = typed; field.dispatchEvent(new Event("input", { bubbles: true })); }
    return fields.length;
  }, TYPED);

  async function conversation() {
    const key = `history-${crypto.randomUUID()}`;
    const channelId = (await db.query("INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status) VALUES ($1, 'facebook', $2, $2, 'x', 's', 'active') RETURNING id", [wsIds[0], key])).rows[0].id;
    const contactId = (await db.query("INSERT INTO contacts (workspace_id, display_name) VALUES ($1, $2) RETURNING id", [wsIds[0], key])).rows[0].id;
    await db.query("INSERT INTO contact_channels (contact_id, channel_id, platform_sender_id) VALUES ($1, $2, $3)", [contactId, channelId, key]);
    const cv = (await db.query("INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, last_message_at, last_inbound_at) VALUES ($1, $2, $3, 'facebook', now(), now()) RETURNING id", [wsIds[0], channelId, contactId])).rows[0].id;
    await db.query("INSERT INTO messages (conversation_id, direction, platform_message_id, text) VALUES ($1, 'inbound', $2, 'Hello')", [cv, key]);
    return cv;
  }

  test("pagehide forgets a cleared inbox reply", async ({ page }) => {
    const cv = await conversation();
    await page.goto(`/inbox?open=${cv}`);
    const reply = page.locator(`#reply-text-${cv}`);
    await reply.fill(TYPED);
    const hide = () => page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      return history.state;
    });
    expect((await hide()).psReply.text).toBe(TYPED);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow")));
    await reply.clear();
    expect(await hide()).not.toHaveProperty("psReply");
  });

  for (const width of [1440, 390]) {
    test(`Back restores an unsent inbox reply (${width}px)`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      const cv = await conversation();
      const other = await conversation();
      const reply = page.locator(`#reply-text-${cv}`);
      await page.goto(`/inbox?open=${cv}`);
      await reply.fill(TYPED);
      await page.goto(`/inbox?open=${other}`);
      await expect(page.locator(`#reply-text-${other}`)).toHaveValue("");
      await page.goto("/content");
      await back(page, /inbox/);
      await back(page, /inbox/);
      await expect(reply).toHaveValue(TYPED);
      await page.screenshot({ path: info.outputPath(`reply-${width}.png`) });
      await page.locator("#thread .reply-bar button[type=submit]").click();
      await expect(reply).toHaveValue("");
      await page.goto("/content");
      await back(page, /inbox/);
      await expect(reply).toHaveValue("");
      await reply.fill(TYPED);
      await page.goto("/content");
      await switchAccount(page);
      await back(page, /inbox/);
      expect(await leftovers(page)).toEqual([]);
      expect(JSON.stringify(await page.evaluate(() => history.state))).not.toContain(TYPED);
    });
  }

  for (const width of [1440, 390]) {
    test(`Back shows an empty rule form (${width}px)`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await typeRule(page);
      await page.goto("/content");
      await switchAccount(page);
      await back(page, /\/rules$/);
      await page.getByText("+ New rule").click();
      for (const field of ['[name="name"]', '[name="keywords"]', 'textarea[name="text"]']) await expect(ruleForm(page).locator(field)).toHaveValue("");
      expect(await leftovers(page)).toEqual([]);
      await page.screenshot({ path: info.outputPath(`after-back-${width}.png`), fullPage: true });
    });
  }

  test("Back shows an empty Compose with the current account's brands", async ({ page }) => {
    await page.goto("/compose");
    await page.getByRole("button", { name: "Brand", exact: true }).click();
    await page.getByRole("option", { name: brands[0], exact: true }).click();
    await page.getByLabel("Title (internal)").fill(TYPED);
    const caption = page.getByPlaceholder("Write the caption every channel shares…");
    await caption.fill(TYPED);
    await page.goto("/content");
    await switchAccount(page);
    await back(page, /\/compose$/);
    await expect(caption).toHaveValue("");
    await expect(page.getByLabel("Title (internal)")).toHaveValue("");
    await expect(page.locator("body")).not.toContainText(brands[0]);
    expect(await leftovers(page)).toEqual([]);
  });

  test("Back without another sign-in brings the typed text back", async ({ page }) => {
    await typeRule(page);
    await page.goto("/content");
    await back(page, /\/rules$/);
    await page.getByText("+ New rule").click();
    await expect(ruleForm(page).locator('[name="name"]')).toHaveValue(TYPED);
    await expect(ruleForm(page).locator('textarea[name="text"]')).toHaveValue(TYPED);
  });

  test("Forward, a reload and an in-page anchor entry load the current account's page", async ({ page }) => {
    await page.goto("/content");
    await typeRule(page);
    await page.evaluate(() => { location.hash = "main"; });
    await page.goBack();
    await expect(page).toHaveURL(/\/rules$/);
    await page.goForward();
    await page.goto("/content");
    await switchAccount(page);
    await back(page, /\/rules(#main)?$/);
    expect(await leftovers(page)).toEqual([]);
    await page.reload();
    expect(await leftovers(page)).toEqual([]);
    await page.goForward();
    await page.waitForLoadState("networkidle");
    expect(await leftovers(page)).toEqual([]);
  });

  test("an entry added by an in-page swap loads the current account's page", async ({ page }) => {
    await page.goto("/content");
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<a id="swap" href="/content" hx-get="/content?status=draft" hx-target="#main" hx-push-url="true">Drafts</a>');
      (window as unknown as { htmx: { process(e: Element): void } }).htmx.process(document.querySelector("#swap")!);
    });
    await page.locator("#swap").click();
    await expect(page).toHaveURL(/\/content\?status=draft$/);
    await page.waitForLoadState("networkidle");
    expect(await fillEverything(page)).toBeGreaterThan(0);
    await page.goto("/overview");
    await switchAccount(page);
    await back(page, /\/content\?/);
    expect(await leftovers(page)).toEqual([]);
  });

  test("the outdated document is dropped before it shows any field", async ({ page }) => {
    // Each document notes on leaving how many controls it had come to show.
    await page.addInitScript(() => window.addEventListener("pagehide", () => {
      sessionStorage.setItem("left", `${sessionStorage.getItem("left") ?? ""}${location.pathname}:${document.querySelectorAll("input, textarea").length};`);
    }));
    await typeRule(page);
    await page.goto("/content");
    await switchAccount(page);
    await page.evaluate(() => sessionStorage.removeItem("left"));
    await back(page, /\/rules$/);
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem("left"))).toMatch(/\/rules:0;/);
    expect(await leftovers(page)).toEqual([]);
  });
});
