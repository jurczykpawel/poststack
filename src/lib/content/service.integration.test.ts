import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { eq, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");
let seedWorkspace: typeof import("../../../tests/helpers/workspace").seedWorkspace;
let svc: typeof import("./service");
let WS = "";

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "test-encryption-key-at-least-32-characters-long";
  process.env.JWT_SECRET ??= "test-secret-at-least-32-characters-long";
  process.env.APP_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  schema = await import("@/db/schema");
  ({ seedWorkspace } = await import("../../../tests/helpers/workspace"));
  svc = await import("./service");
  WS = await seedWorkspace(db, schema, { slug: `content-${Date.now()}` });
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.posts).where(eq(schema.posts.workspace_id, WS));
  await db.delete(schema.content).where(eq(schema.content.workspace_id, WS));
  await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS));
  await db.$client.end();
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.delete(schema.posts).where(eq(schema.posts.workspace_id, WS));
  await db.delete(schema.content).where(eq(schema.content.workspace_id, WS));
});

describe("content service (workspace-scoped)", () => {
  it("creates and fetches a content item", async () => {
    if (!TEST_DB) return;
    const c = await svc.createContent({ title: "Reel #8", contentType: "reel", profile: "TSA", status: "approved" }, WS);
    expect(c.workspace_id).toBe(WS);
    const got = await svc.getContent(c.id, WS);
    expect(got!.title).toBe("Reel #8");
    expect(got!.posts).toEqual([]);
  });

  it("lists newest-first with cursor pagination", async () => {
    if (!TEST_DB) return;
    for (const t of ["a", "b", "c"]) await svc.createContent({ title: t }, WS);
    const p1 = await svc.listContent({ workspaceId: WS, limit: 2 });
    expect(p1.items.length).toBe(2);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await svc.listContent({ workspaceId: WS, limit: 2, cursor: p1.nextCursor! });
    expect(p2.items.length).toBe(1);
    expect(p2.nextCursor).toBeNull();
    expect(new Set([...p1.items, ...p2.items].map((x) => x.id)).size).toBe(3);
  });

  it("filters by status/profile/contentType and q (title ILIKE)", async () => {
    if (!TEST_DB) return;
    await svc.createContent({ title: "AI terminal", status: "approved", profile: "TSA", contentType: "reel" }, WS);
    await svc.createContent({ title: "Other", status: "draft", profile: "WiR", contentType: "post" }, WS);
    expect((await svc.listContent({ workspaceId: WS, limit: 10, status: "approved" })).items.length).toBe(1);
    expect((await svc.listContent({ workspaceId: WS, limit: 10, profile: "WiR" })).items.length).toBe(1);
    expect((await svc.listContent({ workspaceId: WS, limit: 10, contentType: "reel" })).items.length).toBe(1);
    expect((await svc.listContent({ workspaceId: WS, limit: 10, q: "termi" })).items[0]!.title).toBe("AI terminal");
  });

  it("sorts by created_at ascending when asked", async () => {
    if (!TEST_DB) return;
    const first = await svc.createContent({ title: "first" }, WS);
    await new Promise((r) => setTimeout(r, 5));
    await svc.createContent({ title: "second" }, WS);
    const asc = await svc.listContent({ workspaceId: WS, limit: 10, sort: "created_at" });
    expect(asc.items[0]!.id).toBe(first.id);
  });

  it("rejects an invalid sort field with 422", async () => {
    if (!TEST_DB) return;
    await expect(svc.listContent({ workspaceId: WS, limit: 10, sort: "bogus" })).rejects.toThrowError(/sort/i);
  });

  it("is idempotent on an Idempotency-Key (same key returns the first row, per workspace)", async () => {
    if (!TEST_DB) return;
    const a = await svc.createContent({ title: "first" }, WS, "key-123");
    const b = await svc.createContent({ title: "second" }, WS, "key-123");
    expect(b.id).toBe(a.id);
    expect(b.title).toBe("first");
    expect((await svc.listContent({ workspaceId: WS, limit: 10 })).items.length).toBe(1);
  });

  it("the same Idempotency-Key in a DIFFERENT workspace creates a separate row", async () => {
    if (!TEST_DB) return;
    const a = await svc.createContent({ title: "first" }, WS, "dup-key");
    const WS2 = await seedWorkspace(db, schema, { slug: `content2-${Date.now()}` });
    const b = await svc.createContent({ title: "other ws" }, WS2, "dup-key");
    expect(b.id).not.toBe(a.id);
    await db.delete(schema.content).where(eq(schema.content.workspace_id, WS2));
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS2));
  });

  it("patches and deletes a content item; linked posts survive with null content_id", async () => {
    if (!TEST_DB) return;
    const c = await svc.createContent({ title: "del-me" }, WS);
    const p = await svc.createPost({ contentId: c.id, platform: "instagram", description: "hi" }, WS);
    await svc.patchContent(c.id, WS, { status: "archived" });
    expect((await svc.getContent(c.id, WS))!.status).toBe("archived");
    expect(await svc.deleteContent(c.id, WS)).toBe(true);
    expect(await svc.getContent(c.id, WS)).toBeUndefined();
    const orphan = await svc.getPost(p.id, WS);
    expect(orphan!.content_id).toBeNull();
  });
});

describe("editorial posts service (workspace-scoped)", () => {
  it("creates a post, lists by contentId/platform/status, patches, deletes", async () => {
    if (!TEST_DB) return;
    const c = await svc.createContent({ title: "parent" }, WS);
    const p = await svc.createPost({ contentId: c.id, platform: "tiktok", description: "draft caption", status: "planned" }, WS);
    expect((await svc.listPosts({ workspaceId: WS, limit: 10, contentId: c.id })).items.length).toBe(1);
    expect((await svc.listPosts({ workspaceId: WS, limit: 10, platform: "tiktok" })).items.length).toBe(1);
    expect((await svc.listPosts({ workspaceId: WS, limit: 10, status: "planned" })).items.length).toBe(1);
    await svc.patchPost(p.id, WS, { description: "polished caption" });
    expect((await svc.getPost(p.id, WS))!.description).toBe("polished caption");
    expect(await svc.deletePost(p.id, WS)).toBe(true);
    expect(await svc.getPost(p.id, WS)).toBeUndefined();
  });

  it("deleting a post deletes the auto-reply rule it provisioned, and only in its own workspace", async () => {
    if (!TEST_DB) return;
    const mkRule = async (ws: string) => (await db.insert(schema.autoReplyRules).values({
      workspace_id: ws, name: "post rule", trigger_type: "comment_keyword", is_active: true,
      trigger_config: {}, response_type: "text", response_config: { text: "x" },
    }).returning({ id: schema.autoReplyRules.id }))[0].id;
    const ruleId = await mkRule(WS);
    const unrelated = await mkRule(WS);
    const p = await svc.createPost({ platform: "instagram", description: "reel" }, WS);
    await db.update(schema.posts).set({ auto_reply: { ruleId, status: "active" } }).where(eq(schema.posts.id, p.id));

    expect(await svc.deletePost(p.id, WS)).toBe(true);
    const left = (await db.select({ id: schema.autoReplyRules.id }).from(schema.autoReplyRules).where(eq(schema.autoReplyRules.workspace_id, WS))).map((r) => r.id);
    expect(left).not.toContain(ruleId);
    expect(left).toContain(unrelated);

    // A post whose blob points at another workspace's rule must not delete it.
    const WS2 = await seedWorkspace(db, schema, { slug: `content3-${Date.now()}` });
    const foreign = await mkRule(WS2);
    const p2 = await svc.createPost({ platform: "instagram", description: "reel2" }, WS);
    await db.update(schema.posts).set({ auto_reply: { ruleId: foreign, status: "active" } }).where(eq(schema.posts.id, p2.id));
    expect(await svc.deletePost(p2.id, WS)).toBe(true);
    expect((await db.select().from(schema.autoReplyRules).where(eq(schema.autoReplyRules.id, foreign))).length).toBe(1);
    await db.delete(schema.autoReplyRules).where(eq(schema.autoReplyRules.workspace_id, WS2));
    await db.delete(schema.workspaces).where(eq(schema.workspaces.id, WS2));
    await db.delete(schema.autoReplyRules).where(eq(schema.autoReplyRules.workspace_id, WS));
  });

  it("refuses to delete a post whose rule has pending approvals (409, nothing deleted)", async () => {
    if (!TEST_DB) return;
    const [rule] = await db.insert(schema.autoReplyRules).values({
      workspace_id: WS, name: "needs approval", trigger_type: "comment_keyword", is_active: true,
      trigger_config: {}, response_type: "text", response_config: { text: "x" },
    }).returning({ id: schema.autoReplyRules.id });
    const p = await svc.createPost({ platform: "instagram", description: "reel" }, WS);
    await db.update(schema.posts).set({ auto_reply: { ruleId: rule.id, status: "active" } }).where(eq(schema.posts.id, p.id));
    const [ch] = await db.insert(schema.channels).values({ workspace_id: WS, platform: "instagram", platform_id: `ig-${Date.now()}`, token_encrypted: "x", webhook_secret: "s", status: "active" }).returning({ id: schema.channels.id });
    const [ct] = await db.insert(schema.contacts).values({ workspace_id: WS }).returning({ id: schema.contacts.id });
    const [cv] = await db.insert(schema.conversations).values({ workspace_id: WS, channel_id: ch.id, contact_id: ct.id, platform: "instagram" }).returning({ id: schema.conversations.id });
    await db.insert(schema.pendingApprovals).values({ workspace_id: WS, rule_id: rule.id, conversation_id: cv.id, contact_id: ct.id, channel_id: ch.id, recipient_platform_id: "r1", proposed_content: "Thanks!" });
    await expect(svc.deletePost(p.id, WS)).rejects.toMatchObject({ status: 409 });
    expect(await svc.getPost(p.id, WS)).toBeDefined();
    expect((await db.select().from(schema.autoReplyRules).where(eq(schema.autoReplyRules.id, rule.id))).length).toBe(1);
    await db.delete(schema.pendingApprovals).where(eq(schema.pendingApprovals.workspace_id, WS));
    await db.delete(schema.conversations).where(eq(schema.conversations.workspace_id, WS));
    await db.delete(schema.contacts).where(eq(schema.contacts.workspace_id, WS));
    await db.delete(schema.channels).where(eq(schema.channels.workspace_id, WS));
    await db.delete(schema.autoReplyRules).where(eq(schema.autoReplyRules.workspace_id, WS));
  });

  it("UNIFY P2.2: accepts + persists an auto_reply config on a post (camelCase round-trip)", async () => {
    if (!TEST_DB) return;
    const p = await svc.createPost(
      { platform: "instagram", description: "reel", autoReply: { keywords: [{ value: "link", matchType: "contains" }], responseType: "text", dmText: "DM!", replyMode: "dm" } },
      WS,
    );
    const got = await svc.getPost(p.id, WS);
    const ar = got!.auto_reply as { dmText?: string; keywords?: { value: string }[] };
    expect(ar.dmText).toBe("DM!");
    expect(ar.keywords).toEqual([{ value: "link", matchType: "contains" }]);
  });

  it("filters posts by q (description ILIKE)", async () => {
    if (!TEST_DB) return;
    await svc.createPost({ platform: "x", description: "hello world" }, WS);
    await svc.createPost({ platform: "x", description: "nothing here" }, WS);
    const r = await svc.listPosts({ workspaceId: WS, limit: 10, q: "hello" });
    expect(r.items.length).toBe(1);
    expect(r.items[0]!.description).toContain("hello");
  });
});

describe("two edits of posts sharing one delivery", () => {
  it("a new time for one post and a new text for the delivery both finish", async () => {
    if (!TEST_DB) return;
    const at = new Date(Date.now() + 3_600_000);
    const [channel] = await db.insert(schema.channels).values({ workspace_id: WS, platform: "instagram", platform_id: `shared-${Date.now()}`, connection_mode: "manual_token", token_encrypted: "", webhook_secret: "wh" }).returning();
    const [file] = await db.insert(schema.media).values({ workspace_id: WS, checksum: `shared-${Date.now()}`, storage_key: "k", url: "https://cdn/x.mp4", kind: "video" }).returning();
    const [delivery] = await db.insert(schema.deliveries).values({ workspace_id: WS, channel_id: channel!.id, format: "reel", status: "scheduled", payload: { format: "reel", media: [{ mediaId: file!.id }] }, scheduled_at: at, run_at: at }).returning();
    const ids = (await db.insert(schema.posts).values([1, 2].map(() => ({ workspace_id: WS, platform: "instagram", status: "scheduled", delivery_id: delivery!.id, video_url: "https://cdn/x.mp4" }))).returning()).map(p => p.id).sort();
    const waiting = async () => Number((await db.execute(sql`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]!.n);
    let edits!: Promise<PromiseSettledResult<unknown>[]>;
    await db.transaction(async (tx) => {
      await tx.select().from(schema.posts).where(eq(schema.posts.id, ids[0]!)).for("update");
      const text = svc.editDeliveryText(delivery!.id, WS, "new text");
      await expect.poll(waiting).toBe(1);
      const time = svc.patchPost(ids[1]!, WS, { scheduledDate: new Date(at.getTime() + 60_000).toISOString() });
      edits = Promise.allSettled([text, time]);
      await expect.poll(waiting).toBe(2);
    });
    expect((await edits).map(r => r.status === "rejected" ? String(r.reason?.cause?.code ?? r.reason) : "ok")).toEqual(["ok", "ok"]);
  });

  it("moving one plan and canceling the shared delivery both finish", async () => {
    const at = new Date(Date.now() + 3_600_000);
    const [channel] = await db.insert(schema.channels).values({ workspace_id: WS, platform: "instagram", platform_id: `plan-${Date.now()}`, connection_mode: "manual_token", token_encrypted: "", webhook_secret: "wh" }).returning();
    const [delivery] = await db.insert(schema.deliveries).values({ workspace_id: WS, channel_id: channel!.id, format: "reel", status: "scheduled", payload: { format: "reel", media: [] }, scheduled_at: at, run_at: at }).returning();
    const plan = await svc.createContent({ title: "Plan" }, WS);
    const ids = (await db.insert(schema.posts).values([1, 2].map(() => ({ workspace_id: WS, platform: "instagram", status: "scheduled", delivery_id: delivery!.id }))).returning()).map(p => p.id).sort();
    await db.update(schema.posts).set({ content_id: plan.id }).where(eq(schema.posts.id, ids[1]!));
    const { cancelDelivery } = await import("@/lib/deliveries/service");
    const waiting = async () => Number((await db.execute(sql`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]!.n);
    let both!: Promise<PromiseSettledResult<unknown>[]>;
    await db.transaction(async (tx) => {
      await tx.select().from(schema.posts).where(eq(schema.posts.id, ids[1]!)).for("update");
      const move = svc.rescheduleContent(plan.id, WS, new Date(at.getTime() + 60_000).toISOString());
      await expect.poll(waiting).toBe(1);
      const cancel = cancelDelivery(delivery!.id, WS);
      both = Promise.allSettled([move, cancel]);
      await expect.poll(waiting).toBe(2);
    });
    expect((await both).map(r => r.status === "rejected" ? String(r.reason?.cause?.code ?? r.reason) : "ok")).toEqual(["ok", "ok"]);
  });
});

describe("moving a plan whose only post is being deleted", () => {
  it("leaves the time of a post outside the plan alone", async () => {
    const at = new Date(Date.now() + 3_600_000);
    const [channel] = await db.insert(schema.channels).values({ workspace_id: WS, platform: "instagram", platform_id: `gone-${Date.now()}`, connection_mode: "manual_token", token_encrypted: "", webhook_secret: "wh" }).returning();
    const [delivery] = await db.insert(schema.deliveries).values({ workspace_id: WS, channel_id: channel!.id, format: "reel", status: "scheduled", payload: { format: "reel", media: [] }, scheduled_at: at, run_at: at }).returning();
    const plan = await svc.createContent({ title: "Plan" }, WS);
    const [own] = await db.insert(schema.posts).values([plan.id, null].map((content_id) => ({ workspace_id: WS, platform: "instagram", status: "scheduled", delivery_id: delivery!.id, content_id }))).returning();
    let move!: Promise<PromiseSettledResult<void>[]>;
    await db.transaction(async (tx) => {
      await tx.select().from(schema.posts).where(eq(schema.posts.delivery_id, delivery!.id)).orderBy(schema.posts.id).for("update");
      move = Promise.allSettled([svc.rescheduleContent(plan.id, WS, new Date(at.getTime() + 60_000).toISOString())]);
      await expect.poll(async () => Number((await db.execute(sql`select count(*) as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0]!.n)).toBe(1);
      await tx.delete(schema.posts).where(eq(schema.posts.id, own!.id));
    });
    expect((await move)[0]).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect((await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, delivery!.id) }))?.scheduled_at).toEqual(at);
  });
});

describe("a post id written in capitals", () => {
  it("is the same post for an edit and for a removal, which also stops its delivery", async () => {
    const at = new Date(Date.now() + 3_600_000);
    const [channel] = await db.insert(schema.channels).values({ workspace_id: WS, platform: "instagram", platform_id: `caps-${Date.now()}`, connection_mode: "manual_token", token_encrypted: "", webhook_secret: "wh" }).returning();
    const [delivery] = await db.insert(schema.deliveries).values({ workspace_id: WS, channel_id: channel!.id, format: "reel", status: "scheduled", payload: { format: "reel", media: [] }, scheduled_at: at, run_at: at }).returning();
    // Letters in every id, so that upper case always differs.
    const id = "abcdefab-cdef-4abc-8def-abcdefabcdef";
    await db.insert(schema.posts).values({ id, workspace_id: WS, platform: "instagram", status: "scheduled", delivery_id: delivery!.id });
    expect(await svc.patchPost(id.toUpperCase(), WS, { notes: "n" })).toMatchObject({ id, notes: "n" });
    expect(await svc.deletePost(id.toUpperCase(), WS)).toBe(true);
    expect((await db.query.deliveries.findFirst({ where: eq(schema.deliveries.id, delivery!.id) }))?.status).toBe("canceled");
  });
});
