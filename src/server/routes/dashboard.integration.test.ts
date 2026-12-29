import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import type { Hono } from "hono";
import { eq, or, isNull } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";
import { API_SCOPE_PRESETS, API_SCOPES } from "@/lib/auth/scopes";

const TEST_DB = process.env.TEST_DATABASE_URL;

let app: Hono;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let cookie: string;

const WS = "dddddddd-0000-0000-0000-0000000000a1";
const USER = "dddddddd-0000-0000-0000-0000000000a2";
const CH = "dddddddd-0000-0000-0000-0000000000a3";
const CONTACT = "dddddddd-0000-0000-0000-0000000000a4";
const CONV = "dddddddd-0000-0000-0000-0000000000a5";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  // Operator-only settings: pin USER instead of relying on "oldest user" (other files leave older rows).
  Object.assign((await import("@/lib/env")).env, { INSTANCE_ADMIN_EMAILS: `u-${USER}@test.local` });
  const { buildApp } = await import("../app");
  app = buildApp();
  const { signSession } = await import("@/lib/auth");
  cookie = `session=${await signSession(USER, WS)}`;
  await licenseInstance(); // dashboard builds sequences / interactive rules (PRO)
});

beforeEach(async () => {
  if (!TEST_DB) return;
  // webhook_events.channel_id is ON DELETE SET NULL, so deleting the workspace below ORPHANS (doesn't
  // remove) any rows the webhook tests inserted — their fixed event_keys/ids then collide on a rerun
  // against a persistent DB. Clear this suite's events (current rows + leftover null-channel orphans)
  // up front so each run starts clean.
  await db.delete(s.webhookEvents).where(or(eq(s.webhookEvents.channel_id, CH), isNull(s.webhookEvents.channel_id)));
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.users).where(eq(s.users.id, USER));
  await db.insert(s.users).values({ id: USER, email: `u-${USER}@test.local` });
  await db.insert(s.workspaces).values({ id: WS, name: "M", slug: `m-${WS}` });
  await db.insert(s.workspaceMembers).values({ workspace_id: WS, user_id: USER, role: "owner" });
  await db.insert(s.channels).values({ id: CH, workspace_id: WS, platform: "facebook", platform_id: "PG-D", token_encrypted: "x", webhook_secret: "s", status: "active" });
  await db.insert(s.contacts).values({ id: CONTACT, workspace_id: WS });
  await db.insert(s.contactChannels).values({ contact_id: CONTACT, channel_id: CH, platform_sender_id: "PSID-D" });
  await db.insert(s.conversations).values({ id: CONV, workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook", last_inbound_at: new Date() });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.users).where(eq(s.users.id, USER));
});

function reply(text: string) {
  return app.request(`/inbox/${CONV}/reply`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
}

function setRetention(value: unknown) {
  return app.request("/settings/retention", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ message_retention_days: value }),
  });
}

async function retentionDays(): Promise<number | null> {
  const [w] = await db.select().from(s.workspaces).where(eq(s.workspaces.id, WS));
  return w.message_retention_days;
}

describe("dashboard /inbox/:id/reply — surfaces send failures", () => {
  it("shows an error notice and keeps the draft when the send is rejected", async () => {
    if (!TEST_DB) return;
    const draft = "x".repeat(2500); // over the 2000-char limit → validation error
    const res = await reply(draft);
    const body = await res.text();
    expect(body).toContain("notice-err");
    // The typed message must NOT be silently discarded.
    expect(body).toContain(draft);
  });

  it("re-renders the thread with no error notice when the reply is accepted", async () => {
    if (!TEST_DB) return;
    const res = await reply("thanks!");
    const body = await res.text();
    expect(body).not.toContain("notice-err");
  });
});

describe("dashboard /inbox/:id/reply — keeps the typed text when the composer locks", () => {
  const locked = (body: string) => body.slice(body.indexOf('class="reply-bar reply-locked"'));
  async function withoutPro<T>(run: () => Promise<T>): Promise<T> {
    await db.delete(s.instanceLicense);
    (await import("@/lib/license/gate")).invalidateLicenseCache();
    try {
      return await run();
    } finally {
      await licenseInstance();
    }
  }
  const expectKept = (body: string, text: string) => {
    expect(locked(body)).toMatch(/<textarea[^>]*aria-label="Reply text"[^>]*readonly[^>]*>/);
    expect(locked(body)).toContain(`>${text}</textarea>`);
    expect(locked(body)).toMatch(/role="alert">[^<]+</);
    expect(locked(body)).not.toContain("disabled></textarea>");
  };

  it("shows the text, the reason and the upgrade button when PRO is gone at send time", async () => {
    if (!TEST_DB) return;
    const body = await withoutPro(async () => (await reply("See you on Monday")).text());
    expectKept(body, "See you on Monday");
    expect(locked(body)).toContain("Upgrade to reply");
  });

  it("shows the text and the reason when the reply window has closed", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date(Date.now() - 48 * 60 * 60 * 1000) }).where(eq(s.conversations.id, CONV));
    const body = await (await reply("See you on Monday")).text();
    expect(body).toContain("data-window-closed");
    expectKept(body, "See you on Monday");
  });

  it("escapes the kept text", async () => {
    if (!TEST_DB) return;
    const body = await withoutPro(async () => (await reply('a </textarea><b> "q"\nnext')).text());
    expectKept(body, "a &lt;/textarea&gt;&lt;b&gt; &quot;q&quot;\nnext");
  });

  it("shows the empty locked composer when a conversation is opened without PRO", async () => {
    if (!TEST_DB) return;
    const body = await withoutPro(async () => (await app.request(`/inbox/${CONV}`, { headers: { cookie, "hx-request": "true" } })).text());
    expect(locked(body)).toContain('placeholder="Replying by hand is a PRO feature — your rules still auto-reply for free." disabled></textarea>');
    expect(locked(body)).not.toContain("readonly");
    expect(locked(body)).not.toContain('role="alert"');
  });
});

describe("MQA13-B11: Inbox ignores or 404s malformed ids instead of 500", () => {
  it("non-UUID filters are ignored; non-UUID conversation ids 404", async () => {
    if (!TEST_DB) return;
    for (const path of ["/inbox?contact=abc", "/inbox?contact='", "/inbox?channel=abc", "/inbox/list?channel=abc&contact=abc", "/inbox/older?channel=abc", "/inbox?open=not-uuid", "/inbox?pages=Infinity", "/inbox?pages=-1", "/inbox?pages=1.5", "/inbox?pages=9007199254740991"]) {
      expect((await app.request(path, { headers: { cookie } })).status, path).toBe(200);
    }
    for (const path of ["/inbox/not-uuid", "/inbox/not-uuid/messages", "/inbox/not-uuid/drafts"]) {
      expect((await app.request(path, { headers: { cookie } })).status, path).toBe(404);
    }
    const frag = await (await app.request("/inbox?open=not-uuid", { headers: { cookie } })).text();
    expect(frag).not.toContain("/inbox/not-uuid");
  });
});

describe("dashboard /settings/retention — validates days", () => {
  it.each([0, -5, 1.5])("rejects %s and leaves the policy unchanged", async (bad) => {
    if (!TEST_DB) return;
    const res = await setRetention(bad);
    const body = await res.text();
    expect(body).not.toContain("Saved.");
    expect(await retentionDays()).toBeNull();
  });

  it("accepts a positive whole number of days", async () => {
    if (!TEST_DB) return;
    const res = await setRetention(30);
    const body = await res.text();
    expect(body).toContain("Saved.");
    expect(await retentionDays()).toBe(30);
  });
});

describe("dashboard action error surfacing", () => {
  it("shows an error notice when an approval action fails (instead of silently re-rendering)", async () => {
    if (!TEST_DB) return;
    // A non-existent approval id → the delegated approve returns 404 → the dashboard must surface it.
    const res = await app.request("/approvals/dddddddd-0000-4000-8000-00000000aa01/approve", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
    });
    expect(res.status).toBe(200); // htmx swap renders the list
    expect(await res.text()).toContain("notice-err");
  });

  it("approvals list shows who, the triggering message and the exact reply that will be sent", async () => {
    if (!TEST_DB) return;
    await db.update(s.contacts).set({ display_name: "Ola Klient" }).where(eq(s.contacts.id, CONTACT));
    const [inbound] = await db.insert(s.messages).values({ conversation_id: CONV, direction: "inbound", text: "Czy kurs jest dostępny?" }).returning();
    await db.update(s.conversations).set({ last_message_preview: "Later activity" }).where(eq(s.conversations.id, CONV));
    const [rule] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "Approve-me rule", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "kurs", match_type: "contains" }] },
      response_type: "text", response_config: { text: "x" }, requires_approval: true,
    }).returning({ id: s.autoReplyRules.id });
    await db.insert(s.pendingApprovals).values({
      workspace_id: WS, rule_id: rule!.id, conversation_id: CONV, contact_id: CONTACT, channel_id: CH,
      recipient_platform_id: "PSID-D", inbound_message_id: inbound.id,
      proposed_content: {
        content: { text: "Cześć Ola! Oto link 📩", buttons: [{ title: "Pobierz", url: "https://example.com/x" }] },
        comment: { text: "Sprawdź DM 🙌", commentId: "cmt-1" },
      },
    });
    const body = await (await app.request("/approvals", { headers: { cookie } })).text();
    expect(body).toContain("Ola Klient"); // the contact, not the raw PSID
    expect(body).not.toContain("PSID-D");
    expect(body).toContain("Czy kurs jest dostępny?"); // the message being replied to
    expect(body).toContain("Sprawdź DM 🙌"); // the public comment reply (reply_mode both)
    expect(body).toContain("Cześć Ola! Oto link 📩"); // the DM that will be sent
    expect(body).toContain("Public comment"); // labelled separately from the DM
    expect(body).toContain("1 button");
    expect(body).toContain(`/inbox?open=${CONV}`); // deep-link to the conversation in the inbox
  });

  it("approvals page shows a 'Recently resolved' history of approved/rejected replies", async () => {
    if (!TEST_DB) return;
    const [rule] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "Hist rule", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "x", match_type: "contains" }] },
      response_type: "text", response_config: { text: "x" }, requires_approval: true,
    }).returning({ id: s.autoReplyRules.id });
    await db.update(s.contacts).set({ display_name: "Historia Klient" }).where(eq(s.contacts.id, CONTACT));
    await db.insert(s.pendingApprovals).values([
      { workspace_id: WS, rule_id: rule!.id, conversation_id: CONV, contact_id: CONTACT, channel_id: CH, recipient_platform_id: "P1", status: "approved", resolved_at: new Date(), proposed_content: { content: { text: "Wysłana odpowiedź" } } },
      { workspace_id: WS, rule_id: rule!.id, conversation_id: CONV, contact_id: CONTACT, channel_id: CH, recipient_platform_id: "P2", status: "rejected", resolved_at: new Date(), proposed_content: { content: { text: "Odrzucona odpowiedź" } } },
    ]);
    const body = await (await app.request("/approvals", { headers: { cookie } })).text();
    expect(body).toContain("Recently resolved");
    expect(body).toContain(">Approved</span>"); // No recorded send for this historical decision.
    expect(body).toContain("Rejected"); // rejected badge
    expect(body).toContain("Odrzucona odpowiedź"); // the rejected text is visible in history
  });

  // ADUX2: editing straight from the Approvals list, previously only possible from the inbox thread.
  it("approvals card renders an Edit toggle (Alpine) + edit form posting to /approvals/:id/edit", async () => {
    if (!TEST_DB) return;
    const [rule] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "Edit-toggle rule", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "x", match_type: "contains" }] },
      response_type: "text", response_config: { text: "x" }, requires_approval: true,
    }).returning({ id: s.autoReplyRules.id });
    const [appr] = await db.insert(s.pendingApprovals).values({
      workspace_id: WS, rule_id: rule!.id, conversation_id: CONV, contact_id: CONTACT, channel_id: CH,
      recipient_platform_id: "PSID-D", proposed_content: { content: { text: "Original draft text" } },
    }).returning({ id: s.pendingApprovals.id });
    const body = await (await app.request("/approvals", { headers: { cookie } })).text();
    expect(body).toContain('x-data="{ editing: false }"');
    expect(body).toContain(`hx-post="/approvals/${appr!.id}/edit"`);
    expect(body).toContain("Save");
    expect(body).toContain("Cancel");
    expect(body).toContain("Original draft text"); // prefilled into the edit textarea
    // No unconditional textarea outside the x-show="editing" form.
    expect(body).toMatch(/x-show="editing"[^>]*>[\s\S]*<textarea/);
  });

  it("POST /approvals/:id/edit persists the new text and re-renders the approvals list", async () => {
    if (!TEST_DB) return;
    const [rule] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "Edit-persist rule", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "x", match_type: "contains" }] },
      response_type: "text", response_config: { text: "x" }, requires_approval: true,
    }).returning({ id: s.autoReplyRules.id });
    const [appr] = await db.insert(s.pendingApprovals).values({
      workspace_id: WS, rule_id: rule!.id, conversation_id: CONV, contact_id: CONTACT, channel_id: CH,
      recipient_platform_id: "PSID-D", proposed_content: { content: { text: "Before edit" } },
    }).returning({ id: s.pendingApprovals.id });
    const res = await app.request(`/approvals/${appr!.id}/edit`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ text: "After edit — saved live" }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("After edit — saved live");
    expect(body).not.toContain("Before edit");
    const [row] = await db.select().from(s.pendingApprovals).where(eq(s.pendingApprovals.id, appr!.id));
    const pc = row.proposed_content as { content?: { text?: string } };
    expect(pc.content?.text).toBe("After edit — saved live");
  });

  it("POST /approvals/:id/edit on a foreign/missing approval -> 404", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/approvals/dddddddd-0000-4000-8000-00000000aa02/edit", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ text: "nope" }),
    });
    expect(res.status).toBe(404);
  });

  // ADDEL1: full deletion — distinct from Reject (which keeps a visible resolved row). Both the
  // inbox thread and the Approvals page render the SAME pendingApprovals row, so a delete via
  // either route makes it disappear from both surfaces at once.
  describe("ADDEL1 — delete a draft/approval entirely", () => {
    async function seedDraft(overrides: Record<string, unknown> = {}) {
      const [rule] = await db.insert(s.autoReplyRules).values({
        workspace_id: WS, name: "Delete-me rule", trigger_type: "keyword",
        trigger_config: { keywords: [{ value: "x", match_type: "contains" }] },
        response_type: "text", response_config: { text: "x" }, requires_approval: true,
      }).returning({ id: s.autoReplyRules.id });
      const [appr] = await db.insert(s.pendingApprovals).values({
        workspace_id: WS, rule_id: rule!.id, conversation_id: CONV, contact_id: CONTACT, channel_id: CH,
        recipient_platform_id: "PSID-D", proposed_content: { content: { text: "Delete me" } },
        ...overrides,
      }).returning({ id: s.pendingApprovals.id });
      return appr!.id;
    }

    it("DELETE /inbox/approval/:id removes the row from the DB and re-renders the thread", async () => {
      if (!TEST_DB) return;
      const id = await seedDraft();
      const res = await app.request(`/inbox/approval/${id}`, { method: "DELETE", headers: { cookie } });
      expect(res.status).toBe(200);
      expect(await db.query.pendingApprovals.findFirst({ where: eq(s.pendingApprovals.id, id) })).toBeUndefined();
    });

    it("DELETE /approvals/:id removes the row and it is gone from BOTH the inbox thread and Approvals", async () => {
      if (!TEST_DB) return;
      const id = await seedDraft();
      const res = await app.request(`/approvals/${id}`, { method: "DELETE", headers: { cookie } });
      expect(res.status).toBe(200);
      expect(await db.query.pendingApprovals.findFirst({ where: eq(s.pendingApprovals.id, id) })).toBeUndefined();
      const approvalsBody = await (await app.request("/approvals", { headers: { cookie } })).text();
      expect(approvalsBody).not.toContain("Delete me");
      const threadBody = await (await app.request(`/inbox/${CONV}`, { headers: { cookie, "hx-request": "true" } })).text();
      expect(threadBody).not.toContain("Delete me");
    });

    it("DELETE on a resolved (non-pending) row also removes it — history is purgeable", async () => {
      if (!TEST_DB) return;
      const id = await seedDraft({ status: "rejected", resolved_at: new Date() });
      const res = await app.request(`/approvals/${id}`, { method: "DELETE", headers: { cookie } });
      expect(res.status).toBe(200);
      expect(await db.query.pendingApprovals.findFirst({ where: eq(s.pendingApprovals.id, id) })).toBeUndefined();
    });

    it("DELETE on a foreign/missing id -> 404, nothing removed", async () => {
      if (!TEST_DB) return;
      const id = await seedDraft();
      const res = await app.request("/approvals/dddddddd-0000-4000-8000-00000000aa03", { method: "DELETE", headers: { cookie } });
      expect(res.status).toBe(404);
      expect(await db.query.pendingApprovals.findFirst({ where: eq(s.pendingApprovals.id, id) })).toBeTruthy();
    });
  });

  it("inbox deep-link (?open=) self-loads the target conversation thread", async () => {
    if (!TEST_DB) return;
    const body = await (await app.request(`/inbox?open=${CONV}`, { headers: { cookie } })).text();
    expect(body).toContain(`hx-get="/inbox/${CONV}"`);
    expect(body).toContain('hx-trigger="load"');
  });
});

describe("dashboard rule builder", () => {
  it("ignores a stale hidden postback payload when the trigger is not postback", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/rules", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "K-106", trigger_type: "keyword", keywords: "hi", payload: "STALE_PAYLOAD", text: "hello" }),
    });
    expect(res.status).toBe(200);
    const rule = await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.name, "K-106") });
    expect(rule).toBeTruthy();
    expect((rule!.trigger_config as Record<string, unknown>).payload).toBeUndefined();
  });

  it("scopes a rule to one channel on create and clears it on edit", async () => {
    if (!TEST_DB) return;
    // A real channel id (the API validates channel_id as a strict v4 UUID, like gen_random_uuid).
    const SCOPED_CH = "dddddddd-0000-4000-8000-000000005c01";
    await db.insert(s.channels).values({ id: SCOPED_CH, workspace_id: WS, platform: "youtube", platform_id: "YT-SCOPE", display_name: "My channel", token_encrypted: "x", webhook_secret: "ssc", status: "active" });

    const created = await app.request("/rules", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "ScopedRule", trigger_type: "comment_keyword", keywords: "info", text: "hello", channel_id: SCOPED_CH }),
    });
    expect(created.status).toBe(200);
    const rule = await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.name, "ScopedRule") });
    expect(rule!.channel_id).toBe(SCOPED_CH);
    // The list shows the channel scope, not "All channels".
    expect(await created.text()).toContain("My channel");

    // Editing with an empty channel clears the scope back to all channels.
    const edited = await app.request(`/rules/${rule!.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "ScopedRule", keywords: "info", text: "hello", channel_id: "" }),
    });
    expect(edited.status).toBe(200);
    const after = await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.id, rule!.id) });
    expect(after!.channel_id).toBeNull();
  });

  it("edit form shows and lets you change a rule's action buttons (link in DM)", async () => {
    if (!TEST_DB) return;
    const [seeded] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "LM rule", trigger_type: "comment_keyword", is_active: true, cooldown_seconds: 0,
      trigger_config: { keywords: [{ value: "info", match_type: "contains" }] },
      response_type: "text",
      response_config: {
        text: "Here you go!", reply_mode: "both",
        buttons: [{ title: "Get the kit", url: "https://sellf.example/p/kit" }],
        quick_replies: [{ content_type: "user_email" }],
      },
    }).returning({ id: s.autoReplyRules.id });

    // The edit form pre-fills the existing button (not an opaque "kept as-is" note).
    const editForm = await (await app.request(`/rules/${seeded!.id}/edit`, { headers: { cookie } })).text();
    expect(editForm).toContain("https://sellf.example/p/kit");
    expect(editForm).toContain("user_email");
    expect(editForm).not.toContain("kept as-is");

    // Saving a changed button replaces it in the stored config.
    const res = await app.request(`/rules/${seeded!.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "LM rule", keywords: "info", text: "Here you go!", reply_mode: "both",
        buttons_json: JSON.stringify([{ title: "Pobierz", url: "https://sellf.example/p/v2" }]),
        quick_replies_json: JSON.stringify([{ content_type: "user_phone_number" }]),
      }),
    });
    expect(res.status).toBe(200);
    const after = await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.id, seeded!.id) });
    const rc = after!.response_config as Record<string, unknown>;
    expect(rc.buttons).toEqual([{ title: "Pobierz", url: "https://sellf.example/p/v2" }]);
    expect(rc.quick_replies).toEqual([{ content_type: "user_phone_number" }]);
  });

  it("AI rephrase toggle: create sets response_config.ai_rephrase, edit can turn it off", async () => {
    if (!TEST_DB) return;
    // Licensed instance (licenseInstance in beforeAll) → the create form renders the rephrase toggle.
    const form = await (await app.request("/rules", { headers: { cookie } })).text();
    expect(form).toContain("Rephrase with AI for variety");

    const created = await app.request("/rules", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Rephrased", trigger_type: "keyword", keywords: "hi", text: "hello", ai_rephrase: "true" }),
    });
    expect(created.status).toBe(200);
    const rule = await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.name, "Rephrased") });
    expect((rule!.response_config as Record<string, unknown>).ai_rephrase).toBe(true);
    // The list summary flags it.
    expect(await (await app.request("/rules", { headers: { cookie } })).text()).toContain("AI rephrase");

    // Editing with the toggle off removes the flag.
    const edited = await app.request(`/rules/${rule!.id}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Rephrased", keywords: "hi", text: "hello", ai_rephrase: "false" }),
    });
    expect(edited.status).toBe(200);
    const after = await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.id, rule!.id) });
    expect((after!.response_config as Record<string, unknown>).ai_rephrase).toBeUndefined();
  });

  it("rules list names a sequence only when it belongs to the current workspace", async () => {
    if (!TEST_DB) return;
    const OTHER_WS = "dddddddd-0000-0000-0000-0000000000b1";
    await db.delete(s.workspaces).where(eq(s.workspaces.id, OTHER_WS));
    await db.insert(s.workspaces).values({ id: OTHER_WS, name: "Other", slug: `o-${OTHER_WS}` });
    try {
      const [own, other] = await db.insert(s.sequences).values([
        { workspace_id: WS, name: "Own welcome drip" },
        { workspace_id: OTHER_WS, name: "Other workspace drip" },
      ]).returning({ id: s.sequences.id });
      await db.insert(s.autoReplyRules).values([own!, other!].map((seq, i) => ({
        workspace_id: WS, name: `Seq rule ${i}`, trigger_type: "keyword" as const, trigger_config: { keywords: ["hi"] },
        response_type: "sequence" as const, response_config: { sequence_id: seq.id },
      })));
      const body = await (await app.request("/rules", { headers: { cookie } })).text();
      expect(body).toContain("Own welcome drip");
      expect(body).not.toContain("Other workspace drip");
      expect(body).toContain("(deleted sequence)");
    } finally {
      await db.delete(s.workspaces).where(eq(s.workspaces.id, OTHER_WS));
    }
  });

  it("rules list shows what each rule does — keywords, reply text and button link", async () => {
    if (!TEST_DB) return;
    await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "Summary rule", trigger_type: "comment_keyword", is_active: true, cooldown_seconds: 0,
      trigger_config: { keywords: [{ value: "promo", match_type: "contains" }] },
      response_type: "text",
      response_config: { text: "Grab the deal here", reply_mode: "both", buttons: [{ title: "Open", url: "https://sellf.example/p/deal" }] },
    });
    const body = await (await app.request("/rules", { headers: { cookie } })).text();
    expect(body).toContain("promo"); // keyword
    expect(body).toContain("Grab the deal here"); // reply text preview
    expect(body).toContain("https://sellf.example/p/deal"); // button link
  });

  it("duplicate opens a pre-filled Create form (no save until submit, source untouched)", async () => {
    if (!TEST_DB) return;
    const [seeded] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "Original rule", trigger_type: "comment_keyword", is_active: true, cooldown_seconds: 0,
      trigger_config: { keywords: [{ value: "info", match_type: "contains" }] },
      response_type: "text",
      response_config: {
        text: "Here you go!", reply_mode: "both",
        buttons: [{ title: "Get the kit", url: "https://sellf.example/p/kit" }],
        quick_replies: [{ content_type: "user_email" }],
      },
      requires_approval: true,
    }).returning({ id: s.autoReplyRules.id });

    // The list offers a Duplicate button per rule.
    const list = await (await app.request("/rules", { headers: { cookie } })).text();
    expect(list).toContain(`/rules/${seeded!.id}/duplicate`);

    // The duplicate form is a CREATE form (POSTs to /rules), pre-filled with the source's values.
    const form = await (await app.request(`/rules/${seeded!.id}/duplicate`, { headers: { cookie } })).text();
    expect(form).toContain("Duplicate rule");
    expect(form).toContain('hx-post="/rules"'); // create, not PATCH to the source
    expect(form).not.toContain(`hx-post="/rules/${seeded!.id}"`);
    expect(form).toContain("Original rule (copy)"); // name pre-filled with the copy suffix
    expect(form).toContain("value=\"info\""); // keywords
    expect(form).toContain("Here you go!"); // reply text
    expect(form).toContain("https://sellf.example/p/kit"); // button carried over
    expect(form).toContain("user_email"); // quick reply carried over
    expect(form).toContain("Cancel"); // escape hatch back to the list

    // Opening the duplicate form must NOT have persisted anything — the source is the only rule.
    expect(await db.query.autoReplyRules.findMany({ where: eq(s.autoReplyRules.workspace_id, WS) })).toHaveLength(1);

    // Submitting the duplicated payload creates a NEW rule (the source keeps its id/name).
    const created = await app.request("/rules", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Original rule (copy)", trigger_type: "comment_keyword", keywords: "info",
        text: "Here you go!", reply_mode: "both",
        buttons_json: JSON.stringify([{ title: "Get the kit", url: "https://sellf.example/p/kit" }]),
        quick_replies_json: JSON.stringify([{ content_type: "user_email" }]),
        requires_approval: "true",
      }),
    });
    expect(created.status).toBe(200);
    const all = await db.query.autoReplyRules.findMany({ where: eq(s.autoReplyRules.workspace_id, WS) });
    expect(all).toHaveLength(2);
    const copy = await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.name, "Original rule (copy)") });
    expect(copy!.id).not.toBe(seeded!.id); // a brand-new rule, not the source mutated
    const rc = copy!.response_config as Record<string, unknown>;
    expect(rc.text).toBe("Here you go!");
    expect(rc.buttons).toEqual([{ title: "Get the kit", url: "https://sellf.example/p/kit" }]);
    expect(copy!.requires_approval).toBe(true);
  });
});

describe("channel detail page", () => {
  it.each(["card", "media"] as const)("selects only the saved Story mode %s", async mode => {
    await db.update(s.channels).set({ default_auto_story_mode: mode }).where(eq(s.channels.id, CH));
    const body = await (await app.request(`/channels/${CH}`, { headers: { cookie } })).text();
    const options = body.match(/<select name="mode"[^>]*>([\s\S]*?)<\/select>/)![1]!;
    expect(options.match(/selected/g)).toHaveLength(1);
    expect(options).toContain(`value="${mode}" selected`);
  });

  it("links to the channel's inbox and shows PRO stats", async () => {
    if (!TEST_DB) return;
    const body = await (await app.request(`/channels/${CH}`, { headers: { cookie } })).text();
    expect(body).toContain(`/inbox?channel=${CH}`); // inbox filtered to this channel
    expect(body).toContain("View inbox");
    expect(body).toContain("Stats"); // PRO stats panel (license fixture = PRO)
    expect(body).toContain("Posts published");
    expect(body).not.toContain("Channel stats (posts &amp; messages) are a PRO feature");
  });

  it("shows neither an inbox link nor conversation counters for a publish-only channel", async () => {
    if (!TEST_DB) return;
    const [row] = await db.insert(s.channels).values({ workspace_id: WS, platform: "discord", platform_id: "discord-no-inbox", token_encrypted: "x", webhook_secret: "x", status: "active", connection_mode: "manual_token" }).returning({ id: s.channels.id });
    const body = await (await app.request(`/channels/${row!.id}`, { headers: { cookie } })).text();
    await db.delete(s.channels).where(eq(s.channels.id, row!.id));
    expect(body).toContain("Posts published");
    expect(body).not.toContain("View inbox");
    for (const label of ["Conversations", "Messages", "Comments"]) expect(body).not.toContain(`<div class="kpi-l">${label}</div>`);
  });
});

describe("dashboard events feed", () => {
  it("shows the event with a friendly label, platform and subject name", async () => {
    if (!TEST_DB) return;
    await db.insert(s.events).values({
      workspace_id: WS, type: "channel.needs_reauth", subject_type: "channel", subject_id: CH,
      payload: { platform: "instagram", displayName: "Acme IG" },
    });
    const body = await (await app.request("/activity?source=events", { headers: { cookie } })).text();
    expect(body).toContain("Channel needs re-auth"); // friendly label, not the raw type
    expect(body).toContain("Instagram"); // platform column
    expect(body).toContain("Acme IG"); // subject name from payload
    expect(body).not.toContain("No events yet");
  });
});

describe("dashboard inbox conversation controls", () => {
  it("pauses automation from the inbox via the control route", async () => {
    if (!TEST_DB) return;
    const res = await app.request(`/inbox/${CONV}/conversation`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ is_automation_paused: true }),
    });
    expect(res.status).toBe(200);
    // The pause control is now the auto-replies toggle switch — paused renders its "off" label.
    expect(await res.text()).toContain("Auto-replies paused");
    const conv = await db.query.conversations.findFirst({ where: eq(s.conversations.id, CONV), columns: { is_automation_paused: true } });
    expect(conv?.is_automation_paused).toBe(true);
  });

  it("shows a contact's reaction interleaved in the thread", async () => {
    if (!TEST_DB) return;
    await db.insert(s.messageReactions).values({
      workspace_id: WS, channel_id: CH, conversation_id: CONV, contact_id: CONTACT,
      reacted_mid: "m-thread", reaction_type: "love", emoji: "❤️",
    });
    const res = await app.request(`/inbox/${CONV}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    // The reaction is a compact emoji pill (no "reacted" word), folded onto the message it follows.
    const body = await res.text();
    expect(body).toContain("msg-react");
    expect(body).toContain("❤️");
  });

  it("disables the composer with the reason when the 24h window has closed", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date(Date.now() - 48 * 60 * 60 * 1000) }).where(eq(s.conversations.id, CONV));
    const body = await (await app.request(`/inbox/${CONV}`, { headers: { cookie } })).text();
    expect(body).toContain("24h reply window closed");
    expect(body).toContain("data-window-closed");
    expect(body).not.toContain("/inbox/" + CONV + "/reply");
  });

  it("shows no window heads-up while the conversation is well within the 24h window", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ last_inbound_at: new Date() }).where(eq(s.conversations.id, CONV));
    const body = await (await app.request(`/inbox/${CONV}`, { headers: { cookie } })).text();
    expect(body).not.toContain("human-agent");
    expect(body).not.toContain("window closes in");
  });

  it("renders a comment in its thread (not 'No messages yet') with post + auto-DM status", async () => {
    if (!TEST_DB) return;
    const COMMENT_CONV = "dddddddd-0000-0000-0000-0000000000c1";
    await db.insert(s.conversations).values({
      id: COMMENT_CONV, workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook",
      thread_type: "comment", thread_ref: "POST-42",
    });
    await db.insert(s.commentLogs).values({
      channel_id: CH, workspace_id: WS, conversation_id: COMMENT_CONV, post_id: "POST-42",
      platform_comment_id: "cmt-1", author_id: "PSID-D", author_name: "rin", comment_text: "😂😂",
      dm_sent: true, reply_sent: true, reply_text: "Thanks for commenting!",
    });
    // the contact's DM thread already exists (the beforeEach-seeded CONV) → the comment item links to it
    const res = await app.request(`/inbox/${COMMENT_CONV}`, { headers: { cookie } });
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain("😂😂");
    expect(body).toContain("commented");
    expect(body).toContain("POST-42");
    expect(body).toContain("Thanks for commenting!"); // the actual public reply text
    expect(body).toContain("auto-DM sent");
    expect(body).toContain("open DM thread"); // link to the separate DM thread
    // FB post link (postId → facebook.com)
    expect(body).toContain("facebook.com/POST-42");
    expect(body).toContain(">view post ↗");
    expect(body).not.toContain("No messages yet");
  });

  it("links an Instagram comment to its stored permalink (media id has no constructable URL)", async () => {
    if (!TEST_DB) return;
    const IG_CH = "dddddddd-0000-0000-0000-0000000000e1";
    const IG_CONTACT = "dddddddd-0000-0000-0000-0000000000e2";
    const IG_CONV = "dddddddd-0000-0000-0000-0000000000e3";
    await db.insert(s.channels).values({ id: IG_CH, workspace_id: WS, platform: "instagram", platform_id: "IG-PERMA", display_name: "IG", token_encrypted: "x", webhook_secret: "se1", status: "active" });
    await db.insert(s.contacts).values({ id: IG_CONTACT, workspace_id: WS, display_name: "Iga" });
    await db.insert(s.conversations).values({
      id: IG_CONV, workspace_id: WS, channel_id: IG_CH, contact_id: IG_CONTACT, platform: "instagram",
      thread_type: "comment", thread_ref: "18115367134699712",
    });
    await db.insert(s.commentLogs).values({
      channel_id: IG_CH, workspace_id: WS, conversation_id: IG_CONV, post_id: "18115367134699712",
      post_url: "https://www.instagram.com/reel/DYuqTvIFHO2/",
      platform_comment_id: "ig-cmt-1", author_id: "IG-SENDER", author_name: "iga", comment_text: "love this",
    });
    const body = await (await app.request(`/inbox/${IG_CONV}`, { headers: { cookie } })).text();
    expect(body).toContain("love this");
    expect(body).toContain("https://www.instagram.com/reel/DYuqTvIFHO2/"); // clickable permalink
  });

  it("labels a comment with the published post's content title when platform_post_id matches", async () => {
    if (!TEST_DB) return;
    const TITLE = "5 automatyzacji, które oszczędzają godzinę dziennie";
    const CONTENT_ID = "dddddddd-0000-0000-0000-0000000000f1";
    const TITLED_CONV = "dddddddd-0000-0000-0000-0000000000f2";
    await db.insert(s.content).values({ id: CONTENT_ID, workspace_id: WS, title: TITLE, status: "published" });
    // The published FB post carries the platform-assigned id the comment will reference.
    await db.insert(s.posts).values({
      workspace_id: WS, content_id: CONTENT_ID, platform: "facebook", status: "published", platform_post_id: "POST-TITLED",
    });
    await db.insert(s.conversations).values({
      id: TITLED_CONV, workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook",
      thread_type: "comment", thread_ref: "POST-TITLED",
    });
    await db.insert(s.commentLogs).values({
      channel_id: CH, workspace_id: WS, conversation_id: TITLED_CONV, post_id: "POST-TITLED",
      platform_comment_id: "cmt-titled", author_id: "PSID-T", author_name: "tom", comment_text: "great post",
    });
    const body = await (await app.request(`/inbox/${TITLED_CONV}`, { headers: { cookie } })).text();
    expect(body).toContain(`>${TITLE} ↗`); // the resolved title is the cmt-link label, not the raw post id
    expect(body).toContain("facebook.com/POST-TITLED"); // href still points at the post permalink
  });

  it("labels a YouTube comment with the stored video title as text, after our own content title", async () => {
    if (!TEST_DB) return;
    const YT_CH = "dddddddd-0000-0000-0000-0000000000b1";
    const YT_CONV = "dddddddd-0000-0000-0000-0000000000b2";
    const CONTENT_ID = "dddddddd-0000-0000-0000-0000000000b3";
    await db.insert(s.channels).values({ id: YT_CH, workspace_id: WS, platform: "youtube", platform_id: "UC-title", token_encrypted: "x", webhook_secret: "se2", status: "active" });
    await db.insert(s.conversations).values({ id: YT_CONV, workspace_id: WS, channel_id: YT_CH, contact_id: CONTACT, platform: "youtube", thread_type: "comment", thread_ref: "VID-T" });
    await db.insert(s.commentLogs).values({
      channel_id: YT_CH, workspace_id: WS, conversation_id: YT_CONV, post_id: "VID-T", post_title: `<img src=x> Tom's "film"`,
      platform_comment_id: "yt-title-1", comment_text: "nice",
    });
    const thread = async () => (await app.request(`/inbox/${YT_CONV}`, { headers: { cookie } })).text();
    const external = await thread();
    expect(external).toContain(">&lt;img src=x&gt; Tom&#39;s &quot;film&quot; ↗");
    expect(external).not.toContain("<img src=x>");
    await db.insert(s.content).values({ id: CONTENT_ID, workspace_id: WS, title: "Our own title", status: "published" });
    await db.insert(s.posts).values({ workspace_id: WS, content_id: CONTENT_ID, platform: "youtube", status: "published", platform_post_id: "VID-T" });
    expect(await thread()).toContain(">Our own title ↗");
  });

  it("names the publishing channel next to a YouTube comment, as text, and not on Facebook", async () => {
    if (!TEST_DB) return;
    const YT_CH = "dddddddd-0000-0000-0000-0000000000c1";
    const YT_CONV = "dddddddd-0000-0000-0000-0000000000c2";
    await db.insert(s.channels).values({ id: YT_CH, workspace_id: WS, platform: "youtube", platform_id: "UC-name", display_name: `<b>Client's</b> channel`, username: "@handle", token_encrypted: "x", webhook_secret: "se3", status: "active" });
    await db.insert(s.conversations).values({ id: YT_CONV, workspace_id: WS, channel_id: YT_CH, contact_id: CONTACT, platform: "youtube", thread_type: "comment", thread_ref: "VID-N" });
    await db.insert(s.commentLogs).values({ channel_id: YT_CH, workspace_id: WS, conversation_id: YT_CONV, post_id: "VID-N", post_title: "Film", platform_comment_id: "yt-name-1", comment_text: "nice" });
    const get = async (path: string) => (await app.request(path, { headers: { cookie } })).text();
    for (const path of [`/inbox/${YT_CONV}`, `/inbox/${YT_CONV}/messages`]) {
      expect(await get(path)).toContain(`<span class="cmt-channel">&lt;b&gt;Client&#39;s&lt;/b&gt; channel</span>`);
    }
    await db.update(s.channels).set({ display_name: "" }).where(eq(s.channels.id, YT_CH));
    expect(await get(`/inbox/${YT_CONV}`)).toContain(`<span class="cmt-channel">@handle</span>`);
    await db.insert(s.commentLogs).values({ channel_id: CH, workspace_id: WS, conversation_id: CONV, post_id: "POST-N", platform_comment_id: "fb-name-1", comment_text: "nice" });
    const facebook = await get(`/inbox/${CONV}`);
    expect(facebook).toContain(`<div class="cmt-top">`);
    expect(facebook).not.toContain("cmt-channel");
  });

  it("links a contact to its conversations and the inbox filters by contact", async () => {
    if (!TEST_DB) return;
    // CONTACT (seeded) owns CONV on CH. A second contact with no conversation.
    const OTHER = "dddddddd-0000-4000-8000-0000000000cc";
    await db.insert(s.contacts).values({ id: OTHER, workspace_id: WS, display_name: "No Threads Person" });

    const list = await (await app.request(`/contacts?open=${CONTACT}`, { headers: { cookie } })).text();
    expect(list).toContain(`/inbox?contact=${CONTACT}`); // per-contact inbox deep-link

    // Inbox filtered to CONTACT shows their conversation; filtered to OTHER shows none.
    const forContact = await (await app.request(`/inbox?contact=${CONTACT}`, { headers: { cookie } })).text();
    expect(forContact).not.toContain("No conversations"); // CONTACT has CONV
    const forOther = await (await app.request(`/inbox?contact=${OTHER}`, { headers: { cookie } })).text();
    // OTHER has no conversation → the conv list is empty (no conversation rows for OTHER).
    expect(forOther).not.toContain(`hx-get="/inbox/${CONV}"`);
  });

  it("contacts view filters by channel + platform (auto-assignment)", async () => {
    if (!TEST_DB) return;
    const CH3 = "dddddddd-0000-0000-0000-0000000000d1";
    const CONTACT3 = "dddddddd-0000-0000-0000-0000000000d2";
    await db.insert(s.channels).values({ id: CH3, workspace_id: WS, platform: "instagram", platform_id: "IG-CT", display_name: "IG Shop", token_encrypted: "x", webhook_secret: "s3", status: "active" });
    await db.insert(s.contacts).values({ id: CONTACT3, workspace_id: WS, display_name: "IG Only Person" });
    await db.insert(s.contactChannels).values({ contact_id: CONTACT3, channel_id: CH3, platform_sender_id: "IGSENDER", platform_username: "ig_only" });

    // page shows the channel + platform filter dropdowns (now that there are 2 channels / platforms)
    const page = await (await app.request("/contacts", { headers: { cookie } })).text();
    expect(page).toContain("Channel: all");
    expect(page).toContain("Platform: all");
    expect(page).toContain("IG Shop");

    // channel filter → only the IG contact
    const byChannel = await (await app.request(`/contacts?channel=${CH3}`, { headers: { cookie } })).text();
    expect(byChannel).toContain("IG Only Person");
    expect(byChannel).not.toContain("dylankelly"); // (the FB-seeded CONTACT has no such name; just ensure scoping)

    // platform filter → instagram only
    const byPlatform = await (await app.request("/contacts?platform=instagram", { headers: { cookie } })).text();
    expect(byPlatform).toContain("IG Only Person");
    expect(byPlatform).toContain("@ig_only"); // handle shown
  });

  it("offers a channel filter dropdown and filters by channel", async () => {
    if (!TEST_DB) return;
    // a second channel so the dropdown renders (>1 channel)
    const CH2 = "dddddddd-0000-0000-0000-0000000000c8";
    await db.insert(s.channels).values({ id: CH2, workspace_id: WS, platform: "instagram", platform_id: "IG-D2", display_name: "Second IG", token_encrypted: "x", webhook_secret: "s2", status: "active" });
    await db.insert(s.conversations).values({ id: "dddddddd-0000-0000-0000-0000000000c9", workspace_id: WS, channel_id: CH2, contact_id: CONTACT, platform: "instagram", thread_type: "dm", thread_ref: "ig", last_message_preview: "from second channel" });
    const page = await (await app.request("/inbox", { headers: { cookie } })).text();
    expect(page).toContain("All channels");
    expect(page).toContain("Second IG");
    // filter to CH2 only → the CH (default CONV) conversation is excluded
    const filtered = await (await app.request(`/inbox/list?filter=all&channel=${CH2}`, { headers: { cookie } })).text();
    expect(filtered).toContain("from second channel");
  });

  it("filters the inbox list by comment vs dm threads", async () => {
    if (!TEST_DB) return;
    const COMMENT_CONV = "dddddddd-0000-0000-0000-0000000000c2";
    await db.insert(s.conversations).values({
      id: COMMENT_CONV, workspace_id: WS, channel_id: CH, contact_id: CONTACT, platform: "facebook",
      thread_type: "comment", thread_ref: "POST-99", last_message_preview: "a comment preview",
    });
    const comments = await (await app.request("/inbox/list?filter=comment", { headers: { cookie } })).text();
    expect(comments).toContain("a comment preview");
    const dms = await (await app.request("/inbox/list?filter=dm", { headers: { cookie } })).text();
    expect(dms).not.toContain("a comment preview"); // the DM filter excludes the comment thread
  });

  it("triage: Done hides a conversation from the active list and surfaces it under the Done filter", async () => {
    if (!TEST_DB) return;
    // Mark CONV done via the same status mutation the Done button fires.
    const done = await app.request(`/inbox/${CONV}/conversation`, {
      method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ status: "closed" }),
    });
    expect(done.status).toBe(200);

    // Default (Open) list excludes it; the Done filter includes it and the pill shows a count.
    const openList = await (await app.request("/inbox/list?filter=open", { headers: { cookie } })).text();
    expect(openList).not.toContain(`hx-get="/inbox/${CONV}"`);
    const doneList = await (await app.request("/inbox/list?filter=done", { headers: { cookie } })).text();
    expect(doneList).toContain(`hx-get="/inbox/${CONV}"`);
    expect(doneList).toMatch(/Done \(\d+\)/); // pill badge with the archived count
  });

  it("shows a clearable contact-filter chip when scoped to one contact", async () => {
    if (!TEST_DB) return;
    const scoped = await (await app.request(`/inbox/list?contact=${CONTACT}`, { headers: { cookie } })).text();
    expect(scoped).toContain("conv-contact-chip");
    expect(scoped).toContain("contact=all"); // the ✕ clears back to everyone
  });

  it("preserves list parameters when opening a thread and does not push its loader again", async () => {
    if (!TEST_DB) return;
    const current = `http://localhost:3000/inbox?channel=${CH}&pages=2&search=hello`;
    const opening = await app.request(`/inbox/${CONV}`, { headers: { cookie, "hx-request": "true", "hx-current-url": current } });
    expect(opening.headers.get("HX-Push-Url")).toBe(`/inbox?channel=${CH}&pages=2&search=hello&open=${CONV}`);
    const loading = await app.request(`/inbox/${CONV}`, { headers: { cookie, "hx-request": "true", "hx-current-url": `${current}&open=${CONV}` } });
    expect(loading.headers.get("HX-Push-Url")).toBeNull();
    const restoring = await app.request("/inbox/list?pages=2", { headers: { cookie, "X-Inbox-Refresh": "true" } });
    expect(restoring.headers.get("HX-Push-Url")).toBeNull();
  });

  it("pages the inbox list with an Older button: 50 rows, then the rest, no gaps or repeats (ties on the boundary)", async () => {
    if (!TEST_DB) return;
    const CHP = "dddddddd-0000-0000-0000-0000000000ca";
    await db.insert(s.channels).values({ id: CHP, workspace_id: WS, platform: "instagram", platform_id: "IG-PAGE", display_name: "Paged IG", token_encrypted: "x", webhook_secret: "sp", status: "active" });
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    // rows 49 and 50 share a timestamp, so the cursor must tie-break on id
    await db.insert(s.conversations).values(Array.from({ length: 55 }, (_, i) => ({
      id: `dddddddd-0000-0000-0000-${String(1000 + i).padStart(12, "0")}`, workspace_id: WS, channel_id: CHP, contact_id: CONTACT,
      platform: "instagram" as const, thread_type: "dm" as const, thread_ref: `pg${i}`, last_message_preview: `paged ${i}`,
      last_message_at: new Date(base - Math.min(i, 49) * 60_000),
    })));
    const ids = (h: string) => [...h.matchAll(/hx-get="\/inbox\/(dddddddd-0000-0000-0000-\d{12})"/g)].map((m) => m[1]);
    const first = await (await app.request(`/inbox/list?channel=${CHP}`, { headers: { cookie } })).text();
    expect(ids(first)).toHaveLength(50);
    const older = first.match(/hx-get="(\/inbox\/older\?before=[^"]+)"/);
    expect(older).not.toBeNull();
    const second = await (await app.request(`${older![1]!.replace(/&amp;/g, "&")}&channel=${CHP}`, { headers: { cookie } })).text();
    expect(ids(second)).toHaveLength(5);
    expect(new Set([...ids(first), ...ids(second)]).size).toBe(55);
    expect(second).not.toContain("conv-older"); // last page: no further button
    const restored = await (await app.request(`/inbox?channel=${CHP}&pages=2`, { headers: { cookie } })).text();
    expect(ids(restored)).toEqual([...ids(first), ...ids(second)]);
    await db.delete(s.conversations).where(eq(s.conversations.channel_id, CHP));
    await db.delete(s.channels).where(eq(s.channels.id, CHP));
  });

  // Bug: the unread dot was position:absolute at the same right edge as the timestamp, so it visually
  // overlapped the last character(s) of "36m" etc. Fixed by moving the dot INTO the same flex wrapper
  // as the timestamp (both flush right together, with a real gap between them) instead of floating an
  // absolutely-positioned circle on top of it.
  it("places the unread dot inside the same flex wrapper as the timestamp, not overlapping it", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ unread_count: 2 }).where(eq(s.conversations.id, CONV));
    const html = await (await app.request("/inbox/list?filter=all", { headers: { cookie } })).text();
    // conv-unread and conv-time must be siblings inside one wrapper — not conv-unread trailing the
    // whole row after </span></button> (its old position, which overlapped via position:absolute).
    expect(html).toMatch(/<span class="conv-time-wrap">\s*<span class="conv-unread"[^>]*><\/span>\s*<span class="conv-time">/);
  });

  it("renders no unread dot (and no empty wrapper artifact) for a read conversation", async () => {
    if (!TEST_DB) return;
    await db.update(s.conversations).set({ unread_count: 0 }).where(eq(s.conversations.id, CONV));
    const html = await (await app.request("/inbox/list?filter=all", { headers: { cookie } })).text();
    expect(html).not.toContain("conv-unread");
    expect(html).toContain("conv-time-wrap"); // the wrapper itself always renders (keeps time flush right)
  });

  it("control bar has a self-explanatory legend + clear labels", async () => {
    if (!TEST_DB) return;
    const body = await (await app.request(`/inbox/${CONV}`, { headers: { cookie } })).text();
    expect(body).toContain("what do these mean?");
    // The auto-replies toggle switch shows its "on" label when automation is active (default seed).
    expect(body).toContain("Auto-replies on");
  });
});

describe("dashboard sequence builder", () => {
  it("creates a sequence with a typed delay step from steps_json", async () => {
    if (!TEST_DB) return;
    const stepsJson = JSON.stringify([{ type: "message", content: "Hi" }, { type: "delay", delay_minutes: 120 }, { type: "message", content: "Bye" }]);
    const res = await app.request("/sequences", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Drip-114", steps_json: stepsJson }),
    });
    expect(res.status).toBe(200);
    const seq = await db.query.sequences.findFirst({ where: eq(s.sequences.name, "Drip-114"), columns: { steps: true } });
    const steps = seq!.steps as Array<{ type: string; delay_minutes?: number }>;
    expect(steps.map((x) => x.type)).toEqual(["message", "delay", "message"]);
    expect(steps[1].delay_minutes).toBe(120);
  });

  it("creates a sequence from the one-line-per-message text field", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/sequences", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Drip-text", steps: "Hi\n\nBye" }),
    });
    expect(res.status).toBe(200);
    const seq = await db.query.sequences.findFirst({ where: eq(s.sequences.name, "Drip-text"), columns: { steps: true } });
    expect(seq!.steps).toEqual([{ type: "message", content: "Hi" }, { type: "message", content: "Bye" }]);
  });
});

describe("dashboard API key scopes", () => {
  it("renders every catalog permission once with grouped presets and an empty initial selection", async () => {
    if (!TEST_DB) return;
    const body = await (await app.request("/settings/api-keys", { headers: { cookie } })).text();
    const rendered = [...body.matchAll(/data-api-scope type="checkbox" value="([^"]+)"/g)].map((match) => match[1]);
    expect(rendered).toHaveLength(API_SCOPES.length);
    expect([...rendered].sort()).toEqual([...API_SCOPES].sort());
    for (const preset of API_SCOPE_PRESETS) expect(body).toContain(`presets['${preset.id}']`);
    expect(body).toContain(">Select all</button>");
    expect(body).toContain(">Deselect all</button>");
    expect(body).toContain('<label class="label" for="api-key-name">Name</label>');
    expect(body).toContain('aria-live="polite"');
    expect(body).toContain(":disabled=\"scopes.length === 0\"");
  });

  it("creates a scoped key (not full-access) from the selected scopes", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/settings/api-keys", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Scoped-117", scopes_json: JSON.stringify(["contacts:read", "conversations:read"]) }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("contacts:read, conversations:read");
    const key = await db.query.apiKeys.findFirst({ where: eq(s.apiKeys.name, "Scoped-117"), columns: { scopes: true } });
    expect(key?.scopes).toEqual(["contacts:read", "conversations:read"]);
  });

  // deselecting every scope must NOT mint a full-access key (empty = full-access sentinel).
  it("rejects an all-deselected (empty) scope set instead of creating a full-access key", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/settings/api-keys", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Empty-130", scopes_json: JSON.stringify([]) }),
    });
    expect(res.status).toBe(422); // keeps the create sheet open with a notice, no key created
    const key = await db.query.apiKeys.findFirst({ where: eq(s.apiKeys.name, "Empty-130"), columns: { id: true } });
    expect(key).toBeUndefined();
  });

  it("stores the full current catalog explicitly when all permissions are selected", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/settings/api-keys", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "All-explicit-131", scopes_json: JSON.stringify(API_SCOPES) }),
    });
    expect(res.status).toBe(200);
    const key = await db.query.apiKeys.findFirst({ where: eq(s.apiKeys.name, "All-explicit-131"), columns: { scopes: true } });
    expect(key?.scopes).toEqual(API_SCOPES);
  });
});

describe("settings — Meta App config + alert webhook UI", () => {
  it("shows copy-ready OAuth redirect URIs + webhook URL derived from APP_URL", async () => {
    if (!TEST_DB) return;
    let body = "";
    for (const id of ["meta", "google", "linkedin", "x", "tiktok", "threads"]) body += await (await app.request(`/settings/integrations/${id}`, { headers: { cookie } })).text();
    expect(body).toContain("http://localhost:3000/api/oauth/facebook/callback");
    expect(body).toContain("http://localhost:3000/api/oauth/instagram/callback");
    expect(body).toContain("http://localhost:3000/api/oauth/youtube/callback"); // YouTube redirect URI
    expect(body).toContain("http://localhost:3000/api/webhooks/meta");
    // Direct-OAuth publishers (generic /api/oauth/connect/:platform flow) — LinkedIn/X/TikTok/Threads
    // must be listed too, not just the Meta-family + YouTube dedicated routes.
    expect(body).toContain("http://localhost:3000/api/oauth/connect/linkedin/callback");
    expect(body).toContain("http://localhost:3000/api/oauth/connect/x/callback");
    expect(body).toContain("http://localhost:3000/api/oauth/connect/tiktok/callback");
    expect(body).toContain("http://localhost:3000/api/oauth/connect/threads/callback");
  });

  it("saves an alert webhook with encrypted headers and echoes header NAMES (not values)", async () => {
    if (!TEST_DB) return;
    const save = await app.request("/settings/alert-webhook", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/hook", enabled: "true", headers: "Authorization: Bearer s3cr3t", extra: '{"to":"ops@x.com"}', selection: "type, detail" }),
    });
    expect(save.status).toBe(200);
    const html = await save.text();
    expect(html).toContain("Alert webhook saved.");
    expect(html).toContain("Authorization"); // name shown
    expect(html).not.toContain("s3cr3t"); // value never echoed

    const row = await db.query.alertWebhooks.findFirst({ where: eq(s.alertWebhooks.workspace_id, WS) });
    expect(row?.url).toBe("https://example.com/hook");
    expect(row?.custom_headers_encrypted).toBeTruthy();
    expect(row?.custom_headers_encrypted).not.toContain("s3cr3t");
    expect(row?.field_selection).toEqual(["type", "detail"]);
  });

  it.each(["X-MQA18 no colon", "NoColon", ": empty-name", "Good: ok\nbad line"])(
    "MQA18-B01: malformed header line %j → 422 with the field message, nothing saved (not a 500)",
    async (headers) => {
      if (!TEST_DB) return;
      await db.delete(s.alertWebhooks).where(eq(s.alertWebhooks.workspace_id, WS));
      const res = await app.request("/settings/alert-webhook", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/hook", enabled: "true", headers, extra: "{}" }),
      });
      expect(res.status).toBe(422);
      expect(await res.text()).toContain("Each custom header line must look like Name: value.");
      expect(await db.query.alertWebhooks.findFirst({ where: eq(s.alertWebhooks.workspace_id, WS) })).toBeUndefined();
    },
  );

  it("rejects an alert webhook on a local or private address without saving", async () => {
    if (!TEST_DB) return;
    await db.delete(s.alertWebhooks).where(eq(s.alertWebhooks.workspace_id, WS));
    for (const url of ["https://127.0.0.1/hook", "https://localhost/hook", "https://10.0.0.8/hook"]) {
      const res = await app.request("/settings/alert-webhook", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ url, enabled: "true", extra: "{}" }),
      });
      expect(await res.text()).toMatch(/private, local or reserved/);
    }
    expect(await db.query.alertWebhooks.findFirst({ where: eq(s.alertWebhooks.workspace_id, WS) })).toBeUndefined();
  });

  it("rejects invalid extra-fields JSON without saving", async () => {
    if (!TEST_DB) return;
    await db.delete(s.alertWebhooks).where(eq(s.alertWebhooks.workspace_id, WS));
    const res = await app.request("/settings/alert-webhook", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/hook", enabled: "true", extra: "{not json" }),
    });
    expect((await res.text())).toContain("valid JSON");
    const row = await db.query.alertWebhooks.findFirst({ where: eq(s.alertWebhooks.workspace_id, WS) });
    expect(row).toBeUndefined();
  });
});

describe("channels — managed connection section", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  function mockGraph() {
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/me/accounts") && url.includes("instagram_business_account"))
        return Promise.resolve(Response.json({ data: [{ id: "FB9", name: "Page Nine", access_token: "PT9", instagram_business_account: { id: "IG9", name: "IG Nine", username: "ig_nine", profile_picture_url: "p" } }] }));
      if (url.includes("/me/accounts")) return Promise.resolve(Response.json({ data: [{ id: "FB9", name: "Page Nine", access_token: "PT9" }] }));
      if (url.includes("/me?")) return Promise.resolve(Response.json({ id: "MASTER9", name: "Master Nine" }));
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    }) as typeof fetch;
  }

  it("one header CTA opens the connect sheet with grouped tiles and one token entry point", async () => {
    if (!TEST_DB) return;
    const body = await (await app.request("/channels", { headers: { cookie } })).text();
    expect(body).toMatch(/<button class="btn btn-primary ch-connect-cta"[^>]*>[\s\S]*?Connect channel<\/button>/);
    expect(body).toContain('<dialog class="sheet ch-sheet" id="connect-sheet"');
    expect(body).not.toContain(`x-init="$el.showModal()"`); // closed unless ?connect=1
    for (const g of ["Meta", "Video and social", "Messaging and email"]) expect(body).toContain(`<div class="ct-group">${g}</div>`);
    for (const href of ["/api/oauth/facebook", "/api/oauth/instagram-login", "/api/oauth/instagram", "/api/oauth/youtube", "/api/oauth/gmail"])
      expect(body).toContain(`class="ct-tile" href="${href}"`);
    expect(body).toContain("Which Instagram option should I use?");
    expect(body).toContain('hx-post="/channels/telegram/connect"');
    expect(body).toContain('hx-post="/channels/connect-token"');
    expect(body.match(/connect with a token/gi)).toHaveLength(1);
    expect(body).toContain('href="#sources"');
    // The old bottom-of-page connect section is gone; managed connections collapse under the list.
    expect(body).not.toContain("<h3>Connect a channel</h3>");
    expect(body).toMatch(/<details class="panel ch-sources" id="sources"(?! open)/);
  });

  it("?connect=1 opens the sheet on load (deep link from ⌘K)", async () => {
    if (!TEST_DB) return;
    const body = await (await app.request("/channels?connect=1", { headers: { cookie } })).text();
    expect(body).toContain('x-init="$el.showModal()"');
  });

  it("an empty workspace shows the platform tiles right on the page", async () => {
    if (!TEST_DB) return;
    const WS0 = "dddddddd-0000-0000-0000-0000000000c0";
    await db.delete(s.workspaces).where(eq(s.workspaces.id, WS0));
    await db.insert(s.workspaces).values({ id: WS0, name: "Empty", slug: `e-${WS0}` });
    await db.insert(s.workspaceMembers).values({ workspace_id: WS0, user_id: USER, role: "owner" });
    try {
      const { signSession } = await import("@/lib/auth");
      const body = await (await app.request("/channels", { headers: { cookie: `session=${await signSession(USER, WS0)}` } })).text();
      expect(body).toContain("Connect your first channel");
      // Tiles on the page AND in the sheet behind the header CTA.
      expect(body.split('class="ct-tile" href="/api/oauth/facebook"').length - 1).toBe(2);
    } finally {
      await db.delete(s.workspaces).where(eq(s.workspaces.id, WS0));
    }
  });

  it("FREE: PRO-only platforms are locked tiles that lead to the upgrade page", async () => {
    if (!TEST_DB) return;
    const { clearLicense } = await import("@/lib/license/gate");
    const { env } = await import("@/lib/env");
    await clearLicense();
    try {
      const body = await (await app.request("/channels", { headers: { cookie } })).text();
      expect(body).not.toContain('href="/api/oauth/youtube"');
      expect(body).not.toContain('hx-post="/channels/telegram/connect"');
      const at = body.indexOf("<b>YouTube</b>");
      const tile = body.slice(body.lastIndexOf("<a ", at), body.indexOf("</a>", at));
      expect(tile).toContain(`class="ct-tile is-locked" href="${env.LICENSE_UPGRADE_URL}"`);
      expect(tile).toContain("PRO");
      // FREE already has a Facebook channel → a second Facebook Page is locked too.
      expect(body).not.toContain('href="/api/oauth/facebook"');
    } finally {
      await licenseInstance();
    }
  });

  it("Managed connections start open when a source exists", async () => {
    if (!TEST_DB) return;
    await db.insert(s.accountSources).values({
      workspace_id: WS, provider: "meta", provider_account_id: "MASTER_OPEN", display_name: "Open Master",
      kind: "system_user", token_encrypted: "x", status: "active",
    });
    const body = await (await app.request("/channels", { headers: { cookie } })).text();
    expect(body).toContain('<details class="panel ch-sources" id="sources" open');
    expect(body).toContain("1 source");
  });

  it("edits a rule's name + reply text via the edit form, preserving advanced config", async () => {
    if (!TEST_DB) return;
    const RID = "dddddddd-0000-0000-0000-0000000000e1";
    await db.insert(s.autoReplyRules).values({
      id: RID, workspace_id: WS, name: "Greeter", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text",
      response_config: { text: "old reply", buttons: [{ title: "Visit", url: "https://example.com" }] },
    });
    // The edit form is prefilled
    const form = await (await app.request(`/rules/${RID}/edit`, { headers: { cookie } })).text();
    expect(form).toContain('value="Greeter"');
    expect(form).toContain("old reply");
    // Saving updates name + text + approval, and keeps the buttons we didn't touch
    const res = await app.request(`/rules/${RID}`, {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Greeter v2", keywords: "hi, hello", text: "new reply", requires_approval: "true" }),
    });
    expect(res.status).toBe(200);
    const updated = await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.id, RID) });
    expect(updated?.name).toBe("Greeter v2");
    expect((updated?.response_config as { text: string }).text).toBe("new reply");
    expect((updated?.response_config as { buttons: unknown[] }).buttons).toHaveLength(1); // preserved
    expect((updated?.trigger_config as { keywords: unknown[] }).keywords).toHaveLength(2);
    expect(updated?.requires_approval).toBe(true);
  });

  it("engagement shows the owning page name + a post link, not just the raw id", async () => {
    if (!TEST_DB) return;
    const PCH = "dddddddd-0000-0000-0000-0000000000a8";
    await db.insert(s.channels).values({ id: PCH, workspace_id: WS, platform: "facebook", platform_id: "PAGE1", display_name: "My FB Page", token_encrypted: "x", webhook_secret: "pp", status: "active" });
    await db.insert(s.postReactions).values({ workspace_id: WS, channel_id: PCH, post_id: "PAGE1_999", reactor_id: "r1", reactor_name: "Reactor One", reaction_type: "like" });
    const list = await (await app.request("/engagement", { headers: { cookie } })).text();
    expect(list).toContain("My FB Page");
    const body = await (await app.request(`/engagement?open=${encodeURIComponent(`${PCH}~PAGE1_999`)}`, { headers: { cookie } })).text();
    expect(body).toContain("View on Facebook");
    expect(body).toContain("Reactor One");
  });

  it("webhooks page separates incoming vs outgoing and explains the statuses", async () => {
    if (!TEST_DB) return;
    const body = await (await app.request("/webhooks", { headers: { cookie } })).text();
    expect(body).toContain("Incoming");
    expect(body).toContain("Outgoing");
    expect(body).toContain("What do the statuses mean?");
    expect(body).toContain("Matched an active rule"); // a legend entry
    expect(body).toContain("Stored for engagement only"); // the 'recorded' legend entry
  });

  it("shows PRO webhook delivery stats (outcome counts)", async () => {
    if (!TEST_DB) return;
    await db.insert(s.webhookEvents).values([
      { event_key: "st-1", channel_id: CH, event_type: "post_reaction", raw: {}, handling_status: "recorded" },
      { event_key: "st-2", channel_id: CH, event_type: "message", raw: {}, handling_status: "error", error_detail: "boom" },
    ]);
    const body = await (await app.request("/webhooks", { headers: { cookie } })).text();
    expect(body).toContain("Total received");
    expect(body).toContain("Engagement (likes/reactions)");
    expect(body).toContain("Errors");
  });

  it("webhook log details show the raw payload + what was triggered", async () => {
    if (!TEST_DB) return;
    const EV = "dddddddd-0000-0000-0000-0000000000e9";
    await db.insert(s.webhookEvents).values({
      id: EV, event_key: "k-detail-1", channel_id: CH, object: "page", event_type: "post_reaction", field: "feed",
      sender_id: "SENDER-1",
      raw: { entry: [{ changes: [{ value: { from: { id: "SENDER-1", name: "Noémie Pfirsch" }, item: "reaction" } }] }] },
      handling_status: "recorded",
    });
    const body = await (await app.request(`/activity?source=webhooks&open=${EV}`, { headers: { cookie } })).text();
    expect(body).toContain("Raw payload");
    expect(body).toContain("Noémie Pfirsch"); // name resolved from the payload, not the bare id
    expect(body).toContain("engagement only"); // recorded → nothing triggered
  });

  it("webhook log details are tenant-scoped — another workspace's event does not open", async () => {
    if (!TEST_DB) return;
    const WSX = "dddddddd-0000-0000-0000-0000000000f7";
    const CHX = "dddddddd-0000-0000-0000-0000000000f8";
    const EVX = "dddddddd-0000-0000-0000-0000000000f9";
    await db.delete(s.workspaces).where(eq(s.workspaces.id, WSX)); // self-heal: a prior crashed run may have leaked WSX before its cleanup below
    await db.insert(s.workspaces).values({ id: WSX, name: "X", slug: `x-${WSX}` });
    await db.insert(s.channels).values({ id: CHX, workspace_id: WSX, platform: "facebook", platform_id: "FB-X", token_encrypted: "x", webhook_secret: "wx", status: "active" });
    await db.insert(s.webhookEvents).values({ id: EVX, event_key: "k-x", channel_id: CHX, event_type: "message", raw: {}, handling_status: "fired" });
    const res = await app.request(`/activity?source=webhooks&open=${EVX}`, { headers: { cookie } });
    const body = await res.text();
    expect(body).not.toContain("Raw payload");
    expect(body).not.toContain('aria-label="Details"');
    await db.delete(s.workspaces).where(eq(s.workspaces.id, WSX));
  });

  it("filters contacts by brand", async () => {
    if (!TEST_DB) return;
    await db.insert(s.brands).values([
      { workspace_id: WS, key: "acme", name: "Acme" },
      { workspace_id: WS, key: "globex", name: "Globex" },
    ]);
    const chA = "dddddddd-0000-0000-0000-0000000000b1";
    const chB = "dddddddd-0000-0000-0000-0000000000b2";
    await db.insert(s.channels).values([
      { id: chA, workspace_id: WS, platform: "instagram", platform_id: "IG-A", token_encrypted: "x", webhook_secret: "ba", status: "active", brand_key: "acme" },
      { id: chB, workspace_id: WS, platform: "instagram", platform_id: "IG-B", token_encrypted: "x", webhook_secret: "bb", status: "active", brand_key: "globex" },
    ]);
    const ctA = "dddddddd-0000-0000-0000-0000000000c1";
    const ctB = "dddddddd-0000-0000-0000-0000000000c2";
    await db.insert(s.contacts).values([
      { id: ctA, workspace_id: WS, display_name: "AliceAcme" },
      { id: ctB, workspace_id: WS, display_name: "BobGlobex" },
    ]);
    await db.insert(s.contactChannels).values([
      { contact_id: ctA, channel_id: chA, platform_sender_id: "sa" },
      { contact_id: ctB, channel_id: chB, platform_sender_id: "sb" },
    ]);
    const body = await (await app.request("/contacts?brand=acme", { headers: { cookie } })).text();
    expect(body).toContain("AliceAcme");
    expect(body).not.toContain("BobGlobex");
  });

  it("the contacts page shows a brand filter when brands exist", async () => {
    if (!TEST_DB) return;
    await db.insert(s.brands).values([
      { workspace_id: WS, key: "acme", name: "Acme" },
      { workspace_id: WS, key: "globex", name: "Globex" },
    ]);
    const body = await (await app.request("/contacts", { headers: { cookie } })).text();
    expect(body).toContain('name="brand"');
    expect(body).toContain("Acme");
  });

  it("/api-keys redirects to the Settings API keys tab", async () => {
    if (!TEST_DB) return;
    const res = await app.request("/api-keys", { headers: { cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/settings/api-keys");
  });

  it("Settings → API keys tab embeds the create form + key list", async () => {
    if (!TEST_DB) return;
    const body = await (await app.request("/settings/api-keys", { headers: { cookie } })).text();
    expect(body).toContain('hx-post="/settings/api-keys"'); // the create form lives in Settings now
    expect(body).toContain('id="keys-area"');
    expect(body).toContain('value="content:read"');
    expect(body).toContain('value="content:write"');
    expect(body).toContain('value="posts:read"');
    expect(body).toContain('value="posts:write"');
    expect(body).toContain('value="brands:read"');
    expect(body).toContain('value="brands:write"');
    expect(body).toContain('value="media:write"');
    expect(body).not.toContain('href="/api-keys"'); // no longer a link-out
  });

  it("renders the @handle + avatar from the username/profile_picture columns (not metadata)", async () => {
    if (!TEST_DB) return;
    const CHH = "dddddddd-0000-0000-0000-0000000000f1";
    await db.insert(s.channels).values({
      id: CHH, workspace_id: WS, platform: "instagram", platform_id: "IG-HANDLE",
      display_name: "Handle Shop", username: "shop_handle", profile_picture: "https://example.com/pic.jpg",
      token_encrypted: "x", webhook_secret: "sh", status: "active", metadata: {},
    });
    const body = await (await app.request("/channels", { headers: { cookie } })).text();
    expect(body).toContain("@shop_handle");
    expect(body).toContain("https://example.com/pic.jpg");
  });

  it("Channels renders the managed-connection form + System User guide on PRO", async () => {
    if (!TEST_DB) return;
    // Managed connections live on the Channels page (UXFLOW1 stage 7, was Settings → Sources).
    const body = await (await app.request("/channels", { headers: { cookie } })).text();
    expect(body).toContain("Managed connections");
    expect(body).toContain("Connect all"); // the master-token form
    expect(body).toContain("System User"); // the guide CTA
  });

  it("Channels → Managed connections groups a master source's channels by platform with per-platform counts", async () => {
    if (!TEST_DB) return;
    const SRC = "dddddddd-0000-0000-0000-0000000000d1";
    await db.insert(s.accountSources).values({
      id: SRC, workspace_id: WS, provider: "meta", provider_account_id: "MASTER_G", display_name: "Big Master",
      kind: "system_user", token_encrypted: "x", status: "active",
    });
    await db.insert(s.channels).values([
      { workspace_id: WS, source_id: SRC, platform: "instagram", platform_id: "IG-G1", display_name: "IG One", token_encrypted: "x", webhook_secret: "g1", status: "active", connection_mode: "derived" },
      { workspace_id: WS, source_id: SRC, platform: "instagram", platform_id: "IG-G2", display_name: "IG Two", token_encrypted: "x", webhook_secret: "g2", status: "active", connection_mode: "derived" },
      { workspace_id: WS, source_id: SRC, platform: "facebook", platform_id: "FB-G1", display_name: "FB One", token_encrypted: "x", webhook_secret: "g3", status: "active", connection_mode: "derived" },
    ]);
    const body = await (await app.request("/channels", { headers: { cookie } })).text();
    expect(body).toContain("Big Master");
    expect(body).toContain("<details"); // collapsible platform groups
    expect(body).toContain("Instagram <span class=\"muted\" style=\"font-weight:400\">· 2");
    expect(body).toContain("Facebook <span class=\"muted\" style=\"font-weight:400\">· 1");
    expect(body).toContain("3 channels across 2 platforms");
  });

  it("connecting a master token via /sources renders the source with its derived channels", async () => {
    if (!TEST_DB) return;
    mockGraph();
    const res = await app.request("/sources", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ token: "MASTER_TOKEN_dashboard_xxxx" }),
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Master Nine");
    expect(html).toContain("@ig_nine");

    const src = await db.query.accountSources.findFirst({ where: eq(s.accountSources.workspace_id, WS) });
    expect(src?.provider_account_id).toBe("MASTER9");
    const derived = await db.query.channels.findMany({ where: eq(s.channels.source_id, src!.id) });
    expect(derived).toHaveLength(2);
  });

  // ── ENGAGE2: webhooks channel column + engagement accurate totals + brand/account filter ────────
  it("/inbox/:id renders the FULL page on a direct navigation, the bare thread for htmx", async () => {
    if (!TEST_DB) return;
    // Direct navigation (e.g. the deep-link from a webhook event) → full inbox page with chrome.
    const full = await (await app.request(`/inbox/${CONV}`, { headers: { cookie } })).text();
    expect(full).toContain('id="conv-panel"'); // full inbox layout present (not just the fragment)
    expect(full).toContain("Type a reply"); // the thread is rendered inside it

    // htmx swap → just the thread fragment, no page chrome.
    const partial = await (await app.request(`/inbox/${CONV}`, { headers: { cookie, "hx-request": "true" } })).text();
    expect(partial).not.toContain('id="conv-panel"');
    expect(partial).toContain("Type a reply");
  });

  it("/webhooks/subscriptions renders the per-account subscription panel", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ display_name: "Acme Page" }).where(eq(s.channels.id, CH));
    const res = await app.request("/webhooks/subscriptions", { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Acme Page"); // the FB channel appears in the panel
    expect(body).toContain("Missing"); // header / status column present
    // The seeded channel's token can't be decrypted (token_encrypted='x') → graceful error row, no Graph call.
  });

  it("the webhook log shows which connected account each event belongs to", async () => {
    if (!TEST_DB) return;
    await db.update(s.channels).set({ display_name: "Acme Page" }).where(eq(s.channels.id, CH));
    await db.insert(s.webhookEvents).values({
      event_key: `wh-${Date.now()}`,
      channel_id: CH,
      platform: "facebook",
      event_type: "post_reaction",
      field: "feed",
      handling_status: "recorded",
      raw: {},
    });
    const body = await (await app.request("/activity?source=webhooks", { headers: { cookie } })).text();
    expect(body).toContain(">Channel</th>");
    expect(body).toContain("Acme Page");
  });

  it("/engagement totals reflect EVERY reaction, not a capped sample (the >1000 undercount bug)", async () => {
    if (!TEST_DB) return;
    const N = 1200;
    await db.insert(s.postReactions).values(
      Array.from({ length: N }, (_, i) => ({
        workspace_id: WS,
        channel_id: CH,
        post_id: "PG-D_bigpost",
        reactor_id: `r${i}`,
        reactor_name: `User ${i}`,
        reaction_type: "like",
      })),
    );
    const body = await (await app.request("/engagement", { headers: { cookie } })).text();
    // Old code fetched only the latest 1000 raw rows before grouping → total would cap at 1000.
    expect(body).toContain("1,200");
  });

  it("/engagement filters post reactions by account and by brand", async () => {
    if (!TEST_DB) return;
    const CH2 = "dddddddd-0000-0000-0000-0000000000b9";
    await db.insert(s.brands).values([
      { workspace_id: WS, key: "acme", name: "Acme" },
      { workspace_id: WS, key: "globex", name: "Globex" },
    ]);
    await db.update(s.channels).set({ brand_key: "acme" }).where(eq(s.channels.id, CH));
    await db.insert(s.channels).values({ id: CH2, workspace_id: WS, platform: "facebook", platform_id: "PG-E", display_name: "Globex Page", brand_key: "globex", token_encrypted: "x", webhook_secret: "s2", status: "active" });
    await db.insert(s.postReactions).values([
      { workspace_id: WS, channel_id: CH, post_id: "PG-D_acmepost", reactor_id: "a1", reaction_type: "like" },
      { workspace_id: WS, channel_id: CH2, post_id: "PG-E_globexpost", reactor_id: "g1", reaction_type: "love" },
    ]);

    const all = await (await app.request("/engagement", { headers: { cookie } })).text();
    expect(all).toContain("PG-D_acmepost");
    expect(all).toContain("PG-E_globexpost");

    const byAccount = await (await app.request(`/engagement?channel=${CH2}`, { headers: { cookie } })).text();
    expect(byAccount).toContain("PG-E_globexpost");
    expect(byAccount).not.toContain("PG-D_acmepost");

    const byBrand = await (await app.request("/engagement?brand=acme", { headers: { cookie } })).text();
    expect(byBrand).toContain("PG-D_acmepost");
    expect(byBrand).not.toContain("PG-E_globexpost");
  });
});


describe("dashboard contact filters and conversation status", () => {
  it("restores search and filter selections on full Contacts navigation", async () => {
    await db.insert(s.brands).values({ workspace_id: WS, key: "filtered", name: "Filtered" });
    await db.update(s.channels).set({ brand_key: "filtered" }).where(eq(s.channels.id, CH));
    await db.insert(s.channels).values({ workspace_id: WS, platform: "instagram", platform_id: "contacts-other", token_encrypted: "x", webhook_secret: "s" });
    await db.update(s.contacts).set({ display_name: "Needle%" }).where(eq(s.contacts.id, CONTACT));
    await db.insert(s.contacts).values({ workspace_id: WS, display_name: "Unrelated person" });
    const query = `q=Needle%25&brand=filtered&channel=${CH}&platform=facebook`;
    const res = await app.request(`/contacts?${query}`, { headers: { cookie } });
    const body = await res.text();
    expect(body).toContain('value="Needle%"');
    expect(body).toContain(`value="${CH}" selected`);
    expect(body).toContain('value="filtered" selected');
    expect(body).toContain('value="facebook" selected');
    expect(body).not.toContain("Unrelated person");
  });

  it("keeps an applied filter selectable when only one channel and platform are available", async () => {
    const res = await app.request(`/contacts?channel=${CH}&platform=facebook`, { headers: { cookie } });
    const body = await res.text();
    expect(body).toContain(`value="${CH}" selected`);
    expect(body).toContain('value="facebook" selected');
  });

  it("refreshes the current Inbox filter and counts after Done and Reopen", async () => {
    const page = await app.request("/inbox", { headers: { cookie } });
    expect(await page.text()).toContain("conversation-updated from:body");
    for (const status of ["closed", "open"]) {
      const res = await app.request(`/inbox/${CONV}/conversation`, {
        method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ status }),
      });
      expect(res.headers.get("HX-Trigger-After-Swap")).toBe("conversation-updated");
      const open = await app.request("/inbox/list?filter=open", { headers: { cookie } });
      const done = await app.request("/inbox/list?filter=done", { headers: { cookie } });
      expect((await open.text()).includes(`hx-get="/inbox/${CONV}"`)).toBe(status === "open");
      const doneBody = await done.text();
      expect(doneBody.includes(`hx-get="/inbox/${CONV}"`)).toBe(status === "closed");
      expect(doneBody.includes("Done (1)")).toBe(status === "closed");
    }
  });

  it("does not signal a list refresh when the status change fails", async () => {
    const res = await app.request(`/inbox/${CONV}/conversation`, {
      method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ status: "invalid" }),
    });
    expect(res.headers.get("HX-Trigger-After-Swap")).toBeNull();
    expect(await res.text()).toContain("notice-err");
  });
});

describe("dashboard inbox thread (MQA13 B02/B04/B07)", () => {
  const thread = async () => (await app.request(`/inbox/${CONV}`, { headers: { cookie, "hx-request": "true" } })).text();

  // B02: the thread opens on the newest message, and a poll swap keeps a manual scroll.
  it("B02: #thread-msgs scrolls to the newest message on open and sticks only while at the bottom", async () => {
    if (!TEST_DB) return;
    const body = await thread();
    const tag = body.match(/<div id="thread-msgs"[\s\S]*?hx-get/)?.[0] ?? "";
    expect(tag).toContain("scrollHeight"); // scrolls to the end on init
    expect(tag).toContain("htmx:after-swap"); // re-pins after a poll swap …
    expect(tag).toContain("stick"); // … only when the reader was at the bottom
  });

  // B04: a refused human reply shows as a failed bubble with a reason.
  it("B04: a failed outbound message renders as Not delivered with a reason", async () => {
    if (!TEST_DB) return;
    await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "late hello", status: "failed" });
    const body = await thread();
    expect(body).toContain("late hello");
    expect(body).toContain("Not delivered");
    expect(body).toContain("messaging window");
  });

  it("shows a reply that waited too long for a reconnected channel as not delivered", async () => {
    if (!TEST_DB) return;
    await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "expired hello", status: "expired" });
    const row = (await thread()).split("expired hello")[1].split("</span></span>")[0];
    expect(row).toContain("Not delivered — the channel was reconnected too late to send it");
    expect(row).not.toContain(" Sent");
  });

  it("shows only the readable message of a provider error response", async () => {
    if (!TEST_DB) return;
    const provider = JSON.stringify({ error: { message: "Object with ID '1_2' does not exist. See https://example.com/docs", type: "GraphMethodException", code: 100 } }).replaceAll("/", "\\/");
    await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "provider hello", status: "failed", failure_reason: `Facebook send comment failed: ${provider}` });
    const body = await thread();
    expect(body).toContain("Not delivered — Facebook send comment failed: Object with ID &#39;1_2&#39; does not exist. See https://example.com/docs</span>");
    expect(body).not.toContain("GraphMethodException");
  });

  it("shows the stored failure_reason (escaped) instead of the generic text", async () => {
    if (!TEST_DB) return;
    await db.insert(s.messages).values({ conversation_id: CONV, direction: "outbound", text: "reason hello", status: "failed", failure_reason: "(#100) bad <b>recipient</b>" });
    const body = await thread();
    expect(body).toContain("Not delivered — (#100) bad &lt;b&gt;recipient&lt;/b&gt;");
    expect(body).not.toContain("<b>recipient</b>");
  });

  // B07: % and _ are literal in the Inbox search, like the new lists.
  it("B07: search treats % and _ literally", async () => {
    if (!TEST_DB) return;
    await db.update(s.contacts).set({ display_name: "Plain Name" }).where(eq(s.contacts.id, CONTACT));
    const list = async (q: string) => (await app.request(`/inbox/list?search=${encodeURIComponent(q)}`, { headers: { cookie, "hx-request": "true" } })).text();
    expect(await list("Plain")).toContain(CONV);
    expect(await list("%")).not.toContain(CONV);
    expect(await list("_")).not.toContain(CONV);
  });
});

it.each([
  ["GET", "/rules/garbage/edit"], ["GET", "/rules/garbage/duplicate"],
  ["POST", "/rules/garbage"], ["POST", "/rules/garbage/toggle"], ["DELETE", "/rules/garbage"],
  ["POST", "/approvals/garbage/approve"], ["POST", "/approvals/garbage/reject"],
  ["POST", "/approvals/garbage/edit"], ["DELETE", "/approvals/garbage"],
  ["POST", "/inbox/approval/garbage/approve"], ["POST", "/inbox/approval/garbage/reject"],
  ["POST", "/inbox/approval/garbage/edit"], ["DELETE", "/inbox/approval/garbage"],
])("%s %s returns a dashboard 404", async (method, path) => {
  const res = await app.request(path, { method, headers: { cookie, "hx-request": "true" } });
  expect(res.status).toBe(404);
});

it.each(["/inbox", "/inbox/list", "/inbox/older"])("keeps Inbox usable with an invalid search on %s", async (path) => {
  const res = await app.request(`${path}?filter=dm&search=%00x`, { headers: { cookie, "hx-request": "true" } });
  expect(res.status).toBe(200);
  if (path !== "/inbox/older") expect(await res.text()).toContain('name="search"');
  expect(res.headers.get("HX-Push-Url") ?? "").not.toContain("%00");
});

it.each(["unknown", "foreign"])("resolves an %s Inbox deep link without loading a thread", async (kind) => {
  const id = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  if (kind === "foreign") {
    await db.insert(s.workspaces).values({ id: workspaceId, name: "Other", slug: workspaceId });
    const [channel] = await db.insert(s.channels).values({
      workspace_id: workspaceId, platform: "facebook", platform_id: id, token_encrypted: "x", webhook_secret: "s",
    }).returning();
    const [contact] = await db.insert(s.contacts).values({ workspace_id: workspaceId }).returning();
    await db.insert(s.conversations).values({
      id, workspace_id: workspaceId, channel_id: channel.id, contact_id: contact.id, platform: "facebook", unread_count: 1,
    });
  }
  try {
    const res = await app.request(`/inbox?open=${id}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain("Conversation not found");
    expect(page).not.toContain(`hx-get="/inbox/${id}"`);
  } finally {
    if (kind === "foreign") await db.delete(s.workspaces).where(eq(s.workspaces.id, workspaceId));
  }
});

it("creates and edits a public-comment rule with only public reply text", async () => {
  const form = {
    name: "Public reply rule", trigger_type: "comment_keyword", keywords: "hello",
    response_mode: "text", reply_mode: "comment", text: "", comment_reply_text: "Hello there",
  };
  const submit = (path: string, values: typeof form) => app.request(path, {
    method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(values),
  });
  expect((await submit("/rules", form)).status).toBe(200);
  const [rule] = await db.select().from(s.autoReplyRules).where(eq(s.autoReplyRules.workspace_id, WS));
  expect(rule.response_config).toEqual({ reply_mode: "comment", comment_reply_text: "Hello there" });
  expect((await submit(`/rules/${rule.id}`, { ...form, comment_reply_text: "Updated public reply" })).status).toBe(200);
  const [updated] = await db.select().from(s.autoReplyRules).where(eq(s.autoReplyRules.id, rule.id));
  expect(updated.response_config).toEqual({ reply_mode: "comment", comment_reply_text: "Updated public reply" });
  expect((await submit("/rules", { ...form, reply_mode: "both" })).status).toBe(422);
});

describe("rule form submitted twice", () => {
  it("creates one rule when the same form is sent twice, and a new rule after the form is reused", async () => {
    const form = await (await app.request("/rules", { headers: { cookie } })).text();
    const submission = form.match(/name="submission_id"[^>]*value="([0-9a-f-]{36})"/)?.[1];
    expect(submission).toBeTruthy();
    expect(form).toMatch(/<form hx-post="\/rules"[^>]*hx-disabled-elt="find button\[type=submit\]"/);
    const send = (id: string) => app.request("/rules", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Twice", trigger_type: "keyword", keywords: "twice", response_mode: "text", text: "Once only", submission_id: id }),
    });
    const [first, second] = await Promise.all([send(submission!), send(submission!)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    const rows = () => db.query.autoReplyRules.findMany({ where: eq(s.autoReplyRules.workspace_id, WS) });
    expect((await rows()).filter((r) => r.name === "Twice")).toHaveLength(1);
    const next = (await first.text()).match(/name="submission_id"[^>]*value="([0-9a-f-]{36})"/)?.[1];
    expect(next).toBeTruthy();
    expect(next).not.toBe(submission);
    expect((await send(next!)).status).toBe(200);
    expect((await rows()).filter((r) => r.name === "Twice")).toHaveLength(2);
  });
});


describe("Overview Failed and Held tiles", () => {
  async function seed(posts: ("failed" | "held" | "unknown")[], replies: ("failed" | "held")[]) {
    const at = new Date();
    if (posts.length) await db.insert(s.deliveries).values(posts.map((status) => ({ workspace_id: WS, channel_id: CH, format: "text", status, payload: {}, scheduled_at: at, run_at: at })));
    if (replies.length) await db.insert(s.outboundDeliveries).values(replies.map((status, i) => ({ delivery_key: `tile-${status}-${i}`, workspace_id: WS, channel_id: CH, task_name: "outgoing-message", status, payload: {} })));
    return (await app.request("/overview", { headers: { cookie } })).text();
  }

  it("uses the singular for one post and one reply", async () => {
    if (!TEST_DB) return;
    const body = await seed(["failed", "held", "unknown"], ["failed", "held"]);
    expect(body).toContain(">1 post · 1 reply<");
    expect(body).toContain(">1 post · 1 reply · 1 post unknown<");
  });

  it("uses the plural for zero and for several", async () => {
    if (!TEST_DB) return;
    const body = await seed(["failed", "failed", "held", "held", "unknown", "unknown"], []);
    expect(body).toContain(">2 posts · 0 replies<");
    expect(body).toContain(">2 posts · 0 replies · 2 posts unknown<");
  });
});

describe("Needs reply follows the open conversation", () => {
  const slot = (kind: "badge" | "flag") => `hx-swap-oob="innerHTML:[data-reply-${kind}='${CONV}']"`;
  const text = async (path: string) => (await app.request(path, { headers: { cookie } })).text();

  it("the thread refresh carries the current state of the header badge and the list flag", async () => {
    if (!TEST_DB) return;
    for (const needs of [true, false]) {
      await db.update(s.conversations).set({ needs_manual_reply: needs }).where(eq(s.conversations.id, CONV));
      const poll = await text(`/inbox/${CONV}/messages`);
      expect(poll).toContain(slot("badge"));
      expect(poll).toContain(slot("flag"));
      expect(poll.match(/Needs reply/g)?.length ?? 0).toBe(needs ? 2 : 0);
    }
  });

  it("the thread and the list row render the places it swaps into", async () => {
    if (!TEST_DB) return;
    const thread = await (await app.request(`/inbox/${CONV}`, { headers: { cookie, "hx-request": "true" } })).text();
    expect(thread).toContain(`data-reply-badge="${CONV}"`);
    expect(thread).toContain(`data-reply-flag="${CONV}"`);
    expect(await text("/inbox/list")).toContain(`data-reply-flag="${CONV}"`);
  });
});
