import { randomUUID } from "node:crypto";
import recorded from "../tests/fixtures/mqa-delivery-approval.json";
import { test, expect } from "@playwright/test";
import { Client } from "pg";
import { setPro, watchConsole, gotoOk } from "./helpers";
import { E2E_AI_PORT, E2E_DATABASE_URL } from "./env";
import { createServer } from "node:http";
import openaiModels from "../src/lib/ai/__fixtures__/openai-models.json";
import openaiChat from "../src/lib/ai/__fixtures__/openai-chat.json";

// AUTOREPLY-QUALITY epic (ADUX1/ADUX2/ADDEL1/ADLOG1) driven in a real browser. The AI-draft worker
// doesn't run in this harness (sections.spec.ts's own note: "NO worker needed — UI tests don't
// execute publishing"), so a pending approval can't be produced through the live pipeline here —
// each test seeds the row it needs directly (same pattern auth.setup.ts already uses for channels/
// content/posts). ADCTX1/ADCTX2 (context actually reaching the LLM prompt) are covered by unit +
// integration tests plus a live-instance check (priv/tasks/ADE2E1); there is no local worker to
// exercise that pipeline against here.

async function db(): Promise<Client> {
  const client = new Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  return client;
}

async function seedWorkspace(client: Client): Promise<string> {
  const ws = await client.query<{ id: string }>("SELECT id FROM workspaces ORDER BY created_at ASC LIMIT 1");
  const id = ws.rows[0]?.id;
  if (!id) throw new Error("no seeded workspace — auth.setup.ts must run first");
  return id;
}

async function seedChannelAndContact(client: Client, workspaceId: string, tag: string): Promise<{ channelId: string; contactId: string }> {
  // channels are unique per (workspace, platform, platform_id): a repeat on the same database needs fresh ids.
  const unique = `${tag}-${randomUUID()}`;
  const ch = await client.query<{ id: string }>(
    `INSERT INTO channels (workspace_id, platform, platform_id, display_name, token_encrypted, webhook_secret, status)
     VALUES ($1, 'facebook', $2, $3, 'x', $4, 'active') RETURNING id`,
    [workspaceId, `pg-${unique}`, `E2E ${tag} Page`, `wh-${unique}`],
  );
  const contact = await client.query<{ id: string }>(
    `INSERT INTO contacts (workspace_id, display_name) VALUES ($1, $2) RETURNING id`,
    [workspaceId, `E2E Contact ${tag}`],
  );
  return { channelId: ch.rows[0].id, contactId: contact.rows[0].id };
}

async function seedDraft(client: Client, workspaceId: string, channelId: string, contactId: string, text: string): Promise<{ conversationId: string; approvalId: string }> {
  const conv = await client.query<{ id: string }>(
    `INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, thread_type) VALUES ($1, $2, $3, 'facebook', 'dm') RETURNING id`,
    [workspaceId, channelId, contactId],
  );
  const conversationId = conv.rows[0].id;
  const appr = await client.query<{ id: string }>(
    `INSERT INTO pending_approvals (workspace_id, source, conversation_id, contact_id, channel_id, recipient_platform_id, proposed_content, status)
     VALUES ($1, 'ai_auto', $2, $3, $4, 'PSID-E2E', $5, 'pending') RETURNING id`,
    [workspaceId, conversationId, contactId, channelId, JSON.stringify({ content: { text } })],
  );
  return { conversationId, approvalId: appr.rows[0].id };
}

test.describe.serial("AI-draft UX (ADUX1/ADUX2/ADDEL1/ADLOG1)", () => {
  test.beforeEach(async ({ page }) => {
    await setPro(page.request);
  });

  test("approvals keep distinct source quotes after later activity", async ({ page }, testInfo) => {
    const client = await db();
    let conversationId = "";
    try {
      const workspaceId = await seedWorkspace(client);
      const { channelId, contactId } = await seedChannelAndContact(client, workspaceId, "source-quotes");
      ({ conversationId } = await seedDraft(client, workspaceId, channelId, contactId, "First proposal"));
      for (const [index, message] of recorded.messages.entries()) {
        const { rows } = await client.query<{ id: string }>("INSERT INTO messages (conversation_id, direction, text) VALUES ($1, 'inbound', $2) RETURNING id", [conversationId, message.text]);
        if (index === 0) {
          await client.query("UPDATE pending_approvals SET inbound_message_id = $1 WHERE conversation_id = $2", [rows[0].id, conversationId]);
        } else {
          await client.query(`INSERT INTO pending_approvals (workspace_id, source, conversation_id, contact_id, channel_id, recipient_platform_id, proposed_content, inbound_message_id)
            VALUES ($1, 'ai_auto', $2, $3, $4, 'PSID-E2E', $5, $6)`, [workspaceId, conversationId, contactId, channelId, JSON.stringify({ content: { text: "Second proposal" } }), rows[0].id]);
        }
      }
      await client.query("UPDATE conversations SET last_message_preview = $1 WHERE id = $2", [recorded.messages[1].text, conversationId]);
      const { errors } = watchConsole(page);
      await gotoOk(page, "/approvals");
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [index, message] of recorded.messages.entries()) {
          const card = page.locator(".appr").filter({ hasText: index === 0 ? "First proposal" : "Second proposal" });
          await expect(card.locator(".appr-trigger")).toHaveText(message.text);
        }
        await page.screenshot({ path: testInfo.outputPath(`approval-source-${width}.png`), fullPage: true });
      }
      const response = await page.request.get("/api/v1/approvals");
      const { data } = await response.json();
      const approvals = data.filter((a: { conversation_id: string }) => a.conversation_id === conversationId);
      expect(approvals).toHaveLength(2);
      expect(approvals.every((a: { inboundMessageId: string }) => !!a.inboundMessageId)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      if (conversationId) await client.query("DELETE FROM conversations WHERE id = $1", [conversationId]);
      await client.end();
    }
  });

  test("inbox: Edit reveals the textarea + Save/Cancel; Cancel discards, Save persists (ADUX1)", async ({ page }) => {
    const client = await db();
    let conversationId: string;
    try {
      const workspaceId = await seedWorkspace(client);
      const { channelId, contactId } = await seedChannelAndContact(client, workspaceId, "ux1");
      ({ conversationId } = await seedDraft(client, workspaceId, channelId, contactId, "Original AI draft text"));
    } finally {
      await client.end();
    }

    const { errors } = watchConsole(page);
    await gotoOk(page, `/inbox?open=${conversationId}`);

    const card = page.locator(".msg-draft");
    const readText = card.locator(".draft-text");
    await expect(card).toBeVisible();
    // Default: read-only — the edit textarea exists (Alpine x-show toggles display, not DOM
    // presence) but must not be VISIBLE (ADUX1's whole point: no always-visible textarea).
    await expect(card.locator("textarea")).toBeHidden();
    await expect(readText).toHaveText("Original AI draft text");

    // Edit -> textarea + Save/Cancel.
    await card.getByRole("button", { name: "Edit", exact: true }).click();
    const textarea = card.locator("textarea");
    await expect(textarea).toBeVisible();
    await expect(textarea).toHaveValue("Original AI draft text");

    // Cancel discards an abandoned edit and restores the original on reopening Edit.
    await textarea.fill("Abandoned edit — should not persist");
    await card.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(card.locator("textarea")).toBeHidden();
    await expect(readText).toHaveText("Original AI draft text");
    await card.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(card.locator("textarea")).toHaveValue("Original AI draft text");

    // Save persists a real edit.
    await card.locator("textarea").fill("Saved via e2e");
    await card.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator(".msg-draft .draft-text")).toHaveText("Saved via e2e");

    expect(errors, `console errors:\n${errors.join("\n")}`).toEqual([]);
  });

  test("inbox: Delete removes the draft from the thread AND from Approvals (ADDEL1)", async ({ page }) => {
    const client = await db();
    let conversationId: string;
    let approvalId: string;
    try {
      const workspaceId = await seedWorkspace(client);
      const { channelId, contactId } = await seedChannelAndContact(client, workspaceId, "del1");
      ({ conversationId, approvalId } = await seedDraft(client, workspaceId, channelId, contactId, "Delete me via inbox"));
    } finally {
      await client.end();
    }

    await gotoOk(page, `/inbox?open=${conversationId}`);
    const card = page.locator(".msg-draft");
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Delete", exact: true }).click();
    await page.locator(".confirm-card").getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page.locator(".msg-draft")).toHaveCount(0);

    // Gone from Approvals too — same underlying row.
    await gotoOk(page, "/approvals");
    await expect(page.locator("body")).not.toContainText("Delete me via inbox");

    const verify = await db();
    try {
      const row = await verify.query("SELECT 1 FROM pending_approvals WHERE id = $1", [approvalId]);
      expect(row.rowCount).toBe(0);
    } finally {
      await verify.end();
    }
  });

  test("approvals page: Edit + Save/Cancel work the same as the inbox thread (ADUX2)", async ({ page }) => {
    // The edited card stays behind, so each run needs its own text.
    const run = randomUUID().slice(0, 8);
    const draft = `Approvals page draft ${run}`;
    const edited = `Edited from Approvals ${run}`;
    const client = await db();
    try {
      const workspaceId = await seedWorkspace(client);
      const { channelId, contactId } = await seedChannelAndContact(client, workspaceId, "ux2");
      await seedDraft(client, workspaceId, channelId, contactId, draft);
    } finally {
      await client.end();
    }

    await gotoOk(page, "/approvals");
    const card = page.locator(".appr", { hasText: draft });
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Edit", exact: true }).click();
    const textarea = card.locator("textarea");
    await expect(textarea).toHaveValue(draft);
    await textarea.fill(edited);
    await card.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator(".appr", { hasText: edited })).toBeVisible();
  });

  test("AI log is counted on Settings -> AI and listed in Activity (ADLOG1)", async ({ page }) => {
    const client = await db();
    try {
      const workspaceId = await seedWorkspace(client);
      await client.query(
        `INSERT INTO ai_generation_logs (workspace_id, kind, model, system_prompt, user_message, response, error, duration_ms)
         VALUES ($1, 'draft', 'gpt-4o-mini', 'You draft replies.', 'Congratulations on the launch!', 'Thank you so much!', NULL, 450)`,
        [workspaceId],
      );
    } finally {
      await client.end();
    }

    // Settings → AI keeps a count and a pointer; the rows themselves live in Activity.
    await gotoOk(page, "/settings/ai");
    await expect(page.getByText(/\d+ generations?, \d+ failed this week\./)).toBeVisible();
    await page.getByRole("link", { name: "Open in Activity" }).click();
    await expect(page).toHaveURL(/\/activity\?source=ai/);
    await expect(page.locator("#data-list")).toContainText("gpt-4o-mini");
  });
});

test("mobile inbox opens a full thread from a deep link and the list", async ({ page }, testInfo) => {
  await setPro(page.request);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  const client = await db();
  let conversationId: string;
  try {
    const workspaceId = await seedWorkspace(client);
    const { channelId, contactId } = await seedChannelAndContact(client, workspaceId, "mobile");
    ({ conversationId } = await seedDraft(client, workspaceId, channelId, contactId, "Mobile draft"));
    await client.query("UPDATE conversations SET last_message_at = now() WHERE id = $1", [conversationId]);
  } finally {
    await client.end();
  }
  // A view switch is over once the thread's response is in and htmx has settled it; the response
  // wait has the test's time budget, so a slow machine is not mistaken for a broken view.
  const threadLoaded = () => page.waitForResponse((r) => new URL(r.url()).pathname === `/inbox/${conversationId}`);
  const deepLinked = threadLoaded();
  await gotoOk(page, `/inbox?open=${conversationId}`);
  const checkThread = async () => {
    await expect(page.locator("#thread .thread-head")).toBeVisible();
    await expect(page.locator("#thread.htmx-swapping, #thread.htmx-settling")).toHaveCount(0);
    await expect(page.locator("#conv-panel")).toBeHidden();
    for (const control of [page.locator(".reply-bar textarea"), page.getByRole("button", { name: "Send", exact: true }), page.getByRole("button", { name: "Done", exact: true })]) {
      await expect(control).toBeInViewport({ ratio: 1 });
      const box = await control.boundingBox();
      expect(box!.width).toBeGreaterThan(40);
    }
  };
  await deepLinked;
  await checkThread();
  await page.evaluate(async () => {
    await Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {})));
  });
  await page.screenshot({ path: testInfo.outputPath("mobile-inbox.png"), animations: "disabled" });
  await page.getByRole("button", { name: "← Back", exact: true }).click();
  await expect(page.locator("#conv-panel")).toBeVisible();
  await expect(page.locator("#thread")).toBeHidden();
  const filters = page.locator("#conv-filter-form");
  const initialForm = await filters.elementHandle();
  await filters.locator("summary", { hasText: "Filters" }).click();
  await filters.getByRole("button", { name: "Any time", exact: true }).click();
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/inbox/list?") && new URL(r.url()).searchParams.get("since") === "custom"),
    filters.getByRole("option", { name: "Custom range…", exact: true }).click(),
  ]);
  await expect.poll(() => initialForm!.evaluate((form) => form.isConnected)).toBe(false);
  await expect(page.locator("#conv-panel")).not.toHaveClass(/htmx-settling/);
  for (const [name, value] of [["from", "2020-01-01"], ["to", "2099-01-01"]]) {
    const previousForm = await filters.elementHandle();
    await Promise.all([
      page.waitForResponse((r) => r.url().includes("/inbox/list?") && new URL(r.url()).searchParams.get(name) === value),
      filters.locator(`input[name='${name}']`).fill(value),
    ]);
    await expect.poll(() => previousForm!.evaluate((form) => form.isConnected)).toBe(false);
    await expect(page.locator("#conv-panel")).not.toHaveClass(/htmx-settling/);
    await expect(filters.locator(`input[name='${name}']`)).toHaveValue(value);
  }
  await Promise.all([threadLoaded(), page.locator(`.conv-item[hx-get="/inbox/${conversationId}"]`).click()]);
  await checkThread();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.locator("#conv-panel")).toBeVisible();
  await expect(page.locator("#thread")).toBeVisible();
  await expect(page.getByRole("button", { name: "← Back", exact: true })).toBeHidden();
});

test.describe("first visit from another time zone", () => {
  test.use({ timezoneId: "Pacific/Auckland" });

  test("the late list refresh keeps the open thread and the reply being typed", async ({ page }) => {
    await setPro(page.request);
    await page.setViewportSize({ width: 390, height: 844 });
    const client = await db();
    let conversationId: string;
    try {
      const workspaceId = await seedWorkspace(client);
      const { channelId, contactId } = await seedChannelAndContact(client, workspaceId, "zone");
      ({ conversationId } = await seedDraft(client, workspaceId, channelId, contactId, "Zone draft"));
      // A fresh inbound message opens the reply window, so the reply box accepts text.
      await client.query("INSERT INTO messages (conversation_id, direction, text) VALUES ($1, 'inbound', 'Hello')", [conversationId]);
      await client.query("UPDATE conversations SET last_message_at = now(), last_inbound_at = now() WHERE id = $1", [conversationId]);
    } finally {
      await client.end();
    }
    // Hold the zone refresh until the thread is open and in use.
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/\/inbox\?open=/, async (route) => {
      if (route.request().resourceType() === "xhr") await held;
      await route.continue();
    });
    let threadLoads = 0;
    page.on("request", (r) => { if (new URL(r.url()).pathname === `/inbox/${conversationId}`) threadLoads++; });
    const refresh = page.waitForResponse((r) => r.request().resourceType() === "xhr" && r.url().includes("/inbox?open="));
    await gotoOk(page, `/inbox?open=${conversationId}`);
    const reply = page.locator(".reply-bar textarea");
    await expect(reply).toBeVisible();
    expect(await reply.evaluate((el) => !!el.closest("[inert]")), "reply box blocked by the list refresh").toBe(false);
    await reply.fill("Half-written reply");
    await page.locator("#conv-panel").evaluate((panel) => panel.setAttribute("data-stale", ""));
    release();
    await refresh;
    // The stale list is gone and htmx has finished settling the new one.
    await expect(page.locator("[data-stale], .htmx-swapping, .htmx-settling")).toHaveCount(0);
    await expect(page.locator(".inbox")).toHaveAttribute("data-view-tz", "Pacific/Auckland");
    await expect(reply).toHaveValue("Half-written reply");
    await expect(page.locator("#conv-panel")).toBeHidden();
    expect(threadLoads).toBe(1);
  });

  test("a list refresh that beats the thread does not move focus to its row", async ({ page }) => {
    await setPro(page.request);
    const client = await db();
    let conversationId: string;
    try {
      const workspaceId = await seedWorkspace(client);
      const { channelId, contactId } = await seedChannelAndContact(client, workspaceId, "zone-early");
      ({ conversationId } = await seedDraft(client, workspaceId, channelId, contactId, "Early refresh draft"));
      await client.query("UPDATE conversations SET last_message_at = now() WHERE id = $1", [conversationId]);
    } finally {
      await client.end();
    }
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`**/inbox/${conversationId}`, async (route) => {
      await held;
      await route.continue();
    });
    await gotoOk(page, `/inbox?open=${conversationId}`);
    await expect(page.locator(".inbox")).toHaveAttribute("data-view-tz", "Pacific/Auckland");
    await expect(page.locator("#conv-panel:not([inert]):not(.htmx-swapping):not(.htmx-settling)")).toBeVisible();
    await expect(page.locator(`.conv-item[data-row="${conversationId}"]`)).not.toBeFocused();
    release();
    await expect(page.locator("#thread .thread-head")).toBeVisible();
  });
});

// The reply box belongs to the operator: only Send empties it, and only of the text it sent.
for (const width of [1440, 390]) test(`the typed reply survives every refresh of its conversation at ${width}`, async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  await setPro(page.request);
  const provider = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/v1/models" ? openaiModels : openaiChat));
  });
  await new Promise<void>((resolve) => provider.listen(E2E_AI_PORT, "127.0.0.1", resolve));
  const client = await db();
  const clearAi = async () => {
    await client.query("DELETE FROM ai_providers WHERE workspace_id IS NULL");
    await client.query("DELETE FROM instance_settings WHERE key LIKE 'AI\\_%'");
  };
  try {
    await clearAi();
    const saved = await page.request.put("/api/v1/settings/ai", {
      data: { provider: "custom", base_url: `http://127.0.0.1:${E2E_AI_PORT}/v1`, api_key: "sk-e2e-0123456789abcdef", model: "gpt-4o-mini" },
    });
    expect(saved.status(), await saved.text()).toBe(200);
    const workspaceId = await seedWorkspace(client);
    const seed = async (tag: string, inbound: boolean) => {
      const { channelId, contactId } = await seedChannelAndContact(client, workspaceId, tag);
      const seeded = await seedDraft(client, workspaceId, channelId, contactId, `Draft ${tag}`);
      // Without the contact's identity on the channel there is nobody to send a reply to.
      await client.query("INSERT INTO contact_channels (contact_id, channel_id, platform_sender_id) VALUES ($1, $2, $3)", [contactId, channelId, `PSID-${randomUUID()}`]);
      if (inbound) await client.query("INSERT INTO messages (conversation_id, direction, text) VALUES ($1, 'inbound', 'Hello')", [seeded.conversationId]);
      await client.query("UPDATE conversations SET last_message_at = now(), last_inbound_at = now() WHERE id = $1", [seeded.conversationId]);
      return seeded;
    };
    const second = await seed(`keep-b-${width}`, false);
    const first = await seed(`keep-a-${width}`, true);

    const { errors } = watchConsole(page);
    await page.setViewportSize({ width, height: 900 });
    await gotoOk(page, `/inbox?open=${first.conversationId}`);
    const reply = page.locator(".reply-bar textarea");
    const after = async (path: RegExp, action: () => Promise<void>) => {
      await Promise.all([page.waitForResponse((r) => path.test(new URL(r.url()).pathname) && r.request().method() !== "GET"), action()]);
      await expect(page.locator("#thread.htmx-swapping, #thread.htmx-settling")).toHaveCount(0);
    };
    const generate = () => after(/\/ai-draft$/, () => page.getByRole("button", { name: "Generate reply", exact: true }).click());

    await reply.fill("Half-written reply");
    await generate();
    await expect(reply).toHaveValue("Half-written reply");
    await page.screenshot({ path: testInfo.outputPath(`reply-and-draft-${width}.png`), animations: "disabled" });
    await after(/\/reject$/, () => page.locator(".msg-draft").getByRole("button", { name: "Reject", exact: true }).click());
    await expect(page.locator(".msg-draft")).toHaveCount(0);
    await expect(reply).toHaveValue("Half-written reply");
    await after(/\/conversation$/, () => page.locator(".pause-row input").click());
    await expect(reply).toHaveValue("Half-written reply");

    // A failed send keeps the text and marks the box; the next action clears the mark with the message.
    const tooLong = "x".repeat(2001);
    await reply.fill(tooLong);
    await after(/\/reply$/, () => page.getByRole("button", { name: "Send", exact: true }).click());
    await expect(page.locator("#reply-error")).toBeVisible();
    await expect(reply).toHaveAttribute("aria-invalid", "true");
    await expect(reply).toHaveValue(tooLong);
    await reply.fill("Reworded after the error");
    await after(/\/conversation$/, () => page.locator(".pause-row input").click());
    await expect(page.locator("#reply-error")).toHaveCount(0);
    await expect(reply).toHaveAttribute("aria-invalid", "false");
    await expect(reply).toHaveValue("Reworded after the error");

    await clearAi();
    await generate();
    await expect(page.getByText("AI provider not configured").first()).toBeVisible();
    await expect(reply).toHaveValue("Reworded after the error");

    // Text typed while a reply is on its way stays for the next one.
    let sends = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/\/reply$/, async (route) => { sends++; await held; await route.continue(); });
    const sent = after(/\/reply$/, async () => {
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await reply.fill("Typed while sending");
      release();
    });
    await sent;
    await expect(reply).toHaveValue("Typed while sending");
    await after(/\/conversation$/, () => page.locator(".pause-row input").click());
    await expect(reply).toHaveValue("Typed while sending");
    expect(sends).toBe(1);
    await after(/\/reply$/, () => page.getByRole("button", { name: "Send", exact: true }).click());
    await expect(reply).toHaveValue("");
    expect(sends).toBe(2);

    // Another conversation has its own, empty box.
    await reply.fill("Only for the first conversation");
    if (width === 390) await page.getByRole("button", { name: "← Back", exact: true }).click();
    await page.locator(`.conv-item[data-row="${second.conversationId}"]`).click();
    await expect(page.locator(".msg-draft .draft-text")).toHaveText(`Draft keep-b-${width}`);
    await expect(reply).toHaveValue("");

    // "Nothing to reply to yet" re-renders the thread as well.
    const again = await page.request.put("/api/v1/settings/ai", {
      data: { provider: "custom", base_url: `http://127.0.0.1:${E2E_AI_PORT}/v1`, api_key: "sk-e2e-0123456789abcdef", model: "gpt-4o-mini" },
    });
    expect(again.status()).toBe(200);
    await gotoOk(page, `/inbox?open=${second.conversationId}`);
    await reply.fill("Nothing inbound yet");
    await generate();
    await expect(page.getByText("Nothing to reply to yet.")).toBeVisible();
    await expect(reply).toHaveValue("Nothing inbound yet");
    expect(errors, errors.join("\n")).toEqual([]);
  } finally {
    await clearAi();
    await client.end();
    provider.close();
  }
});

test("removed channel keeps a stale reply copyable and hides generation", async ({ page }) => {
  await setPro(page.request);
  const client = await db();
  const { errors } = watchConsole(page);
  try {
    const ws = await seedWorkspace(client);
    const { channelId, contactId } = await seedChannelAndContact(client, ws, "Removed");
    const { rows } = await client.query(
      "INSERT INTO conversations (workspace_id, channel_id, contact_id, platform, thread_type, last_inbound_at, last_message_at) VALUES ($1,$2,$3,'facebook','dm',now(),now()) RETURNING id",
      [ws, channelId, contactId],
    );
    await gotoOk(page, `/inbox?open=${rows[0].id}`);
    const thread = page.locator("#thread");
    const reply = thread.getByLabel("Reply text");
    await reply.fill("Keep my reply");
    await client.query("UPDATE channels SET deleted_at=now(), status='disabled' WHERE workspace_id=$1 AND id=$2", [ws, channelId]);
    await thread.locator("form.reply-bar button[type=submit]").click();
    await expect(thread.getByText("This channel was removed. Connect it again to reply.", { exact: true })).toBeVisible();
    await expect(reply).toHaveValue("Keep my reply");
    await expect(reply).toHaveAttribute("readonly", "");
    await expect(thread.locator(".ai-draft-bar")).toHaveCount(0);
    if (process.env.E2E_SCREENSHOT) await page.screenshot({ path: process.env.E2E_SCREENSHOT });
    await page.reload();
    await expect(thread.getByPlaceholder("Reply unavailable")).toBeDisabled();
    expect(errors).toEqual([]);
  } finally {
    // Other specs take any Facebook channel of the shared workspace (#358).
    await client.query("DELETE FROM channels WHERE platform='facebook' AND deleted_at IS NOT NULL");
    await client.end();
  }
});
