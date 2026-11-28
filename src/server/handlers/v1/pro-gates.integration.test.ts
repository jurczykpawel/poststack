import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { createHash } from "crypto";
import { eq } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";
import type { ConnectedAccount } from "@/lib/platforms/base";

const TEST_DB = process.env.TEST_DATABASE_URL;
const KEY = "sk_live_progates_0123456789abcdef0123456789abcdef";
const WS = "9b500000-0000-0000-0000-0000000000b1";

let cookie: string;
const USER = WS.slice(0, -1) + "f";
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let seqs: typeof import("./sequences/route");
let seqItem: typeof import("./sequences/[sequenceId]/route");
let rulesRoute: typeof import("./rules/route");
let contactsList: typeof import("./contacts/route");
let contact: typeof import("./contacts/[contactId]/route");
let conversationsList: typeof import("./conversations/route");
let tagsRoute: typeof import("./tags/route");
let assertChannelsAllowed: typeof import("@/lib/channels/upsert").assertChannelsAllowed;
let ProRequiredError: typeof import("@/lib/license/gate").ProRequiredError;
let gate: typeof import("@/lib/license/gate");

const CONTACT = "9b500000-0000-0000-0000-0000000000c9";
const get = (path = "http://x") => new Request(path, { headers: { cookie } });
const del = () => new Request("http://x", { method: "DELETE", headers: { cookie } });
const params = (contactId: string) => ({ params: Promise.resolve({ contactId }) });

const account = (platformId: string): ConnectedAccount =>
  ({ platformId, displayName: "Acct", tokens: { access_token: "t" } }) as ConnectedAccount;

const seqPost = (body: unknown) =>
  new Request("http://x", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
const aSequence = { name: "Drip", steps: [{ type: "delay", delay_minutes: 60 }, { type: "message", content: "hi" }] };

async function seedChannel(platform: string, platformId: string) {
  await db.insert(s.channels).values({
    workspace_id: WS, platform: platform as "facebook", platform_id: platformId,
    token_encrypted: "x", webhook_secret: "s", status: "active",
  });
}

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  seqs = await import("./sequences/route");
  seqItem = await import("./sequences/[sequenceId]/route");
  rulesRoute = await import("./rules/route");
  contactsList = await import("./contacts/route");
  contact = await import("./contacts/[contactId]/route");
  conversationsList = await import("./conversations/route");
  tagsRoute = await import("./tags/route");
  ({ assertChannelsAllowed } = await import("@/lib/channels/upsert"));
  ({ ProRequiredError } = gate = await import("@/lib/license/gate"));
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "PGate", slug: `pgate-${WS}` });
  await db.insert(s.users).values({ id: USER, email: "feature-session@example.test" }).onConflictDoNothing();
  await db.insert(s.workspaceMembers).values({ workspace_id: WS, user_id: USER });
  cookie = `session=${await (await import("@/lib/auth")).signSession(USER, WS)}`;
  await db.insert(s.apiKeys).values({ workspace_id: WS, name: "k", key_hash: createHash("sha256").update(KEY).digest("hex"), key_prefix: "sk_live_progates" });
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(s.autoReplyRules).where(eq(s.autoReplyRules.workspace_id, WS));
  await db.delete(s.channels).where(eq(s.channels.workspace_id, WS));
  await db.delete(s.sequences).where(eq(s.sequences.workspace_id, WS));
  await db.delete(s.contacts).where(eq(s.contacts.workspace_id, WS));
  await db.delete(s.instanceLicense);
  gate.invalidateLicenseCache();
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.instanceLicense);
  await db.delete(s.users).where(eq(s.users.id, USER));
  await db.$client.end();
});

describe("channel gate (free tier: one FB + one IG, nothing else)", () => {
  it("allows the first Facebook channel", async () => {
    if (!TEST_DB) return;
    await expect(assertChannelsAllowed(WS, "facebook", [account("FB1")])).resolves.toBeUndefined();
  });

  it("blocks a Telegram channel without a license (non_meta_channels)", async () => {
    if (!TEST_DB) return;
    await expect(assertChannelsAllowed(WS, "telegram", [account("TG1")])).rejects.toMatchObject({ feature: "non_meta_channels" });
    await expect(assertChannelsAllowed(WS, "telegram", [account("TG1")])).rejects.toBeInstanceOf(ProRequiredError);
  });

  it("blocks a 2nd Facebook channel without a license (multi_channel)", async () => {
    if (!TEST_DB) return;
    await seedChannel("facebook", "FB1");
    await expect(assertChannelsAllowed(WS, "facebook", [account("FB2")])).rejects.toMatchObject({ feature: "multi_channel" });
  });

  it("allows reconnecting an already-connected channel (same platform_id)", async () => {
    if (!TEST_DB) return;
    await seedChannel("facebook", "FB1");
    await expect(assertChannelsAllowed(WS, "facebook", [account("FB1")])).resolves.toBeUndefined();
  });

  it("allows everything once licensed", async () => {
    if (!TEST_DB) return;
    await seedChannel("facebook", "FB1");
    await licenseInstance();
    await expect(assertChannelsAllowed(WS, "telegram", [account("TG1")])).resolves.toBeUndefined();
    await expect(assertChannelsAllowed(WS, "facebook", [account("FB2")])).resolves.toBeUndefined();
  });
});

describe("sequences gate", () => {
  it("blocks creating a sequence without a license (402)", async () => {
    if (!TEST_DB) return;
    const res = await seqs.POST(seqPost(aSequence));
    expect(res.status).toBe(402);
    expect((await res.json()).error.details.feature).toBe("sequences");
  });

  it("allows creating a sequence when licensed (201)", async () => {
    if (!TEST_DB) return;
    await licenseInstance();
    const res = await seqs.POST(seqPost(aSequence));
    expect(res.status).toBe(201);
  });
  it("blocks activating a sequence without a license (402) but lets it be archived", async () => {
    if (!TEST_DB) return;
    const [seq] = await db.insert(s.sequences).values({ workspace_id: WS, name: "Old drip", status: "draft", steps: [{ type: "message", content: "hi" }] }).returning({ id: s.sequences.id });
    const patch = (body: unknown) => seqItem.PATCH(new Request("http://x", { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ sequenceId: seq.id }) });
    const activate = await patch({ status: "active" });
    expect(activate.status).toBe(402);
    expect((await activate.json()).error.details.feature).toBe("sequences");
    expect((await db.query.sequences.findFirst({ where: eq(s.sequences.id, seq.id) }))?.status).toBe("draft");
    expect((await patch({ status: "archived" })).status).toBe(200);
    await licenseInstance();
    expect((await patch({ status: "active" })).status).toBe(200);
  });
});

describe("contacts/inbox visibility gate (contacts_crm)", () => {
  it("blocks reading the contacts list without a license (402)", async () => {
    if (!TEST_DB) return;
    const res = await contactsList.GET(get());
    expect(res.status).toBe(402);
    expect((await res.json()).error.details.feature).toBe("contacts_crm");
  });

  it("blocks reading the conversations list without a license (402)", async () => {
    if (!TEST_DB) return;
    const res = await conversationsList.GET(get());
    expect(res.status).toBe(402);
    expect((await res.json()).error.details.feature).toBe("contacts_crm");
  });

  it("blocks reading and creating tags without a license (402)", async () => {
    if (!TEST_DB) return;
    expect((await tagsRoute.GET(get())).status).toBe(402);
    const post = new Request("http://x", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "VIP" }) });
    expect((await tagsRoute.POST(post)).status).toBe(402);
  });

  it("keeps GDPR contact erasure free (DELETE is never gated)", async () => {
    if (!TEST_DB) return;
    await db.insert(s.contacts).values({ id: CONTACT, workspace_id: WS, display_name: "Erase me" });
    const res = await contact.DELETE(del(), params(CONTACT));
    expect(res.status).not.toBe(402);
    const gone = await db.query.contacts.findFirst({ where: eq(s.contacts.id, CONTACT), columns: { id: true } });
    expect(gone).toBeUndefined();
  });

  it("unlocks the contacts list once licensed (200)", async () => {
    if (!TEST_DB) return;
    await licenseInstance();
    const res = await contactsList.GET(get());
    expect(res.status).toBe(200);
  });
});

describe("reaction-trigger rule gate", () => {
  const rulePost = (triggerType: string) =>
    new Request("http://x", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "React rule", trigger_type: triggerType, trigger_config: {},
        response_type: "text", response_config: { text: "Thanks for the reaction!" },
      }),
    });

  it("allows a free keyword rule", async () => {
    if (!TEST_DB) return;
    const res = await rulesRoute.POST(
      new Request("http://x", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "kw", trigger_type: "keyword", trigger_config: { keywords: [{ value: "hi", match_type: "contains" }] },
          response_type: "text", response_config: { text: "hello" },
        }),
      }),
    );
    expect(res.status).toBe(201);
  });

  it("blocks a reaction-triggered rule without a license (402)", async () => {
    if (!TEST_DB) return;
    const res = await rulesRoute.POST(rulePost("reaction"));
    expect(res.status).toBe(402);
    expect((await res.json()).error.details.feature).toBe("reaction_trigger");
  });

  it("allows a reaction-triggered rule once licensed (201)", async () => {
    if (!TEST_DB) return;
    await licenseInstance();
    const res = await rulesRoute.POST(rulePost("reaction"));
    expect(res.status).toBe(201);
  });
});

describe("LinkedIn Company Page picker respects the free-tier channel gate", () => {
  // Fake LinkedIn answers for the picker: the member, one administered Company Page and its name.
  const linkedinFetch = async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/userinfo")) return Response.json({ sub: "member-1", name: "Member" });
    if (url.includes("/organizationAcls")) return Response.json({ elements: [{ organization: "urn:li:organization:90000002", role: "ADMINISTRATOR", state: "APPROVED" }] });
    if (url.includes("/organizations/")) return Response.json({ id: 90000002, localizedName: "Example Academy", vanityName: "example" });
    return new Response("{}", { status: 404 });
  };
  const AUTH = { userId: "u1", workspaceId: WS, sessionId: "s1", authMethod: "session", scopes: [] } as never;

  it("refuses a Company Page channel without a license and creates nothing", async () => {
    if (!TEST_DB) return;
    vi.stubGlobal("fetch", vi.fn(linkedinFetch));
    try {
      const { connectPicked } = await import("@/lib/oauth/pick");
      await expect(connectPicked("linkedin", { accessToken: "t" }, AUTH, ["page:90000002"])).rejects.toMatchObject({ feature: "non_meta_channels" });
      expect(await db.query.channels.findMany({ where: eq(s.channels.workspace_id, WS) })).toHaveLength(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("creates the Company Page channel once licensed", async () => {
    if (!TEST_DB) return;
    await licenseInstance();
    vi.stubGlobal("fetch", vi.fn(linkedinFetch));
    try {
      const { connectPicked } = await import("@/lib/oauth/pick");
      await expect(connectPicked("linkedin", { accessToken: "t" }, AUTH, ["page:90000002"])).resolves.toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });
});
