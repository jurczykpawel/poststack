import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHash } from "crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
const RAW_KEY = "sk_live_contact_patch_key_abcd01234567";

let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let PATCH: typeof import("./route").PATCH;
let DELETE: typeof import("./route").DELETE;
let postFacts: typeof import("@/server/ui/sections/engagement-data").postFacts;

const WS = "c0ffee00-0000-4000-8000-000000000c01";
const CT = "c0ffee00-0000-4000-8000-000000000c02";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  ({ PATCH, DELETE } = await import("./route"));
  ({ postFacts } = await import("@/server/ui/sections/engagement-data"));
  await licenseInstance();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "C", slug: `c-${WS}` });
  await db.insert(s.contacts).values({ id: CT, workspace_id: WS, display_name: "Anna" });
  await db.insert(s.apiKeys).values({ workspace_id: WS, name: "k", key_hash: createHash("sha256").update(RAW_KEY).digest("hex"), key_prefix: "sk_live_cp" });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.delete(s.instanceLicense);
});

const patch = (body: unknown) =>
  PATCH(
    new Request(`http://x/api/v1/contacts/${CT}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${RAW_KEY}` },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ contactId: CT }) },
  );

const updatedEvents = () =>
  db.select().from(s.events).where(and(eq(s.events.workspace_id, WS), eq(s.events.type, "contact.updated")));

describe.skipIf(!TEST_DB)("PATCH /api/v1/contacts/:id — contact.updated [APIFIX2]", () => {
  it("emits contact.updated when a scalar field changes", async () => {
    const res = await patch({ display_name: "Anna B" });
    expect(res.status).toBe(200);
    const ev = await updatedEvents();
    expect(ev).toHaveLength(1);
    expect(ev[0].subject_id).toBe(CT);
  });

  it("does not emit on a no-op PATCH (empty body)", async () => {
    const res = await patch({});
    expect(res.status).toBe(200);
    expect(await updatedEvents()).toHaveLength(0);
  });
});

const WS2 = "c0ffee00-0000-4000-8000-000000000c11";
const CT2 = "c0ffee00-0000-4000-8000-000000000c12"; // same sender, other workspace
const CT3 = "c0ffee00-0000-4000-8000-000000000c13"; // same sender, other channel
const SENDER = "contdel-sender-1";

const del = (id: string) =>
  DELETE(
    new Request(`http://x/api/v1/contacts/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${RAW_KEY}` } }),
    { params: Promise.resolve({ contactId: id }) },
  );

const channel = async (workspace_id: string, platform: "facebook" | "telegram", platform_id: string, contact_id?: string, status: "active" | "disabled" = "active") => {
  const [ch] = await db.insert(s.channels).values({ workspace_id, platform, platform_id, status, token_encrypted: "", webhook_secret: "" }).returning({ id: s.channels.id });
  if (contact_id) await db.insert(s.contactChannels).values({ contact_id, channel_id: ch.id, platform_sender_id: SENDER });
  return ch.id;
};

const job = (name: string, task: string, payload: Record<string, unknown>) =>
  db.execute(sql`select graphile_worker.add_job(${task}, ${JSON.stringify({ ...payload, contdel: name })}::json)`);
const queued = async () =>
  (await db.execute(sql`select payload->>'contdel' as name from graphile_worker._private_jobs where payload->>'contdel' is not null order by 1`)).rows.map((r) => r.name);
const clearJobs = () => db.execute(sql`delete from graphile_worker._private_jobs where payload->>'contdel' is not null`);

describe.skipIf(!TEST_DB)("DELETE /api/v1/contacts/:id — queued jobs", () => {
  beforeEach(async () => {
    await clearJobs();
    await db.delete(s.workspaces).where(eq(s.workspaces.id, WS2));
    await db.insert(s.workspaces).values({ id: WS2, name: "C2", slug: `c-${WS2}` });
    await db.insert(s.contacts).values([{ id: CT2, workspace_id: WS2 }, { id: CT3, workspace_id: WS }]);
  });
  afterAll(async () => {
    await clearJobs();
    await db.delete(s.workspaces).where(eq(s.workspaces.id, WS2));
  });

  it("removes the contact and its jobs when the id is written in capitals", async () => {
    await job("out", "outgoing-message", { contactId: CT });
    await job("other", "outgoing-message", { contactId: CT3 });
    expect((await del(CT.toUpperCase())).status).toBe(204);
    expect(await db.$count(s.contacts, eq(s.contacts.id, CT))).toBe(0);
    expect(await queued()).toEqual(["other"]);
  });

  it("keeps the same sender's incoming jobs for other channels and workspaces", async () => {
    await channel(WS, "facebook", "contdel-page-a", CT);
    await channel(WS, "facebook", "contdel-page-b", CT3);
    await channel(WS2, "facebook", "contdel-page-c", CT2);
    const bot = await channel(WS, "telegram", "contdel-bot-a", CT);
    const otherBot = await channel(WS2, "telegram", "contdel-bot-b", CT2);
    const fb = (pageId: string) => ({ platform: "facebook", pageId, senderId: SENDER });
    for (const task of ["incoming-message", "incoming-comment", "incoming-reaction"]) await job(`mine-${task}`, task, fb("contdel-page-a"));
    await job("mine-telegram", "incoming-message", { platform: "telegram", pageId: "contdel-bot-a", channelId: bot, senderId: SENDER });
    await job("keep-page-b", "incoming-message", fb("contdel-page-b"));
    await job("keep-ws2-page", "incoming-comment", fb("contdel-page-c"));
    await job("keep-ws2-bot", "incoming-message", { platform: "telegram", pageId: "contdel-bot-b", channelId: otherBot, senderId: SENDER });
    await job("keep-instagram", "incoming-message", { platform: "instagram", pageId: "contdel-page-a", senderId: SENDER });
    expect((await del(CT)).status).toBe(204);
    expect(await queued()).toEqual(["keep-instagram", "keep-page-b", "keep-ws2-bot", "keep-ws2-page"]);
  });

  it("keeps a page's incoming jobs once another workspace's channel receives them", async () => {
    await channel(WS, "facebook", "contdel-page-moved", CT, "disabled");
    await channel(WS2, "facebook", "contdel-page-moved", CT2);
    await job("keep-new-owner", "incoming-message", { platform: "facebook", pageId: "contdel-page-moved", senderId: SENDER });
    expect((await del(CT)).status).toBe(204);
    expect(await queued()).toEqual(["keep-new-owner"]);
  });

  const onPage = (pageId: string) => ({ platform: "facebook", pageId });
  const personFields = [["incoming-echo", "recipientId"], ["incoming-receipt", "userId"], ["incoming-post-reaction", "reactorId"]] as const;

  it("removes the contact's queued echo, receipt and post-reaction jobs only for its channel and workspace", async () => {
    await channel(WS, "facebook", "contdel-page-a", CT);
    await channel(WS, "facebook", "contdel-page-b", CT3);
    await channel(WS2, "facebook", "contdel-page-c", CT2);
    for (const [task, field] of personFields) {
      await job(`mine-${task}`, task, { ...onPage("contdel-page-a"), [field]: SENDER });
      await job(`page-b-${task}`, task, { ...onPage("contdel-page-b"), [field]: SENDER });
      await job(`ws2-${task}`, task, { ...onPage("contdel-page-c"), [field]: SENDER });
    }
    expect((await del(CT)).status).toBe(204);
    expect(await queued()).toEqual(personFields.flatMap(([task]) => [`page-b-${task}`, `ws2-${task}`]).sort());
  });

  it("keeps a job where the same value is in a field that does not name the person", async () => {
    await channel(WS, "facebook", "contdel-page-a", CT);
    const page = onPage("contdel-page-a");
    await job("keep-message-recipient", "incoming-message", { ...page, senderId: "someone", recipientId: SENDER });
    await job("keep-echo-sender", "incoming-echo", { ...page, recipientId: "someone", senderId: SENDER });
    await job("keep-receipt-recipient", "incoming-receipt", { ...page, userId: "someone", recipientId: SENDER });
    await job("keep-reaction-user", "incoming-post-reaction", { ...page, reactorId: "someone", userId: SENDER });
    await job("keep-other-task", "media-ingest", { ...page, senderId: SENDER, userId: SENDER });
    expect((await del(CT)).status).toBe(204);
    expect(await queued()).toEqual(["keep-echo-sender", "keep-message-recipient", "keep-other-task", "keep-reaction-user", "keep-receipt-recipient"]);
  });

  it("records the stored id in the audit entry and the event", async () => {
    await db.delete(s.auditLogs).where(eq(s.auditLogs.workspace_id, WS));
    expect((await del(CT.toUpperCase())).status).toBe(204);
    const [audit] = await db.select().from(s.auditLogs).where(eq(s.auditLogs.workspace_id, WS));
    const [event] = await db.select().from(s.events).where(and(eq(s.events.workspace_id, WS), eq(s.events.type, "contact.erased")));
    expect([audit.target_id, event.subject_id]).toEqual([CT, CT]);
  });

  it("removes a job a worker is currently running", async () => {
    await job("running", "outgoing-message", { contactId: CT });
    await db.execute(sql`update graphile_worker._private_jobs set locked_at = now(), locked_by = 'w' where payload->>'contdel' = 'running'`);
    expect((await del(CT)).status).toBe(204);
    expect(await queued()).toEqual([]);
  });

  it("leaves another workspace's contact and jobs alone", async () => {
    await job("theirs", "outgoing-message", { contactId: CT2 });
    expect((await del(CT2)).status).toBe(404);
    expect(await db.$count(s.contacts, eq(s.contacts.id, CT2))).toBe(1);
    expect(await queued()).toEqual(["theirs"]);
  });
});

describe.skipIf(!TEST_DB)("DELETE /api/v1/contacts/:id — post reactions", () => {
  beforeEach(async () => {
    await db.delete(s.workspaces).where(eq(s.workspaces.id, WS2));
    await db.insert(s.workspaces).values({ id: WS2, name: "C2", slug: `c-${WS2}` });
    await db.insert(s.contacts).values([{ id: CT2, workspace_id: WS2 }, { id: CT3, workspace_id: WS }]);
  });
  afterAll(async () => {
    await db.delete(s.workspaces).where(eq(s.workspaces.id, WS2));
  });

  const react = (workspace_id: string, channel_id: string, post_id: string, reactor_id: string, day: number) =>
    db.insert(s.postReactions).values({ workspace_id, channel_id, post_id, reactor_id, reactor_name: reactor_id, reaction_type: "like", created_at: new Date(Date.UTC(2026, 0, day)) });

  const remaining = async () =>
    (await db.select().from(s.postReactions).where(inArray(s.postReactions.workspace_id, [WS, WS2])))
      .map((r) => `${r.workspace_id === WS ? "ws" : "ws2"}:${r.post_id}:${r.reactor_id}`).sort();

  it("turns the contact's reactions into totals and keeps everyone else's", async () => {
    const ch = await channel(WS, "facebook", "contdel-page-a", CT);
    const otherCh = await channel(WS, "facebook", "contdel-page-b", CT3);
    const ch2 = await channel(WS2, "facebook", "contdel-page-c", CT2);
    await react(WS, ch, "p1", SENDER, 2);
    await react(WS, ch, "p2", SENDER, 3);
    await react(WS, ch, "p1", "someone-else", 4);
    await react(WS, otherCh, "p1", SENDER, 5);
    await react(WS2, ch2, "p1", SENDER, 6);
    await db.insert(s.postReactionStats).values({ workspace_id: WS, channel_id: ch, post_id: "p2", reaction_type: "like", count: 4, last_reacted_at: new Date(Date.UTC(2026, 0, 1)) });
    const totals = async () => [...(await postFacts(WS, [{ channelId: ch, postId: "p1" }, { channelId: ch, postId: "p2" }]))]
      .map(([id, f]) => [id.split("~")[1], f.total, f.lastAt.toISOString()]).sort();
    const before = await totals();

    expect((await del(CT)).status).toBe(204);

    expect(await totals()).toEqual(before);
    expect(await remaining()).toEqual(["ws2:p1:contdel-sender-1", "ws:p1:contdel-sender-1", "ws:p1:someone-else"]);
    const stats = await db.select().from(s.postReactionStats).where(eq(s.postReactionStats.channel_id, ch));
    expect(stats.map((r) => [r.post_id, r.count]).sort()).toEqual([["p1", 1], ["p2", 5]]);
  });
});
