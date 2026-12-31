import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { Client } from "pg";
import { E2E_DATABASE_URL } from "./env";
import { gotoOk, setPro, watchConsole } from "./helpers";

const PREFIX = "qsec";
let db: Client;
let workspaceId: string;
let channelId: string;

test.use({ timezoneId: "Europe/Warsaw" });

async function seed(status: string, caption: string, when: string, lastError: string | null = null): Promise<string> {
  const { rows: [d] } = await db.query(
    `INSERT INTO deliveries (workspace_id, channel_id, format, status, payload, scheduled_at, run_at, last_error)
     VALUES ($1, $2, 'text', $3, $4, ${when}, ${when}, $5) RETURNING id`,
    [workspaceId, channelId, status, { format: "text", media: [], caption }, lastError],
  );
  if (status === "scheduled") await db.query("select graphile_worker.add_job('publish',$1,job_key=>$2,run_at=>now()+interval '30 days')", [JSON.stringify({ postId: d.id }), `publish:${d.id}`]);
  return d.id;
}

test.beforeAll(async () => {
  db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  const { rows: [ch] } = await db.query<{ id: string; workspace_id: string }>("SELECT id, workspace_id FROM channels WHERE platform = 'facebook' LIMIT 1");
  workspaceId = ch!.workspace_id;
  channelId = ch!.id;
  const topics = ["Black Friday prices for the self-hosted course", "Webinar reminder: automations without monthly fees", "New lesson about backups on a small server", "Customer story: moving away from a paid inbox tool"];
  for (let i = 0; i < 44; i++) await seed("scheduled", `${PREFIX} ${topics[i % 4]} #${i}`, `now() + interval '${90 + i * 137} minutes'`);
  for (let i = 0; i < 30; i++) await seed("sent", `${PREFIX} ${topics[i % 4]} sent ${i}`, `now() - interval '${20 + i * 90} minutes'`);
  for (let i = 0; i < 8; i++) await seed("canceled", `${PREFIX} ${topics[i % 4]} canceled ${i}`, `now() - interval '${i + 1} days'`);
  await seed("failed", `${PREFIX} failed post`, "now() - interval '40 minutes'", "Token expired, reconnect the channel");
  await seed("failed", `${PREFIX} second failed post`, "now() - interval '2 hours'", "Provider returned 500");
  await seed("held", `${PREFIX} held post`, "now() - interval '3 hours'", "Rate limit, retry later");
});

test.afterAll(async () => {
  const { rows } = await db.query("SELECT id FROM deliveries WHERE workspace_id = $1 AND payload->>'caption' LIKE $2", [workspaceId, `${PREFIX} %`]);
  for (const r of rows) await db.query("select graphile_worker.remove_job($1)", [`publish:${r.id}`]);
  await db.query("DELETE FROM deliveries WHERE workspace_id = $1 AND payload->>'caption' LIKE $2", [workspaceId, `${PREFIX} %`]);
  await db.end();
});

const zoneCookie = (context: BrowserContext, baseURL: string) => context.addCookies([{ name: "ps_tz", value: encodeURIComponent("Europe/Warsaw"), url: baseURL }]);
const section = (page: Page, name: string) => page.locator(`[data-section="${name}"]`);
const rows = (page: Page, name: string) => section(page, name).locator(".q-row");
const wired = (page: Page) => page.waitForFunction(() => {
  const links = document.querySelectorAll("#data-list a[href]");
  return links.length > 0 && [...links].every((a) => a.closest("[hx-boost='false']") || "htmx-internal-data" in a);
});
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const captionOf = async (id: string) => (await db.query("SELECT payload->>'caption' AS c FROM deliveries WHERE id = $1", [id])).rows[0].c;

test("sections, days, more and the band read in order at 1440", async ({ page, request }) => {
  await setPro(request);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { errors } = watchConsole(page);
  // First visit without the zone cookie: the list is fetched again once, in the browser's zone, without a reload.
  expect((await page.context().cookies()).some((c) => c.name === "ps_tz")).toBe(false);
  const refreshed = page.waitForResponse((r) => r.request().headers()["hx-request"] === "true" && new URL(r.url()).pathname === "/queue");
  await gotoOk(page, "/queue");
  await refreshed;
  const names = await page.locator("[data-section]").evaluateAll((els) => els.map((e) => e.getAttribute("data-section")));
  expect(names).toEqual(["scheduled", "published", "canceled"]);
  await expect(page.locator(".q-band")).toContainText("3 posts need your attention");
  await expect(page.locator(".q-band")).toContainText("2 failed · 1 held");
  await expect(section(page, "canceled")).not.toHaveAttribute("open");

  // The zone cookie is in place and rows show local wall-clock times.
  const cookies = await page.context().cookies();
  expect(cookies.find((c) => c.name === "ps_tz")?.value).toBe(encodeURIComponent("Europe/Warsaw"));
  await expect(page.locator(".q-page")).toHaveAttribute("data-view-tz", "Europe/Warsaw");
  const first = rows(page, "scheduled").first();
  const local = await first.getAttribute("data-row").then(async (id) => (await db.query("SELECT to_char(scheduled_at AT TIME ZONE 'UTC' AT TIME ZONE 'Europe/Warsaw', 'HH24:MI') AS t FROM deliveries WHERE id = $1", [id])).rows[0].t);
  await expect(first.locator(".q-t")).toHaveText(local);

  await wired(page);
  await page.evaluate(() => { (window as unknown as { marker: boolean }).marker = true; });
  await expect(rows(page, "published")).toHaveCount(6);
  await section(page, "published").getByRole("link", { name: "Show 20 more" }).click();
  await expect(rows(page, "published")).toHaveCount(26);
  await expect(page).toHaveURL(/show_published=26/);
  expect(await page.evaluate(() => (window as unknown as { marker?: boolean }).marker)).toBe(true);

  await wired(page);
  const chip = section(page, "scheduled").locator(".q-daychip").nth(2);
  const dayCount = Number((await chip.locator("b").textContent())!.replace(/,/g, ""));
  await chip.click();
  await expect(page).toHaveURL(/day=/);
  await expect(chip).toHaveAttribute("aria-current", "true");
  await expect(rows(page, "scheduled")).toHaveCount(Math.min(dayCount, 12));

  await wired(page);
  await page.locator(".q-band").getByRole("link", { name: "Review" }).click();
  await expect(page).toHaveURL(/status=attention/);
  await expect(page.locator("#data-list")).toContainText("Token expired, reconnect the channel");
  await expect(page.locator('.dl-chip[aria-current="true"]')).toContainText("Needs attention");
  expect(await noOverflow(page)).toBe(true);
  expect(errors).toEqual([]);
});

test("the panel edits text and the menu cancels, without leaving the list", async ({ page, context }, testInfo) => {
  await zoneCookie(context, testInfo.project.use.baseURL!);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { errors } = watchConsole(page);
  const id = await seed("scheduled", `${PREFIX} edit me`, "now() + interval '10 minutes'");
  const victim = await seed("scheduled", `${PREFIX} cancel me`, "now() + interval '11 minutes'");
  // A Facebook feed post with one image, the shape Compose schedules.
  await db.query("UPDATE deliveries SET format='feed_post', payload = jsonb_build_object('format','feed_post','media',jsonb_build_array(jsonb_build_object('mediaId',gen_random_uuid())),'caption',payload->>'caption') WHERE id=$1", [id]);
  await gotoOk(page, "/queue");
  await wired(page);
  const row = page.locator(`#post-row-${id}`);
  await row.locator(".q-text").click();
  await expect(page).toHaveURL(new RegExp(`open=${id}`));
  const panel = page.locator(".dl-detail");
  await expect(panel).toBeVisible();
  await expect(row).toHaveAttribute("aria-current", "true");
  await panel.getByLabel("Text").fill(`${PREFIX} edited text`);
  await panel.getByRole("button", { name: "Save text" }).click();
  await expect(page.locator(".toasts")).toContainText("Text saved.");
  await expect(row.locator(".q-text")).toHaveText(`${PREFIX} edited text`);
  expect(await captionOf(id)).toBe(`${PREFIX} edited text`);
  await expect(page).toHaveURL(new RegExp(`open=${id}`));
  await expect(panel.locator(".q-chan")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(row.locator("a.dl-rowlink")).toBeFocused();

  await wired(page);
  const target = page.locator(`#post-row-${victim}`);
  await target.getByLabel("More actions").click();
  await target.getByRole("button", { name: "Cancel post" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel post" }).click();
  await expect(section(page, "scheduled").locator(`#post-row-${victim}`)).toHaveCount(0);
  await expect.poll(async () => (await db.query("SELECT status FROM deliveries WHERE id = $1", [victim])).rows[0].status).toBe("canceled");

  await wired(page);
  const again = page.locator(`#post-row-${id}`);
  await again.getByRole("button", { name: "Publish now" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Publish now" }).click();
  await expect.poll(async () => (await db.query("SELECT scheduled_at <= now() AT TIME ZONE 'UTC' AS due FROM deliveries WHERE id = $1", [id])).rows[0].due).toBe(true);
  await expect(page).not.toHaveURL(/publish-now/);
  expect(errors).toEqual([]);
});

test("a refused text keeps the list, the panel and the typed text", async ({ page, context }, testInfo) => {
  await zoneCookie(context, testInfo.project.use.baseURL!);
  const id = await seed("failed", `${PREFIX} too long later`, "now() - interval '1 minutes'", "Refused by the platform");
  await db.query("UPDATE deliveries SET format='feed_post', payload = payload || '{\"format\":\"feed_post\"}' WHERE id=$1", [id]);
  await gotoOk(page, `/queue?status=attention&open=${id}`);
  await wired(page);
  const panel = page.locator(".dl-detail");
  const row = page.locator(`#data-list tr[data-row="${id}"]`);
  await expect(row).toBeVisible();
  const typed = "x".repeat(70_000);
  await panel.getByLabel("Text").fill(typed);
  const answer = page.waitForResponse((r) => r.url().endsWith(`/queue/${id}/text`));
  await panel.getByRole("button", { name: "Save text" }).click();
  expect((await answer).status()).toBe(422);
  await expect(page.locator(".toasts")).toContainText("caption exceeds");
  await expect(row).toBeVisible();
  await expect(panel.getByLabel("Text")).toHaveValue(typed);
  await expect(panel.getByRole("button", { name: "Save text" })).toBeEnabled();
  expect(await captionOf(id)).toBe(`${PREFIX} too long later`);
  await db.query("DELETE FROM deliveries WHERE id=$1", [id]);
});

test("text typed into a post that has started publishing stays in the panel", async ({ page, context }, testInfo) => {
  await zoneCookie(context, testInfo.project.use.baseURL!);
  const id = await seed("scheduled", `${PREFIX} starts soon`, "now() + interval '12 minutes'");
  await gotoOk(page, `/queue?open=${id}`);
  await wired(page);
  const panel = page.locator(".dl-detail");
  await panel.getByLabel("Text").fill("Two lines\nof <b>typed</b> text");
  await db.query("UPDATE deliveries SET status='processing' WHERE id=$1", [id]);
  await panel.getByRole("button", { name: "Save text" }).click();
  await expect(panel.getByRole("alert")).toContainText("Your text is below in case you want to copy it.");
  await expect(panel.getByRole("alert").locator("p")).toHaveText("Two lines\nof <b>typed</b> text");
  await expect(panel.getByRole("button", { name: "Save text" })).toHaveCount(0);
  expect(await captionOf(id)).toBe(`${PREFIX} starts soon`);
  await db.query("DELETE FROM deliveries WHERE id=$1", [id]);
});

for (const height of [844, 667]) test(`a message covers no control of the panel on a ${height} px high phone`, async ({ page, context }, testInfo) => {
  await zoneCookie(context, testInfo.project.use.baseURL!);
  await page.setViewportSize({ width: 390, height });
  const id = await seed("scheduled", `${PREFIX} phone message`, "now() + interval '13 minutes'");
  await db.query("UPDATE deliveries SET format='feed_post', payload = payload || jsonb_build_object('format','feed_post','media',jsonb_build_array(jsonb_build_object('mediaId',gen_random_uuid()))) WHERE id=$1", [id]);
  await gotoOk(page, `/queue?open=${id}`);
  await wired(page);
  const panel = page.locator(".dl-detail");
  await panel.getByRole("button", { name: "Save text" }).click();
  await expect(page.locator(".toast")).toBeVisible();
  const covered = await page.evaluate(() => {
    const toast = document.querySelector(".toast")!.getBoundingClientRect();
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(".dl-detail button, .dl-detail a, .dl-detail textarea, .dl-detail summary")) {
      if (!el.checkVisibility()) continue; // inside a closed section
      el.scrollIntoView({ block: "nearest" });
      const box = el.getBoundingClientRect();
      if (box.bottom > toast.top && box.top < toast.bottom) out.push(el.textContent!.trim());
    }
    return out;
  });
  expect(covered).toEqual([]);
  await db.query("SELECT graphile_worker.remove_job($1)", [`publish:${id}`]);
  await db.query("DELETE FROM deliveries WHERE id=$1", [id]);
});

test("full list pages and phone layout stay usable", async ({ page, context }, testInfo) => {
  await zoneCookie(context, testInfo.project.use.baseURL!);
  await page.setViewportSize({ width: 390, height: 844 });
  const { errors } = watchConsole(page);
  await gotoOk(page, "/queue");
  expect(await noOverflow(page)).toBe(true);
  const firstRow = rows(page, "scheduled").first();
  await expect(firstRow.locator(".q-meta")).toBeVisible();
  await expect(firstRow.getByRole("button", { name: "Publish now" })).toBeHidden();
  const bounds = await firstRow.getByLabel("More actions").boundingBox();
  expect(bounds!.height).toBeGreaterThanOrEqual(44);
  await wired(page);
  await section(page, "published").getByRole("link", { name: "Open full list" }).click();
  await expect(page).toHaveURL(/status=published/);
  await expect(page.locator("#data-list tbody tr").first()).toBeVisible();
  const next = page.locator('a[rel="next"]');
  if (await next.count()) await expect(next).toHaveText("Older");
  expect(await noOverflow(page)).toBe(true);
  await wired(page);
  await page.locator("#data-list tbody tr a.dl-rowlink").first().click();
  await expect(page.locator(".dl-detail")).toBeVisible();
  await page.locator(".dl-close").click();
  await expect(page.locator(".dl-detail")).toBeHidden();
  expect(errors).toEqual([]);
});

/** Row actions that stick out of their cell (or grid row), or out of the card that clips them. */
const clippedActions = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll<HTMLElement>(".q-act .btn, .q-act .btn-ic")].flatMap((el) => {
    const box = el.getBoundingClientRect();
    if (!box.width) return [];
    const cell = el.closest("td, .q-row")!.getBoundingClientRect();
    const card = el.closest(".dl-table, .q-sec")!.parentElement!.getBoundingClientRect();
    const inside = box.left >= cell.left - 0.5 && box.right <= Math.min(cell.right, card.right) + 0.5;
    return inside ? [] : [`${el.textContent!.trim() || "menu"} ${Math.round(box.left)}-${Math.round(box.right)} cell ${Math.round(cell.left)}-${Math.round(cell.right)} card ${Math.round(card.right)}`];
  }));

test("row actions stay whole on every filter, also with a long channel name", async ({ page, context }, testInfo) => {
  await zoneCookie(context, testInfo.project.use.baseURL!);
  const { rows: [ch] } = await db.query("SELECT display_name FROM channels WHERE id = $1", [channelId]);
  await db.query("UPDATE channels SET display_name = $2 WHERE id = $1", [channelId, "The Extraordinarily Long Channel Name Of Our Company Page"]);
  const { rows: [tt] } = await db.query("INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status) VALUES ($1,'tiktok',$2,'TikTok review','x','w','active') RETURNING id", [workspaceId, `${PREFIX}-tt`]);
  try {
    await db.query("INSERT INTO deliveries (workspace_id, channel_id, format, status, tiktok_confirmation, payload, scheduled_at, run_at) VALUES ($1,$2,'video','held','required',$3,now(),now())", [workspaceId, tt.id, { format: "video", media: [], caption: `${PREFIX} review me` }]);
    const open = await seed("failed", `${PREFIX} long failed post`, "now() - interval '5 minutes'", "Graph API error 190: the access token has expired and must be renewed");
    for (const width of [1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      for (const query of ["", "?status=attention", "?status=scheduled", "?status=published", "?status=canceled", `?status=attention&open=${open}`, `?status=scheduled&open=${open}`]) {
        await gotoOk(page, `/queue${query}`);
        expect.soft(await clippedActions(page), `${width} ${query}`).toEqual([]);
        // The action column must not squeeze the relative time out of the problem list.
        if (query.includes("attention")) expect.soft(await page.locator("td:has(> .dl-when)").evaluateAll((tds) => tds.filter((td) => td.scrollWidth > td.clientWidth).length), `${width} ${query} When`).toBe(0);
      }
    }
  } finally {
    await db.query("UPDATE channels SET display_name = $2 WHERE id = $1", [channelId, ch.display_name]);
    await db.query("DELETE FROM deliveries WHERE channel_id = $1", [tt.id]);
    await db.query("DELETE FROM channels WHERE id = $1", [tt.id]);
  }
});

for (const [verb, label, message] of [["publish-now", "Publish now", "Post re-queued for publishing now"], ["cancel", "Cancel post", "Post canceled"]] as const) {
  test(`a double click on the ${label} confirmation runs once and stays on the list`, async ({ page, context }, testInfo) => {
    await zoneCookie(context, testInfo.project.use.baseURL!);
    await page.setViewportSize({ width: 1280, height: 800 });
    const { errors } = watchConsole(page);
    const id = await seed("scheduled", `${PREFIX} double ${verb}`, "now() + interval '3 minutes'");
    const sent: string[] = [];
    page.on("request", (r) => { if (new URL(r.url()).pathname.startsWith("/queue")) sent.push(`${r.method()} ${new URL(r.url()).pathname}`); });
    await gotoOk(page, "/queue");
    await wired(page);
    const row = page.locator(`#post-row-${id}`);
    if (verb === "cancel") await row.getByLabel("More actions").click();
    await row.getByRole("button", { name: label }).click();
    const confirm = page.getByRole("alertdialog").getByRole("button", { name: label });
    const box = (await confirm.boundingBox())!;
    const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
    const url = page.url();
    sent.length = 0;
    const done = page.waitForResponse((r) => new URL(r.url()).pathname === `/queue/${id}/${verb}`);
    await page.mouse.click(...at);
    // The gap of a human double click is the behaviour under test, not a wait for the app.
    await page.waitForTimeout(120);
    expect(await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest("a.dl-rowlink"), at), "a row link lies under the button").toBe(true);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    expect((await done).status()).toBe(200);
    await expect(page.locator(".toasts")).toContainText(message);
    expect(page.url()).toBe(url);
    await expect(page.locator(".dl-detail")).toBeHidden();
    expect(sent).toEqual([`POST /queue/${id}/${verb}`]);
    // The next single click works as usual.
    await wired(page);
    await rows(page, "scheduled").first().locator(".q-text").click();
    await expect(page.locator(".dl-detail")).toBeVisible();
    expect(errors).toEqual([]);
  });
}

for (const theme of ["dark", "light"] as const) {
  for (const [label, width, height] of [["desktop", 1440, 1000], ["phone", 390, 844]] as const) {
    test(`shots ${label} ${theme}`, async ({ page, context }, testInfo) => {
      await context.addCookies([{ name: "ps_theme", value: theme, url: testInfo.project.use.baseURL! }]);
      await zoneCookie(context, testInfo.project.use.baseURL!);
      await page.setViewportSize({ width, height });
      await gotoOk(page, "/queue");
      await page.screenshot({ path: testInfo.outputPath(`queue-${label}-${theme}.png`) });
      const id = await rows(page, "scheduled").first().getAttribute("data-row");
      await gotoOk(page, `/queue?open=${id}`);
      await page.screenshot({ path: testInfo.outputPath(`queue-panel-${label}-${theme}.png`) });
      await gotoOk(page, "/queue?status=attention");
      await page.screenshot({ path: testInfo.outputPath(`queue-attention-${label}-${theme}.png`) });
    });
  }
}

test("a stale Queue edit keeps the draft visible for copying", async ({ page }) => {
  const id = await seed("scheduled", `${PREFIX} original`, "now() + interval '10 minutes'");
  await gotoOk(page, `/queue?open=${id}`);
  await wired(page);
  const panel = page.locator(".dl-detail");
  await panel.getByLabel("Text").fill("my draft");
  await db.query(`UPDATE deliveries SET payload = payload || '{"caption":"newer"}' WHERE id=$1`, [id]);
  await panel.getByRole("button", { name: "Save text" }).click();
  await expect(panel.getByRole("alert")).toContainText("my draft");
  await expect(panel.getByLabel("Text")).toHaveValue("newer");
  expect(await captionOf(id)).toBe("newer");
});

test("a stale Content edit shows both versions and accepts a revised description", async ({ page }) => {
  const { rows: [item] } = await db.query(
    "INSERT INTO content (workspace_id, title) VALUES ($1, 'Concurrent edits') RETURNING id", [workspaceId]);
  try {
    const { rows: [post] } = await db.query(
      "INSERT INTO posts (workspace_id, content_id, platform, description, status) VALUES ($1, $2, 'facebook', 'original', 'planned') RETURNING id",
      [workspaceId, item.id]);
    const keys = [workspaceId, post.id];
    const stored = async () => (await db.query("SELECT description FROM posts WHERE workspace_id=$1 AND id=$2", keys)).rows[0].description;
    await gotoOk(page, `/content/${item.id}`);
    const card = page.locator(`#post-card-${post.id}`);
    const description = card.getByRole("textbox", { name: "Description" });
    const save = async () => {
      const response = page.waitForResponse(r => r.url().endsWith(`/posts/${post.id}/description`) && r.request().method() === "POST");
      await card.getByRole("button", { name: "Save", exact: true }).click();
      return (await response).status();
    };
    await card.getByRole("button", { name: "Edit" }).click();
    await description.fill("my draft");
    await db.query("UPDATE posts SET description='newer' WHERE workspace_id=$1 AND id=$2", keys);
    expect(await save()).toBe(409);
    const alert = card.getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("This post changed in the meantime");
    await expect(alert).toContainText("my draft");
    await expect(description).toHaveValue("newer");
    expect(await stored()).toBe("newer");

    await description.fill("revised");
    expect(await save()).toBe(200);
    await expect(card).toContainText("revised");
    await expect(alert).toHaveCount(0);
    expect(await stored()).toBe("revised");
  } finally {
    await db.query("DELETE FROM posts WHERE workspace_id=$1 AND content_id=$2", [workspaceId, item.id]);
    await db.query("DELETE FROM content WHERE workspace_id=$1 AND id=$2", [workspaceId, item.id]);
  }
});
