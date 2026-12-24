import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHash } from "crypto";
import { eq, sql } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
const KEY = "sk_live_rules_seq_key_abcdef0123456789";

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let rules: typeof import("./rules/route");
let rule: typeof import("./rules/[ruleId]/route");
let seqs: typeof import("./sequences/route");
let seq: typeof import("./sequences/[sequenceId]/route");
let enroll: typeof import("./sequences/[sequenceId]/enroll/route");
let closeQueue: typeof import("@/lib/queue/client").closeQueue;

const WS = "eeeeeeee-0000-4000-8000-0000000000c8";
const CH = "eeeeeeee-0000-4000-8000-0000000000c9";
const CONTACT = "eeeeeeee-0000-4000-8000-0000000000ca";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  rules = await import("./rules/route");
  rule = await import("./rules/[ruleId]/route");
  seqs = await import("./sequences/route");
  seq = await import("./sequences/[sequenceId]/route");
  enroll = await import("./sequences/[sequenceId]/enroll/route");
  ({ closeQueue } = await import("@/lib/queue/client"));
  await licenseInstance(); // unlock PRO features (AI rephrase, interactive, follow-gate, sequences)
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.delete(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.channel_id, CH));
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "RS", slug: `rs-${WS}` });
  await db.insert(s.channels).values({ id: CH, workspace_id: WS, platform: "facebook", platform_id: "PG-RS", token_encrypted: "x", webhook_secret: "s" });
  await db.insert(s.contacts).values({ id: CONTACT, workspace_id: WS });
  await db.insert(s.contactChannels).values({ contact_id: CONTACT, channel_id: CH, platform_sender_id: "PSID-RS" });
  await db.insert(s.apiKeys).values({ workspace_id: WS, name: "k", key_hash: createHash("sha256").update(KEY).digest("hex"), key_prefix: "sk_live_rs" });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.delete(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.channel_id, CH));
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  if (closeQueue) await closeQueue();
});

const post = (body: unknown) => new Request("http://x", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const get = () => new Request("http://x", { headers: { authorization: `Bearer ${KEY}` } });

describe("rules CRUD (real Postgres)", () => {
  it("creates, lists, gets, patches and deletes a rule", async () => {
    if (!TEST_DB) return;
    const createRes = await rules.POST(post({ name: "R", trigger_type: "keyword", trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] }, response_type: "text", response_config: { text: "yo" } }));
    expect(createRes.status).toBe(201);
    const id = (await createRes.json()).data.id;

    const listed = (await (await rules.GET(get())).json()).data;
    expect(listed.map((r: { id: string }) => r.id)).toContain(id);

    const ctx = { params: Promise.resolve({ ruleId: id }) };
    const patched = await rule.PATCH(post({ is_active: false }), ctx);
    expect((await patched.json()).data.is_active).toBe(false);

    const del = await rule.DELETE(get() as never, ctx);
    expect(del.status).toBe(204);
    const gone = await rule.GET(get(), ctx);
    expect(gone.status).toBe(404);
  });

  // `sequence` has no implemented effect; the write API must reject it (not silently
  // create a no-op rule that consumes limits).
  it("rejects response_type=sequence on create (422)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({ name: "Seq", trigger_type: "keyword", trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] }, response_type: "sequence", response_config: {} }));
    expect(res.status).toBe(422);
  });

  // max_sends_per_contact round-trips through create + patch (incl. clear) and
  // rejects non-positive values, instead of being silently stripped by Zod.
  it("round-trips and validates max_sends_per_contact in create and patch", async () => {
    if (!TEST_DB) return;
    const base = { name: "Cap", trigger_type: "keyword", trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] }, response_type: "text", response_config: { text: "yo" } };
    const createRes = await rules.POST(post({ ...base, max_sends_per_contact: 3 }));
    expect(createRes.status).toBe(201);
    const id = (await createRes.json()).data.id;
    expect((await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.id, id) }))?.max_sends_per_contact).toBe(3);

    const ctx = { params: Promise.resolve({ ruleId: id }) };
    await rule.PATCH(post({ max_sends_per_contact: 7 }), ctx);
    expect((await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.id, id) }))?.max_sends_per_contact).toBe(7);
    await rule.PATCH(post({ max_sends_per_contact: null }), ctx); // clear the cap
    expect((await db.query.autoReplyRules.findFirst({ where: eq(s.autoReplyRules.id, id) }))?.max_sends_per_contact).toBeNull();

    for (const bad of [0, -1, 1.5]) {
      const res = await rules.POST(post({ ...base, name: `Bad${bad}`, max_sends_per_contact: bad }));
      expect(res.status).toBe(422);
    }
  });

  // input bounds: oversized fields are rejected (422), not persisted as unbounded
  // JSONB / heavy ilike patterns.
  it("rejects out-of-bounds rule + sequence inputs (422)", async () => {
    if (!TEST_DB) return;
    // keyword value over 500 chars
    const longKw = await rules.POST(post({
      name: "LongKw", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "x".repeat(501), match_type: "contains" }] },
      response_type: "text", response_config: { text: "yo" },
    }));
    expect(longKw.status).toBe(422);

    // reaction filter array over 20 items
    const manyReactions = await rules.POST(post({
      name: "ManyRx", trigger_type: "reaction",
      trigger_config: { reactions: Array.from({ length: 21 }, (_, i) => `r${i}`) },
      response_type: "text", response_config: { text: "yo" },
    }));
    expect(manyReactions.status).toBe(422);

    // sequence delay over the 2-week cap
    const longDelay = await seqs.POST(post({ name: "S", steps: [{ type: "delay", delay_minutes: 999999 }, { type: "message", content: "hi" }] }));
    expect(longDelay.status).toBe(422);

    // sequence with too many steps
    const manySteps = await seqs.POST(post({ name: "S2", steps: Array.from({ length: 51 }, () => ({ type: "message", content: "hi" })) }));
    expect(manySteps.status).toBe(422);

    // in-bounds values still succeed
    const ok = await seqs.POST(post({ name: "S3", steps: [{ type: "delay", delay_minutes: 60 }, { type: "message", content: "hi" }] }));
    expect(ok.status).toBe(201);
  });
});

describe("sequence bodies name unknown fields (real Postgres)", () => {
  const hi = { type: "message", content: "hi" };
  const wait = { type: "delay", delay_minutes: 5 };
  const cases: Array<[string, Record<string, unknown>, string, RegExp]> = [
    ["a message step", { steps: [hi, { ...hi, delayMinutes: 5 }] }, "steps.1.delayMinutes", /"delayMinutes".*delay_minutes.*type "delay"/],
    ["a message step using text", { steps: [{ ...hi, text: "yo" }] }, "steps.0.text", /"text".*content/],
    ["a delay step", { steps: [hi, { ...wait, minutes: 5 }] }, "steps.1.minutes", /"minutes"/],
    ["the body", { steps: [hi], trigger: "x" }, "trigger", /"trigger"/],
  ];
  const stored = () => db.query.sequences.findMany({ where: eq(s.sequences.workspace_id, WS) });
  const expectDetail = async (res: Response, path: string, message: RegExp) => {
    expect(res.status).toBe(422);
    expect((await res.json()).error.details).toContainEqual({ path, message: expect.stringMatching(message) });
  };

  it.each(cases)("refuses an unknown field in %s on create and saves nothing", async (_where, extra, path, message) => {
    if (!TEST_DB) return;
    await expectDetail(await seqs.POST(post({ name: "S", ...extra })), path, message);
    expect(await stored()).toHaveLength(0);
  });

  it.each(cases)("refuses an unknown field in %s on update and changes nothing", async (_where, extra, path, message) => {
    if (!TEST_DB) return;
    const id = (await (await seqs.POST(post({ name: "Keep", steps: [hi] }))).json()).data.id;
    const ctx = { params: Promise.resolve({ sequenceId: id }) };
    await expectDetail(await seq.PATCH(post({ name: "New", ...extra }), ctx), path, message);
    expect(await stored()).toMatchObject([{ name: "Keep", steps: [hi] }]);
  });

  it("points at the field for the other step errors, and accepts a valid update", async () => {
    if (!TEST_DB) return;
    for (const [step, path] of [
      [{ type: "message" }, "steps.0.content"],
      [{ type: "delay", delay_minutes: 999999 }, "steps.0.delay_minutes"],
      [{ type: "wait" }, "steps.0.type"],
    ] as const) {
      await expectDetail(await seqs.POST(post({ name: "S", steps: [step] })), path, /./);
    }
    const id = (await (await seqs.POST(post({ name: "S", steps: [hi] }))).json()).data.id;
    const res = await seq.PATCH(post({ steps: [wait, hi] }), { params: Promise.resolve({ sequenceId: id }) });
    expect(res.status).toBe(200);
  });

  it("refuses an unknown field when enrolling and enrolls nobody", async () => {
    if (!TEST_DB) return;
    const id = (await (await seqs.POST(post({ name: "S", steps: [hi] }))).json()).data.id;
    const ctx = { params: Promise.resolve({ sequenceId: id }) };
    await seq.PATCH(post({ status: "active" }), ctx);
    await expectDetail(await enroll.POST(post({ contact_id: CONTACT, channel_id: CH, delay_minutes: 5 }), ctx), "delay_minutes", /"delay_minutes"/);
    expect(await db.query.sequenceEnrollments.findMany({ where: eq(s.sequenceEnrollments.sequence_id, id) })).toHaveLength(0);
  });
});

describe("rule config exposure: post scoping + reply mode + AI prompt (real Postgres)", () => {
  it("round-trips post_id, reply_mode and comment_reply_text on a comment rule", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "Scoped",
      trigger_type: "comment_keyword",
      trigger_config: { keywords: [{ value: "info", match_type: "contains" }], post_id: "POST_123" },
      response_type: "text",
      response_config: { text: "check DM", reply_mode: "both", comment_reply_text: "sent you a DM!" },
    }));
    expect(res.status).toBe(201);
    const id = (await res.json()).data.id;

    const got = await rule.GET(get(), { params: Promise.resolve({ ruleId: id }) });
    const data = (await got.json()).data;
    expect(data.trigger_config.post_id).toBe("POST_123");
    expect(data.response_config.reply_mode).toBe("both");
    expect(data.response_config.comment_reply_text).toBe("sent you a DM!");
  });

  it("round-trips a comment_reply_texts pool, satisfying reply_mode=comment without a DM text", async () => {
    if (!TEST_DB) return;
    const pool = ["Wysyłam DM-em 🙏", "Leci na priv 📩"];
    const res = await rules.POST(post({
      name: "Pool",
      trigger_type: "comment_keyword",
      trigger_config: { keywords: [{ value: "info", match_type: "contains" }] },
      response_type: "text",
      response_config: { reply_mode: "comment", comment_reply_texts: pool },
    }));
    expect(res.status).toBe(201);
    const id = (await res.json()).data.id;

    const got = await rule.GET(get(), { params: Promise.resolve({ ruleId: id }) });
    const data = (await got.json()).data;
    expect(data.response_config.comment_reply_texts).toEqual(pool);
  });

  it("round-trips custom_prompt on an ai_rephrase rule", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "AI",
      trigger_type: "comment_keyword",
      trigger_config: { post_id: "POST_9" },
      response_type: "ai_rephrase",
      response_config: { text: "thanks!", custom_prompt: "Reply warmly, max 1 sentence.", reply_mode: "comment" },
    }));
    expect(res.status).toBe(201);
    const data = (await res.json()).data;
    expect(data.response_config.custom_prompt).toBe("Reply warmly, max 1 sentence.");
  });

  it("accepts a comment rule scoped to a post with no keywords (any comment on that post)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "AnyComment",
      trigger_type: "comment_keyword",
      trigger_config: { post_id: "POST_ONLY" },
      response_type: "text",
      response_config: { text: "hi", reply_mode: "comment" },
    }));
    expect(res.status).toBe(201);
  });

  it("rejects a comment rule with neither keywords nor post_id (422)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "Bad",
      trigger_type: "comment_keyword",
      trigger_config: {},
      response_type: "text",
      response_config: { text: "hi" },
    }));
    expect(res.status).toBe(422);
  });

  it("rejects a text rule with no text (422)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "Empty",
      trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text",
      response_config: {},
    }));
    expect(res.status).toBe(422);
  });

  it("rejects unknown keys in trigger_config (422)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "Junk",
      trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }], bogus: 1 },
      response_type: "text",
      response_config: { text: "hi" },
    }));
    expect(res.status).toBe(422);
  });

  it("round-trips quick replies and buttons on a rule", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "Interactive",
      trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text",
      response_config: {
        text: "Pick:",
        quick_replies: [
          { content_type: "text", title: "Yes", payload: "YES" },
          { content_type: "user_email" },
        ],
        buttons: [
          { title: "Claim", payload: "CLAIM_LM" },
          { title: "Site", url: "https://example.com" },
        ],
      },
    }));
    expect(res.status).toBe(201);
    const data = (await res.json()).data;
    expect(data.response_config.quick_replies).toHaveLength(2);
    expect(data.response_config.buttons[0]).toEqual({ title: "Claim", payload: "CLAIM_LM" });
  });

  it("defaults quick reply content_type to text", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "QRDefault",
      trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text",
      response_config: { text: "Pick:", quick_replies: [{ title: "Yes", payload: "Y" }] },
    }));
    expect(res.status).toBe(201);
    const data = (await res.json()).data;
    expect(data.response_config.quick_replies[0].content_type).toBe("text");
  });

  it("rejects more than 13 quick replies (422)", async () => {
    if (!TEST_DB) return;
    const quick_replies = Array.from({ length: 14 }, (_, i) => ({ content_type: "text", title: `q${i}`, payload: `P${i}` }));
    const res = await rules.POST(post({
      name: "TooMany",
      trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text",
      response_config: { text: "Pick:", quick_replies },
    }));
    expect(res.status).toBe(422);
  });

  it("rejects a text quick reply without a title (422)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "NoTitle",
      trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text",
      response_config: { text: "Pick:", quick_replies: [{ content_type: "text", payload: "P" }] },
    }));
    expect(res.status).toBe(422);
  });

  it("rejects a button with both url and payload (422)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "AmbiguousBtn",
      trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text",
      response_config: { text: "t", buttons: [{ title: "X", url: "https://x", payload: "P" }] },
    }));
    expect(res.status).toBe(422);
  });

  it("rejects a button title longer than 20 chars (422)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "LongBtn",
      trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text",
      response_config: { text: "t", buttons: [{ title: "x".repeat(21), payload: "P" }] },
    }));
    expect(res.status).toBe(422);
  });

  it("rejects more than 3 buttons (422)", async () => {
    if (!TEST_DB) return;
    const buttons = Array.from({ length: 4 }, (_, i) => ({ title: `b${i}`, payload: `P${i}` }));
    const res = await rules.POST(post({
      name: "TooManyBtn",
      trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text",
      response_config: { text: "t", buttons },
    }));
    expect(res.status).toBe(422);
  });

  it("creates a follow_gate postback rule with followed + not_followed branches", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "FollowGate",
      trigger_type: "postback",
      trigger_config: { payload: "CLAIM_LM" },
      response_type: "follow_gate",
      response_config: {
        followed: { text: "Here's your guide: https://x/guide" },
        not_followed: { text: "Please follow first 🙏", buttons: [{ title: "Chcę odebrać", payload: "CLAIM_LM" }] },
      },
    }));
    expect(res.status).toBe(201);
    const data = (await res.json()).data;
    expect(data.response_type).toBe("follow_gate");
    expect(data.response_config.not_followed.buttons[0].payload).toBe("CLAIM_LM");
  });

  it("rejects a follow_gate rule missing the not_followed branch (422)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "GateBad",
      trigger_type: "postback",
      trigger_config: { payload: "CLAIM_LM" },
      response_type: "follow_gate",
      response_config: { followed: { text: "guide" } },
    }));
    expect(res.status).toBe(422);
  });

  it("PATCH cannot move an approval-gated rule to an unsupported response type", async () => {
    if (!TEST_DB) return;
    const created = await rules.POST(post({
      name: "Gated", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi" }, requires_approval: true,
    }));
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id;
    const res = await rule.PATCH(post({ response_type: "follow_gate" }), { params: Promise.resolve({ ruleId: id }) });
    expect(res.status).toBe(422);
  });

  it("PATCH can turn on approval for a non-dm reply mode (comment + DM both parked)", async () => {
    if (!TEST_DB) return;
    const created = await rules.POST(post({
      name: "Cmt", trigger_type: "comment_keyword",
      trigger_config: { keywords: [{ value: "info", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi", reply_mode: "comment", comment_reply_text: "yo" },
    }));
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id;
    const res = await rule.PATCH(post({ requires_approval: true }), { params: Promise.resolve({ ruleId: id }) });
    expect(res.status).toBe(200);
  });

  it("allows requires_approval on a comment trigger (201)", async () => {
    if (!TEST_DB) return;
    const res = await rules.POST(post({
      name: "CmtApproval", trigger_type: "comment_keyword",
      trigger_config: { keywords: [{ value: "info", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi", reply_mode: "dm" }, requires_approval: true,
    }));
    expect(res.status).toBe(201);
  });

  it("PATCH can turn on approval for a comment-trigger rule", async () => {
    if (!TEST_DB) return;
    const created = await rules.POST(post({
      name: "CmtDm", trigger_type: "comment_keyword",
      trigger_config: { keywords: [{ value: "info", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi", reply_mode: "dm" },
    }));
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id;
    const res = await rule.PATCH(post({ requires_approval: true }), { params: Promise.resolve({ ruleId: id }) });
    expect(res.status).toBe(200);
  });

  it("PATCH allows a legitimate change on an approval-gated rule", async () => {
    if (!TEST_DB) return;
    const created = await rules.POST(post({
      name: "Gated2", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi" }, requires_approval: true,
    }));
    const id = (await created.json()).data.id;
    const res = await rule.PATCH(post({ name: "Renamed" }), { params: Promise.resolve({ ruleId: id }) });
    expect(res.status).toBe(200);
    expect((await res.json()).data.name).toBe("Renamed");
  });

  it("PATCH cannot empty the response_config so the rule no longer has a reply", async () => {
    if (!TEST_DB) return;
    const created = await rules.POST(post({
      name: "Gated4", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi" }, requires_approval: true,
    }));
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id;
    // Wiping response_config leaves a text rule with no text — the merged rule is
    // invalid and must be refused, not silently persisted as an empty response.
    const res = await rule.PATCH(post({ response_config: {} }), { params: Promise.resolve({ ruleId: id }) });
    expect(res.status).toBe(422);
  });

  it("PATCH cannot switch trigger_type to one whose required config is missing", async () => {
    if (!TEST_DB) return;
    const created = await rules.POST(post({
      name: "ToPostback", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi" },
    }));
    expect(created.status).toBe(201);
    const id = (await created.json()).data.id;
    // postback triggers require a payload; the existing keyword config has none,
    // so the merged rule is invalid.
    const res = await rule.PATCH(post({ trigger_type: "postback" }), { params: Promise.resolve({ ruleId: id }) });
    expect(res.status).toBe(422);
  });

  it("exposes requires_approval in the rule list", async () => {
    if (!TEST_DB) return;
    await rules.POST(post({
      name: "Gated3", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi" }, requires_approval: true,
    }));
    const listed = (await (await rules.GET(get())).json()).data as Array<{ name: string; requires_approval?: boolean }>;
    expect(listed.find((x) => x.name === "Gated3")?.requires_approval).toBe(true);
  });
});

describe("sequences CRUD + enroll (real Postgres)", () => {
  it("creates, patches (activate), enrolls a contact, and blocks double-enroll", async () => {
    if (!TEST_DB) return;
    const createRes = await seqs.POST(post({ name: "S", steps: [{ type: "message", content: "hi" }] }));
    expect(createRes.status).toBe(201);
    const id = (await createRes.json()).data.id;

    const listed = (await (await seqs.GET(get())).json()).data;
    expect(listed.find((x: { id: string }) => x.id === id)._count.enrollments).toBe(0);

    const ctx = { params: Promise.resolve({ sequenceId: id }) };
    await seq.PATCH(post({ status: "active" }), ctx);

    const e1 = await enroll.POST(post({ contact_id: CONTACT, channel_id: CH }), ctx);
    expect(e1.status).toBe(201);
    const e2 = await enroll.POST(post({ contact_id: CONTACT, channel_id: CH }), ctx);
    expect(e2.status).toBe(409);

    // Deleting a sequence with an active enrollment is now blocked with a 409; the
    // delete-after-cancel 204 path is covered in enroll-atomicity.integration.test.ts.
    const del = await seq.DELETE(get() as never, ctx);
    expect(del.status).toBe(409);
  });

  // the list endpoint's enrollment count is now a single grouped query joined by a Map
  // (not a $count per row). Verify the join maps each count to the RIGHT sequence and isn't
  // cross-contaminated: an enrolled sequence reports 1, a sibling with none reports 0.
  it("reports per-sequence enrollment counts correctly (grouped count, no cross-contamination)", async () => {
    if (!TEST_DB) return;
    const enrolledId = (await (await seqs.POST(post({ name: "Enrolled", steps: [{ type: "message", content: "hi" }] }))).json()).data.id;
    const emptyId = (await (await seqs.POST(post({ name: "Empty", steps: [{ type: "message", content: "hi" }] }))).json()).data.id;
    await seq.PATCH(post({ status: "active" }), { params: Promise.resolve({ sequenceId: enrolledId }) });
    await enroll.POST(post({ contact_id: CONTACT, channel_id: CH }), { params: Promise.resolve({ sequenceId: enrolledId }) });

    const listed = (await (await seqs.GET(get())).json()).data as Array<{ id: string; _count: { enrollments: number } }>;
    expect(listed.find((x) => x.id === enrolledId)!._count.enrollments).toBe(1);
    expect(listed.find((x) => x.id === emptyId)!._count.enrollments).toBe(0);
  });

  // an empty PATCH body must be a clean validation error (422), not a 500 from `.set({})`.
  const emptyPatch = () => new Request("http://x", { method: "PATCH", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: "{}" });
  it("sequence PATCH with an empty body returns a validation error, not 500", async () => {
    if (!TEST_DB) return;
    const id = (await (await seqs.POST(post({ name: "EmptyPatch", steps: [{ type: "message", content: "hi" }] }))).json()).data.id;
    const res = await seq.PATCH(emptyPatch(), { params: Promise.resolve({ sequenceId: id }) });
    expect(res.status).toBe(422);
  });
  it("rule PATCH with an empty body returns a validation error, not 500", async () => {
    if (!TEST_DB) return;
    const id = (await (await rules.POST(post({ name: "EmptyPatchRule", trigger_type: "keyword", trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] }, response_type: "text", response_config: { text: "hi" } }))).json()).data.id;
    const res = await rule.PATCH(emptyPatch(), { params: Promise.resolve({ ruleId: id }) });
    expect(res.status).toBe(422);
  });

  // re-enrolling a contact that already COMPLETED the sequence must return a clean 409,
  // not an unhandled 500 from the unconditional (sequence, contact) unique index.
  it("re-enrolling a completed contact returns 409, never a 500", async () => {
    if (!TEST_DB) return;
    const id = (await (await seqs.POST(post({ name: "S2", steps: [{ type: "message", content: "hi" }] }))).json()).data.id;
    const ctx = { params: Promise.resolve({ sequenceId: id }) };
    await seq.PATCH(post({ status: "active" }), ctx);

    expect((await enroll.POST(post({ contact_id: CONTACT, channel_id: CH }), ctx)).status).toBe(201);
    // The worker would flip the enrollment to completed.
    await db.update(s.sequenceEnrollments).set({ status: "completed" }).where(eq(s.sequenceEnrollments.sequence_id, id));

    const reenroll = await enroll.POST(post({ contact_id: CONTACT, channel_id: CH }), ctx);
    expect(reenroll.status).toBe(409);
  });
});
