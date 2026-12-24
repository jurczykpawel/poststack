import { describeIdempotencyKeyReuse } from "@/lib/api/__fixtures__/idempotency-key-cases";
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHash } from "crypto";
import { eq } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
const KEY = "sk_live_rules_validation_key_abcdef01";

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let rules: typeof import("./route");
let rule: typeof import("./[ruleId]/route");
let app: import("hono").Hono;

const WS = "bbbbbbbb-0000-4000-8000-0000000000d1";
const OTHER_WS = "bbbbbbbb-0000-4000-8000-0000000000d2";
const OTHER_KEY = "sk_live_rules_validation_other_abcdef2";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  rules = await import("./route");
  rule = await import("./[ruleId]/route");
  app = (await import("@/server/app")).buildApp();
  await licenseInstance(); // PRO features under test (follow-gate, interactive buttons)
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "R", slug: `r-${WS}` });
  await db.delete(s.workspaces).where(eq(s.workspaces.id, OTHER_WS));
  await db.insert(s.workspaces).values({ id: OTHER_WS, name: "O", slug: `r-${OTHER_WS}` });
  const hash = (k: string) => createHash("sha256").update(k).digest("hex");
  await db.insert(s.apiKeys).values([
    { workspace_id: WS, name: "k", key_hash: hash(KEY), key_prefix: "sk_live_ru" },
    { workspace_id: OTHER_WS, name: "o", key_hash: hash(OTHER_KEY), key_prefix: "sk_live_ro" },
  ]);
});

afterAll(async () => {
  if (!TEST_DB) return;
  for (const ws of [WS, OTHER_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, ws));
});

const post = (body: unknown) =>
  rules.POST(new Request("http://x/api/v1/rules", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) }));

const followGate = (over: Record<string, unknown>) => ({
  name: "Gate",
  response_type: "follow_gate",
  response_config: {
    followed: { text: "Here is your guide" },
    not_followed: { text: "Follow us first", buttons: [{ title: "Claim", payload: "CLAIM_LM" }] },
  },
  ...over,
});

describe("rules validation — follow_gate loop", () => {
  it("rejects a follow_gate rule on a non-postback trigger (loop can't close)", async () => {
    if (!TEST_DB) return;
    const res = await post(followGate({ trigger_type: "keyword", trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] } }));
    expect(res.status).toBe(422);
  });

  it("rejects a follow_gate whose re-prompt button payload doesn't match the trigger payload", async () => {
    if (!TEST_DB) return;
    const res = await post(followGate({
      trigger_type: "postback", trigger_config: { payload: "CLAIM_LM" },
      response_config: { followed: { text: "ok" }, not_followed: { text: "follow", buttons: [{ title: "Claim", payload: "DIFFERENT" }] } },
    }));
    expect(res.status).toBe(422);
  });

  it("accepts a follow_gate on a postback trigger whose re-prompt button re-runs the gate", async () => {
    if (!TEST_DB) return;
    const res = await post(followGate({ trigger_type: "postback", trigger_config: { payload: "CLAIM_LM" } }));
    expect(res.status).toBe(201);
  });
});

describe("rules validation — button URL scheme", () => {
  const withButton = (url: string) => ({
    name: "B", trigger_type: "keyword", trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
    response_type: "text", response_config: { text: "hi", buttons: [{ title: "Open", url }] },
  });

  it("rejects a non-https button URL (javascript:)", async () => {
    if (!TEST_DB) return;
    expect((await post(withButton("javascript:alert(1)"))).status).toBe(422);
  });

  it("rejects a plain http button URL", async () => {
    if (!TEST_DB) return;
    expect((await post(withButton("http://example.com"))).status).toBe(422);
  });

  it("accepts an https button URL", async () => {
    if (!TEST_DB) return;
    expect((await post(withButton("https://example.com/claim"))).status).toBe(201);
  });
});

describe("rules PATCH — grandfathering + case", () => {
  const patch = (id: string, body: unknown) =>
    rule.PATCH(
      new Request("http://x", { method: "PATCH", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ ruleId: id }) },
    );

  it("lets a grandfathered rule (legacy http:// button) be toggled despite the stricter https refine", async () => {
    if (!TEST_DB) return;
    // Seed a rule with an http:// button DIRECTLY (bypassing the create validation), as if it was
    // created before the https-only refine landed.
    const [r] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "Legacy", trigger_type: "keyword", is_active: true, cooldown_seconds: 0,
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi", buttons: [{ title: "Open", url: "http://legacy.example.com" }] },
    }).returning({ id: s.autoReplyRules.id });

    // A patch that does NOT touch the offending button config must still go through.
    const res = await patch(r.id, { is_active: false });
    expect(res.status).toBe(200);

    // But genuinely setting a NEW invalid value is still rejected.
    const bad = await patch(r.id, { response_config: { text: "hi", buttons: [{ title: "X", url: "http://still-bad.example.com" }] } });
    expect(bad.status).toBe(422);
  });

  it("lets an untouched legacy button round-trip when editing only the text inside response_config", async () => {
    if (!TEST_DB) return;
    const [r] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "Legacy2", trigger_type: "keyword", is_active: true, cooldown_seconds: 0,
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text", response_config: { text: "old", buttons: [{ title: "Open", url: "http://legacy.example.com" }] },
    }).returning({ id: s.autoReplyRules.id });

    // response_config is replaced wholesale, so changing only the text means resending the WHOLE
    // object including the unchanged legacy button. That untouched button must not re-trip the refine.
    const ok = await patch(r.id, { response_config: { text: "new copy", buttons: [{ title: "Open", url: "http://legacy.example.com" }] } });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { data: { response_config: { text: string } } };
    expect(body.data.response_config.text).toBe("new copy");

    // Changing the button itself to a new http:// value is still rejected.
    const bad = await patch(r.id, { response_config: { text: "new copy", buttons: [{ title: "Open", url: "http://changed.example.com" }] } });
    expect(bad.status).toBe(422);
  });

  it("round-trips an unchanged OBJECT-valued legacy violation when editing a sibling", async () => {
    if (!TEST_DB) return;
    // Button with BOTH url and payload → a pre-existing "exactly one of" violation whose Zod issue
    // path is the whole button OBJECT (a valid https url, so only that refine trips). jsonb stores
    // the button's keys canonically (url, title, payload); the client body uses its own order — the
    // grandfather compare must be key-order-insensitive or it falsely re-rejects.
    const [r] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "ObjLegacy", trigger_type: "keyword", is_active: true, cooldown_seconds: 0,
      trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
      response_type: "text", response_config: { text: "old", buttons: [{ title: "Open", url: "https://x.example.com", payload: "claim" }] },
    }).returning({ id: s.autoReplyRules.id });

    // Edit only the text; resend the SAME button with keys in a different order than jsonb stores them.
    const ok = await patch(r.id, { response_config: { text: "new", buttons: [{ payload: "claim", title: "Open", url: "https://x.example.com" }] } });
    expect(ok.status).toBe(200);

    // Actually changing the button (still both url+payload, new url) is still rejected.
    const bad = await patch(r.id, { response_config: { text: "new", buttons: [{ title: "Open", url: "https://y.example.com", payload: "claim" }] } });
    expect(bad.status).toBe(422);
  });

  it("accepts a follow_gate whose button payload differs only in case from the trigger payload", async () => {
    if (!TEST_DB) return;
    const res = await post({
      name: "GateCase", trigger_type: "postback", trigger_config: { payload: "CLAIM_LM" },
      response_type: "follow_gate",
      response_config: { followed: { text: "ok" }, not_followed: { text: "follow", buttons: [{ title: "Claim", payload: "claim_lm" }] } },
    });
    expect(res.status).toBe(201);
  });
});

const keywordRule = (value: string) => ({
  name: "K", trigger_type: "keyword",
  trigger_config: { keywords: [{ value, match_type: "contains" }] },
  response_type: "text", response_config: { text: "hi" },
});

describe("rules validation — cooldown bound", () => {
  it("rejects an over-max cooldown_seconds (would push the cooldown timestamp out of range)", async () => {
    if (!TEST_DB) return;
    expect((await post({ ...keywordRule("hi"), cooldown_seconds: 9_000_000_000_000_000 })).status).toBe(422);
  });
  it("accepts a cooldown within the 1-year bound", async () => {
    if (!TEST_DB) return;
    expect((await post({ ...keywordRule("yo"), cooldown_seconds: 3600 })).status).toBe(201);
  });
});

describe("rules validation — keyword whitespace", () => {
  it("rejects a whitespace-only keyword (would collapse to a catch-all)", async () => {
    if (!TEST_DB) return;
    expect((await post(keywordRule(" "))).status).toBe(422);
    expect((await post(keywordRule("\t\n"))).status).toBe(422);
  });

  it("trims surrounding whitespace and stores the trimmed value", async () => {
    if (!TEST_DB) return;
    const res = await post(keywordRule("hi "));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { trigger_config: { keywords: { value: string }[] } } };
    expect(body.data.trigger_config.keywords[0].value).toBe("hi");
  });
});

describe("rules active-rule cap", () => {
  it("rejects creating a rule once the workspace is at the active-rule cap", async () => {
    if (!TEST_DB) return;
    const { MAX_ACTIVE_RULES } = await import("@/lib/rules/executor");
    await db.insert(s.autoReplyRules).values(
      Array.from({ length: MAX_ACTIVE_RULES }, (_, i) => ({
        workspace_id: WS, name: `bulk-${i}`, trigger_type: "keyword" as const,
        trigger_config: { keywords: [{ value: "x", match_type: "contains" }] },
        response_type: "text" as const, response_config: { text: "hi" },
      })),
    );
    const res = await post(keywordRule("one-too-many"));
    expect(res.status).toBe(422);
  });

  // the cap is also enforced on a PATCH is_active false→true, so it can't be toggle-bypassed.
  it("rejects re-activating a rule via PATCH once the workspace is at the active-rule cap", async () => {
    if (!TEST_DB) return;
    const { MAX_ACTIVE_RULES } = await import("@/lib/rules/executor");
    await db.insert(s.autoReplyRules).values(
      Array.from({ length: MAX_ACTIVE_RULES }, (_, i) => ({
        workspace_id: WS, name: `cap-${i}`, trigger_type: "keyword" as const,
        trigger_config: { keywords: [{ value: "x", match_type: "contains" }] },
        response_type: "text" as const, response_config: { text: "hi" },
      })),
    );
    const [inactive] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "inactive", trigger_type: "keyword", is_active: false,
      trigger_config: { keywords: [{ value: "x", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi" },
    }).returning({ id: s.autoReplyRules.id });

    const res = await rule.PATCH(
      new Request("http://x", { method: "PATCH", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ is_active: true }) }),
      { params: Promise.resolve({ ruleId: inactive.id }) },
    );
    expect(res.status).toBe(422);
  });
});

// SEQTRIGGER1: a rule may enroll the matched contact into a drip sequence.
describe("rules validation — sequence response", () => {
  const patch = (id: string, body: unknown) =>
    rule.PATCH(
      new Request("http://x", { method: "PATCH", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ ruleId: id }) },
    );
  async function seedSequence(status = "active") {
    const [seq] = await db.insert(s.sequences)
      .values({ workspace_id: WS, name: "Drip", status: status as "active" | "draft" | "archived", steps: [{ type: "message", content: "hi" }] })
      .returning({ id: s.sequences.id });
    return seq.id;
  }
  const seqRule = (over: Record<string, unknown>) => ({
    name: "Enroll",
    trigger_type: "keyword",
    trigger_config: { keywords: [{ value: "start", match_type: "contains" }] },
    response_type: "sequence",
    ...over,
  });

  it("creates a sequence rule pointing at an active sequence", async () => {
    if (!TEST_DB) return;
    const seqId = await seedSequence();
    const res = await post(seqRule({ response_config: { sequence_id: seqId } }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.response_type).toBe("sequence");
    expect(body.data.response_config.sequence_id).toBe(seqId);
  });

  it("rejects a sequence rule with no sequence_id (422)", async () => {
    if (!TEST_DB) return;
    const res = await post(seqRule({ response_config: {} }));
    expect(res.status).toBe(422);
  });

  it("rejects a sequence rule pointing at a non-existent sequence (422)", async () => {
    if (!TEST_DB) return;
    const res = await post(seqRule({ response_config: { sequence_id: "ffffffff-0000-4000-8000-000000000999" } }));
    expect(res.status).toBe(422);
  });

  it("rejects a sequence rule pointing at a non-active sequence (422)", async () => {
    if (!TEST_DB) return;
    const seqId = await seedSequence("draft");
    const res = await post(seqRule({ response_config: { sequence_id: seqId } }));
    expect(res.status).toBe(422);
  });

  it("PATCH onto a sequence response also validates the target sequence", async () => {
    if (!TEST_DB) return;
    // A plain text rule we then switch to a sequence response.
    const [r] = await db.insert(s.autoReplyRules).values({
      workspace_id: WS, name: "T", trigger_type: "keyword",
      trigger_config: { keywords: [{ value: "start", match_type: "contains" }] },
      response_type: "text", response_config: { text: "hi" },
    }).returning({ id: s.autoReplyRules.id });
    const seqId = await seedSequence();
    const ok = await patch(r.id, { response_type: "sequence", response_config: { sequence_id: seqId } });
    expect(ok.status).toBe(200);
    const bad = await patch(r.id, { response_type: "sequence", response_config: { sequence_id: "ffffffff-0000-4000-8000-000000000888" } });
    expect(bad.status).toBe(422);
  });
});

describe("rule creation retries", () => {
  const body = { name: "Price", trigger_type: "keyword", trigger_config: { keywords: [{ value: "price", match_type: "contains" }] }, response_type: "text", response_config: { text: "See the price list" } };
  const postWithKey = (key: string) =>
    rules.POST(new Request("http://x/api/v1/rules", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(body) }));

  it("creates one rule for concurrent requests with the same Idempotency-Key", async () => {
    if (!TEST_DB) return;
    const responses = await Promise.all([postWithKey("form-1"), postWithKey("form-1"), postWithKey("form-1")]);
    const datas = await Promise.all(responses.map(async (r) => { expect(r.status).toBeLessThan(300); return (await r.json()).data; }));
    expect(new Set(datas.map((d) => d.id)).size).toBe(1);
    for (const data of datas) expect(data).not.toHaveProperty("idempotency_key");
    const replayed = await (await postWithKey("form-1")).json();
    expect(replayed.data.id).toBe(datas[0].id);
    expect(replayed.data).not.toHaveProperty("idempotency_key");
    expect(await db.query.autoReplyRules.findMany({ where: eq(s.autoReplyRules.workspace_id, WS) })).toHaveLength(1);
  });

  it("creates separate rules for different keys and for requests without a key", async () => {
    if (!TEST_DB) return;
    await postWithKey("form-a");
    await postWithKey("form-b");
    await post(body);
    expect(await db.query.autoReplyRules.findMany({ where: eq(s.autoReplyRules.workspace_id, WS) })).toHaveLength(3);
  });
});

const namedRule = (name: string) => ({
  name,
  trigger_type: "keyword",
  trigger_config: { keywords: [{ value: "hi", match_type: "contains" }, { value: "yo", match_type: "exact" }] },
  response_type: "text",
  response_config: { text: "hello" },
});

describeIdempotencyKeyReuse(() => ({
  path: "/rules",
  table: "auto_reply_rules",
  workspaces: [WS, OTHER_WS],
  keys: [KEY, OTHER_KEY],
  repeatStatus: 200,
  body: namedRule("first"),
  other: namedRule("second"),
  patch: { name: "edited" },
  field: "name",
  insertWithoutHash: (workspace_id, idempotency_key) => db.insert(s.autoReplyRules).values({ workspace_id, idempotency_key, name: "old", trigger_type: "keyword" }),
  request: (method, path, body, apiKey, headers) => app.request(`/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }),
}));

it.skipIf(!TEST_DB)("refuses a used key with invalid content as reused", async () => {
  const send = (body: unknown) => app.request("/api/v1/rules", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, "idempotency-key": "used" },
    body: JSON.stringify(body),
  });
  expect((await send(namedRule("first"))).status).toBe(201);
  const res = await send({ name: "" });
  expect([res.status, (await res.json()).error.code]).toEqual([422, "idempotency_key_reused"]);
});
