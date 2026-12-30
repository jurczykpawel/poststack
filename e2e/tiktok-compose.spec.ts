import { test, expect, type Page } from "@playwright/test";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "pg";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { E2E_DATABASE_URL, serverEnv } from "./env";
import { setPro, watchConsole } from "./helpers";

const video = readFileSync("e2e/fixtures/tiktok-preview.mp4");

function token(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(serverEnv().ENCRYPTION_KEY).digest(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ access_token: value })), cipher.final()]);
  return [iv.toString("hex"), cipher.getAuthTag().toString("hex"), encrypted.toString("hex")].join(":");
}
async function creatorToken(value: string) {
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try { await client.query("UPDATE channels SET token_encrypted=$1 WHERE platform_id='tt_e2e_1'", [token(value)]); }
  finally { await client.end(); }
}
async function openComposer(page: Page) {
  await page.goto("/compose");
  await page.getByRole("button", { name: "Brand", exact: true }).click();
  await page.getByRole("option", { name: "E2E Brand", exact: true }).click();
  await expect(page.getByRole("region", { name: "TikTok publishing" })).toBeVisible();
  // Choose only TikTok, preserving the account resolved from the brand.
  await page.locator(".target").filter({ hasText: "Facebook" }).click();
  await page.locator(".target").filter({ hasText: "Instagram" }).click();
  await page.getByLabel("Title (internal)").fill("TikTok browser test");
  await page.getByLabel("Media URL", { exact: true }).fill("https://cdn.example.test/tt3.mp4");
  await page.getByLabel("TikTok delivery").selectOption("direct");
  await page.getByLabel("TikTok caption", { exact: true }).fill("Reviewed TikTok caption");
}

test.beforeEach(async ({ page }) => {
  await page.route("https://cdn.example.test/**", (route) => route.fulfill({ status: 200, contentType: "video/mp4", body: video }));
});

test.beforeAll(async ({ request }) => {
  await setPro(request);
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    await client.query(`INSERT INTO media (workspace_id, checksum, storage_key, url, kind, mime, size, duration_sec, width, height, status)
      SELECT id, $1, 'tt3.mp4', 'https://cdn.example.test/tt3.mp4', 'video', 'video/mp4', $2, 1, 160, 284, 'ready' FROM workspaces LIMIT 1 ON CONFLICT (workspace_id, checksum) DO NOTHING`,
      [createHash("sha256").update(video).digest("hex"), video.length]);
  } finally { await client.end(); }
});

test("TikTok inherited caption and explicit audience choices", async ({ page }) => {
  await creatorToken("available");
  await openComposer(page);
  const panel = page.getByRole("region", { name: "TikTok publishing" });
  const hint = panel.locator(".card-hint").filter({ hasText: "Inherited caption:" });
  await expect(hint).toBeHidden();
  await page.getByPlaceholder("Write the caption every channel shares…").fill("Shared caption");
  await page.getByLabel("TikTok caption", { exact: true }).fill("");
  await expect(hint).toHaveText("Inherited caption: Shared caption");
  await expect(hint).toBeVisible();
  await page.getByLabel("TikTok caption", { exact: true }).fill("Own caption");
  await expect(hint).toBeHidden();
  const privacy = page.getByLabel("TikTok privacy");
  await expect(privacy).toHaveValue("");
  await expect(privacy.locator("option")).toHaveText(["Select who can view", "Everyone", "Friends", "Only me"]);
  console.log("TTCAP1 audience measurement", await privacy.evaluate(el => ({ value: (el as HTMLSelectElement).value, selectedIndex: (el as HTMLSelectElement).selectedIndex, options: Array.from((el as HTMLSelectElement).options, o => o.value) })));
});

test("public TikTok composer preview", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 3200 });
  const dir = mkdtempSync(join(tmpdir(), "poststack-demo-"));
  let demoVideo: Buffer;
  try {
    const path = join(dir, "demo.mp4");
    const sharp = (await import("sharp")).default;
    const frame = join(dir, "frame.png");
    await sharp(Buffer.from(`<svg width="360" height="640" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#163b48"/><stop offset="1" stop-color="#8dbcae"/></linearGradient></defs><rect width="360" height="640" fill="url(#g)"/><circle cx="290" cy="160" r="140" fill="white" opacity=".1"/><rect x="35" y="260" width="290" height="120" rx="24" fill="#163b48" opacity=".35"/><text x="180" y="330" text-anchor="middle" font-family="sans-serif" font-size="28" fill="white">PostStack demo</text></svg>`)).png().toFile(frame);
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-loop", "1", "-i", frame, "-t", "2", "-r", "24", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", path]);
    demoVideo = readFileSync(path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  await page.route("https://cdn.example.test/tt3.mp4", route => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), demoVideo.length - 1) : demoVideo.length - 1;
    return route.fulfill({ status: range ? 206 : 200, contentType: "video/mp4",
      headers: { "accept-ranges": "bytes", ...(range ? { "content-range": `bytes ${start}-${end}/${demoVideo.length}` } : {}) },
      body: demoVideo.subarray(start, end + 1) });
  });
  await creatorToken("public-demo");
  await openComposer(page);
  await page.getByRole("button", { name: "Publish now", exact: true }).click();
  await page.getByLabel("TikTok privacy").selectOption("SELF_ONLY");
  const panel = page.getByRole("region", { name: "TikTok publishing" });
  await expect(panel.getByText("Demo Creator", { exact: true })).toBeVisible();
  await expect(panel.getByLabel("Allow Duet", { exact: true })).toBeEnabled();
  await panel.getByLabel("I confirm this TikTok submission with these settings.").check();
  await expect(page.locator('button[type="submit"]')).toBeEnabled();
  const preview = panel.getByLabel("TikTok video preview");
  await preview.evaluate((el) => (el as HTMLVideoElement).play());
  await expect.poll(() => preview.evaluate((el) => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
  await preview.evaluate((el) => { const video = el as HTMLVideoElement; video.pause(); video.currentTime = 0.5; });
  await expect.poll(() => preview.evaluate((el) => (el as HTMLVideoElement).seeking)).toBe(false);
  await expect(preview).toHaveJSProperty("videoWidth", 360);
  await expect(preview).toHaveJSProperty("currentTime", 0.5);
  const review = panel.getByText("Until this app passes TikTok review", { exact: false });
  await expect(review).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  if (process.env.PUBLIC_SITE_SCREENSHOT) {
    // Omit this notice only from the public illustration; the product keeps it.
    await review.evaluate(el => { (el as HTMLElement).style.display = "none"; });
    await expect(review).toBeHidden();
    const sharp = (await import("sharp")).default;
    await sharp(await panel.screenshot({ animations: "disabled" })).webp({ quality: 85 }).toFile(process.env.PUBLIC_SITE_SCREENSHOT);
  }
});

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  test(`TikTok choices, preview and scheduled consent at ${viewport.width}`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await creatorToken("available");
    await openComposer(page);
    const panel = page.getByRole("region", { name: "TikTok publishing" });
    await expect(panel.getByText("TT3 Creator", { exact: true })).toBeVisible();
    const privacy = page.getByLabel("TikTok privacy");
    await expect(privacy).toHaveValue("");
    for (const interaction of ["Comment", "Duet", "Stitch"]) await expect(panel.getByLabel(`Allow ${interaction}`, { exact: true })).not.toBeChecked();
    await expect(panel.getByLabel("Allow Comment", { exact: true })).toBeDisabled();
    await expect(panel.getByLabel("Allow Stitch", { exact: true })).toBeDisabled();
    await expect(panel.getByLabel("Allow Duet", { exact: true })).toBeEnabled();
    await expect(panel.getByLabel("Allow Comment", { exact: true })).toHaveAttribute("title", /TikTok account settings/);
    await panel.getByLabel("Allow Duet", { exact: true }).check();
    await expect(panel.getByLabel("Commercial Content Disclosure", { exact: true })).not.toBeChecked();
    await panel.getByLabel("Commercial Content Disclosure", { exact: true }).check();
    await page.getByRole("button", { name: "Schedule", exact: true }).click();
    const schedule = page.locator('input[type="datetime-local"]');
    await schedule.fill("2030-01-15T14:30");
    const submit = page.locator('button[type="submit"]');
    await expect(submit).toBeDisabled();
    await privacy.selectOption("SELF_ONLY");
    await expect(panel.getByLabel("Branded content", { exact: true })).toBeDisabled();
    await privacy.selectOption("PUBLIC_TO_EVERYONE");
    await panel.getByLabel("Your brand", { exact: true }).check();
    await expect(panel.getByText("Promotional content", { exact: true })).toBeVisible();
    await panel.getByLabel("Branded content", { exact: true }).check();
    await expect(panel.getByText("Paid partnership", { exact: true })).toBeVisible();
    const onlyMe = privacy.locator('option[value="SELF_ONLY"]');
    await expect(onlyMe).toHaveJSProperty("disabled", true);
    await expect(onlyMe).toHaveAttribute("title", "Branded content visibility cannot be set to private");
    await expect(panel.getByRole("link", { name: "Music Usage Confirmation" })).toBeVisible();
    await expect(panel.getByRole("link", { name: "Branded Content Policy" })).toBeVisible();
    await expect(panel.getByText(/Publishes automatically on/)).toContainText(/2030.*with these settings/);
    await expect(panel.getByText(/Publishes automatically on/)).toContainText(/\([A-Za-z_]+\/[A-Za-z_]+\)|\(UTC\)/);
    await expect(panel.getByLabel("TikTok video preview")).toHaveAttribute("controls", "");
    await expect(panel.getByLabel("TikTok video preview")).toHaveAttribute("src", "https://cdn.example.test/tt3.mp4");
    await expect.poll(() => panel.getByLabel("TikTok video preview").evaluate((el) => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1);
    await expect(panel.getByLabel("TikTok video preview").locator("img,canvas,svg")).toHaveCount(0);
    await expect(panel.getByText(/Processing may take a few minutes/)).toBeVisible();
    const consent = panel.getByLabel("I confirm this TikTok submission with these settings.");
    await consent.check();
    await expect(submit).toBeEnabled();
    await schedule.fill("2030-01-15T15:30");
    await expect(consent).not.toBeChecked();
    await expect(submit).toBeDisabled();
    await consent.check();
    await page.getByLabel("TikTok caption", { exact: true }).fill("Final reviewed caption");
    await expect(consent).not.toBeChecked();
    await consent.check();
    await page.screenshot({ path: testInfo.outputPath(`compose-${viewport.width}.png`), fullPage: true });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await submit.click();
    await expect(page).toHaveURL(/\/content\/[\w-]+$/);
    const client = new Client({ connectionString: E2E_DATABASE_URL });
    await client.connect();
    try {
      const { rows } = await client.query(`SELECT p.*, d.payload FROM posts p JOIN deliveries d ON d.id=p.delivery_id WHERE p.content_id=$1`, [page.url().split("/").pop()]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "scheduled", tiktok_publish_mode: "direct", tiktok_privacy_level: "PUBLIC_TO_EVERYONE", tiktok_disable_comment: true, tiktok_disable_duet: false, tiktok_disable_stitch: true, tiktok_brand_content_toggle: true, tiktok_brand_organic_toggle: true });
      expect(rows[0].payload.caption).toBe("Final reviewed caption");
      const audit = await client.query("SELECT * FROM audit_logs WHERE target_id=$1 AND action='tiktok.submission_confirmed'", [rows[0].content_id]);
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0].metadata.mode).toBe("schedule");
    } finally { await client.end(); }
    expect(errors).toEqual([]);
  });

  test(`TikTok cannot-post at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await creatorToken("cannot-post");
    await openComposer(page);
    await page.getByRole("button", { name: "Publish now", exact: true }).click();
    const panel = page.getByRole("region", { name: "TikTok publishing" });
    await expect(panel.getByText(/Try again later/)).toBeVisible();
    await panel.getByLabel("I confirm this TikTok submission with these settings.").check();
    await expect(page.locator('button[type="submit"]')).toBeDisabled();
  });
}

for (const width of [1440, 390]) {
  test(`held TikTok confirmation and processing at ${width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await creatorToken("available");
    const client = new Client({ connectionString: E2E_DATABASE_URL });
    await client.connect();
    let id = "";
    try {
      const { rows } = await client.query(`INSERT INTO deliveries (workspace_id,channel_id,format,status,tiktok_confirmation,payload,scheduled_at,last_error)
        SELECT c.workspace_id,c.id,'video','held','required',jsonb_build_object('format','video','caption','Scheduled caption','media',jsonb_build_array(jsonb_build_object('mediaId',m.id)),'options',jsonb_build_object('publishMode','direct','privacyLevel','SELF_ONLY')),now(),'TikTok settings changed. Review and confirm again.'
        FROM channels c JOIN media m ON m.workspace_id=c.workspace_id AND m.url='https://cdn.example.test/tt3.mp4' WHERE c.platform_id='tt_e2e_1' LIMIT 1 RETURNING id`);
      id = rows[0].id;
      await page.goto(`/queue/${id}`);
      await page.getByRole("link", { name: "Review TikTok settings" }).click();
      const panel = page.getByRole("region", { name: "TikTok publishing" });
      await expect(panel.getByText("TT3 Creator", { exact: true })).toBeVisible();
      await expect(page.locator(".nav-locked")).toHaveCount(0);
      await expect(page.getByLabel("TikTok privacy")).toHaveValue("");
      await expect(panel.getByLabel("Allow Comment", { exact: true })).not.toBeChecked();
      await expect(panel.getByLabel("Allow Comment", { exact: true })).toBeDisabled();
      const submit = page.getByRole("button", { name: "Publish now", exact: true });
      await expect(submit).toBeDisabled();
      await page.getByLabel("TikTok privacy").selectOption("SELF_ONLY");
      await page.getByLabel("TikTok caption", { exact: true }).fill("Current confirmed caption");
      await panel.getByLabel("I confirm this TikTok submission with these settings.").check();
      await expect(submit).toBeEnabled();
      await page.getByLabel("TikTok caption", { exact: true }).fill("Final confirmed caption");
      await expect(submit).toBeDisabled();
      await panel.getByLabel("I confirm this TikTok submission with these settings.").check();
      const preview = panel.getByLabel("TikTok video preview");
      await preview.evaluate((el) => (el as HTMLVideoElement).play());
      await expect.poll(() => preview.evaluate((el) => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
      await preview.evaluate((el) => (el as HTMLVideoElement).pause());
      await expect(submit).toBeEnabled();
      await expect(panel.getByLabel("I confirm this TikTok submission with these settings.")).toBeChecked();
      await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.scrollTo(0, 0); });
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
      await page.screenshot({ path: testInfo.outputPath(`confirmation-${width}.png`), fullPage: true, animations: "disabled" });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await submit.click();
      await expect(page).toHaveURL(new RegExp(`/queue/${id}$`));
      const saved = await client.query("SELECT status,tiktok_confirmation,payload FROM deliveries WHERE id=$1", [id]);
      expect(saved.rows[0]).toMatchObject({ status: "scheduled", tiktok_confirmation: "confirmed", payload: { caption: "Final confirmed caption", options: { privacyLevel: "SELF_ONLY", disableComment: true } } });
      await client.query("UPDATE deliveries SET status='processing',provider_handle='tt-processing-1' WHERE id=$1", [id]);
      await page.reload();
      await expect(page.locator("#post-detail-head").getByText("processing", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`processing-${width}.png`), fullPage: true, animations: "disabled" });
      expect(errors).toEqual([]);
    } finally {
      if (id) await client.query("DELETE FROM deliveries WHERE id=$1", [id]);
      await client.end();
    }
  });
}

test("TikTok photo post: photo settings, verified prefix and scheduled consent", async ({ page }) => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  await page.route("https://*.example.test/*.png", (route) => route.fulfill({ status: 200, contentType: "image/png", body: png }));
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await creatorToken("available");
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    for (const url of ["https://cdn.example.test/photo-in.png", "https://elsewhere.example.test/photo-out.png"]) {
      await client.query(`INSERT INTO media (workspace_id, checksum, storage_key, url, kind, mime, size, width, height, status)
        SELECT id, $1, 'p.png', $2, 'image', 'image/png', $3, 1, 1, 'ready' FROM workspaces LIMIT 1 ON CONFLICT (workspace_id, checksum) DO NOTHING`,
        [createHash("sha256").update(url).digest("hex"), url, png.length]);
    }
    const fill = async (url: string) => {
      await openComposer(page);
      await page.getByLabel("Media URL", { exact: true }).fill(url);
      await page.locator("label.fld").filter({ has: page.locator("select[aria-label='Content type']") }).locator("button.ps-trigger").click();
      await page.getByRole("option", { name: "Image", exact: true }).click();
      await expect(page.locator("select[aria-label='Content type']")).toHaveValue("image");
      const panel = page.getByRole("region", { name: "TikTok publishing" });
      await expect(panel.getByText("Who can view this post?")).toBeVisible();
      await expect(panel.getByLabel("Allow Duet", { exact: true })).toBeHidden();
      await expect(panel.getByLabel("Allow Stitch", { exact: true })).toBeHidden();
      await expect(panel.getByLabel("TikTok video preview")).toBeHidden();
      await expect(panel.getByAltText("TikTok photo cover preview")).toHaveAttribute("src", url);
      await expect(panel.getByLabel("TikTok caption", { exact: true })).toHaveAttribute("maxlength", "4000"); // photo posts: 4000 (video: 2200)
      const title = page.getByLabel("Title (TikTok photo title, max 90)");
      await title.fill("😀".repeat(45) + "a");
      await expect(page.locator('button[type="submit"]')).toBeDisabled();
      await title.fill("😀".repeat(45));
      await page.getByLabel("TikTok caption", { exact: true }).fill("😀".repeat(2000));
      await page.getByLabel("TikTok privacy").selectOption("SELF_ONLY");
      await page.getByRole("button", { name: "Schedule", exact: true }).click();
      await page.locator('input[type="datetime-local"]').fill("2030-01-15T14:30");
      await panel.getByLabel("I confirm this TikTok submission with these settings.").check();
      await expect(page.locator('button[type="submit"]')).toBeEnabled();
      await page.locator('button[type="submit"]').click();
    };
    await fill("https://elsewhere.example.test/photo-out.png");
    await expect(page.getByText(/TikTok photos require media hosted under the configured TIKTOK_PULL_URL_PREFIX/)).toBeVisible();
    await fill("https://cdn.example.test/photo-in.png");
    await expect(page).toHaveURL(/\/content\/[\w-]+$/);
    const { rows } = await client.query(`SELECT d.format, d.payload FROM posts p JOIN deliveries d ON d.id=p.delivery_id WHERE p.content_id=$1`, [page.url().split("/").pop()]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ format: "image", payload: { title: "😀".repeat(45), caption: "😀".repeat(2000), options: { publishMode: "direct", privacyLevel: "SELF_ONLY" } } });
  } finally { await client.end(); }
  expect(errors).toEqual([]);
});

for (const width of [390, 1440]) {
  test(`home details remain readable at ${width}px without scripts`, async ({ browser }) => {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] }, javaScriptEnabled: false, viewport: { width, height: 900 }, colorScheme: "light" });
    const page = await context.newPage();
    await page.goto("/");
    for (const name of ["How it works", "Features"]) {
      const link = page.getByRole("navigation", { name: "Main", exact: true }).getByRole("link", { name, exact: true });
      await expect(link).toBeInViewport();
      await link.click();
      await expect(page).toHaveURL(name === "Features" ? /\/features$/ : /\/how-it-works$/);
      await expect(page.locator("h1")).toBeVisible();
      await page.goto("/");
    }
    await expect(page.locator(".media-art b", { hasText: /Made\s*to share\./ })).toHaveCount(1);
    const fullSize = page.getByRole("link", { name: "Open full size", exact: true });
    await expect(fullSize).toHaveAttribute("href", "/public-compose-tiktok.webp");
    await fullSize.click();
    await expect(page).toHaveURL(/\/public-compose-tiktok\.webp$/);
    const image = page.locator("img");
    await expect(image).toHaveJSProperty("complete", true);
    expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth >= img.getBoundingClientRect().width && img.naturalWidth === 658)).toBe(true);
    await context.close();
  });
}

for (const { width, height, mode } of [
  { width: 1440, height: 1000, mode: "Now" },
  { width: 1440, height: 1000, mode: "Schedule" },
  { width: 390, height: 844, mode: "Now" },
  { width: 390, height: 844, mode: "Schedule" },
]) {
  test(`TikTok confirmation on the Content card, ${mode} at ${width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    const { errors } = watchConsole(page);
    const brands = await (await page.request.get("/api/v1/brands")).json();
    const brand = brands.data.find((b: { name: string }) => b.name === "E2E Brand").key;
    const content = await (await page.request.post("/api/v1/content", { data: { title: `Card ${mode} ${width}`, contentType: "video", profile: brand } })).json();
    const add = async (platform: string, extra = {}) => (await (await page.request.post("/api/v1/posts", {
      data: { contentId: content.data.id, platform, description: "Card caption", videoUrl: "https://cdn.example.test/tt3.mp4", ...extra },
    })).json()).data.id as string;
    const tiktok = await add("tiktok", { tiktokPublishMode: "direct", tiktokPrivacyLevel: "PUBLIC_TO_EVERYONE", tiktokBrandContentToggle: true });
    await add("facebook");
    await page.goto(`/content/${content.data.id}`);
    const card = page.locator(`#post-card-${tiktok}`);
    const consent = card.getByLabel("I confirm this TikTok submission with these settings.");
    const rowButton = card.locator(".card-publish button");
    const bulk = page.locator(".publish-bulk");
    const hint = page.getByText("To publish with TikTok, tick its confirmation on the card or unselect that post.");
    if (mode === "Schedule") {
      await page.getByRole("button", { name: "Schedule", exact: true }).first().click();
      await page.getByLabel("Schedule time").fill("2030-01-15T14:30");
    }
    await expect(card.getByText("Everyone", { exact: true })).toBeVisible();
    await expect(card.getByText("Paid partnership", { exact: true })).toBeVisible();
    await expect(card.getByRole("link", { name: "Music Usage Confirmation" })).toBeVisible();
    await expect(card.getByRole("link", { name: "Branded Content Policy" })).toBeVisible();
    await expect(consent).not.toBeChecked();
    await expect(rowButton).toBeDisabled();
    await expect(bulk).toBeDisabled();
    await expect(hint).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`card-${mode}-${width}-unticked.png`), fullPage: true });
    await card.locator(".pub-check").uncheck();
    await expect(bulk).toBeEnabled();
    await expect(hint).toBeHidden();
    await card.locator(".pub-check").check();
    await expect(bulk).toBeDisabled();
    await consent.check();
    await expect(rowButton).toBeEnabled();
    await expect(bulk).toBeEnabled();
    await expect(hint).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath(`card-${mode}-${width}-ticked.png`), fullPage: true, animations: "disabled" });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // One width sends the whole batch, the other the single card.
    await (width === 1440 ? bulk : rowButton).click();
    await expect(card.getByRole("link", { name: "view delivery →" })).toBeVisible();
    expect(errors).toEqual([]);
  });
}
