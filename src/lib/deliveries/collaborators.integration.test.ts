import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobHelpers } from "graphile-worker";
import { and, eq, sql } from "drizzle-orm";
import { licenseInstance } from "@/lib/license/__fixtures__/license-instance";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let schema: typeof import("@/db/schema");
let gate: typeof import("@/lib/license/gate");
let encryptTokens: typeof import("@/lib/crypto").encryptTokens;
let processPublish: typeof import("./publish-worker").processPublish;
let run: typeof import("./collaborators").processCollaboratorInvites;
let withPostDeliveries: typeof import("@/lib/content/post-delivery").withPostDeliveries;
let WS = "";
let OTHER_WS = "";
const log: string[] = [];
const helpers = { logger: { info: (line: string) => log.push(line), error: (line: string) => log.push(line) } } as unknown as JobHelpers;

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "test-encryption-key-at-least-32-characters-long";
  process.env.JWT_SECRET ??= "test-secret-at-least-32-characters-long";
  process.env.APP_URL ??= "http://localhost:3000";
  process.env.CRON_SECRET ??= "test-cron-secret-at-least-32-characters-long";
  ({ db } = await import("@/lib/db"));
  schema = await import("@/db/schema");
  gate = await import("@/lib/license/gate");
  ({ encryptTokens } = await import("@/lib/crypto"));
  ({ processPublish } = await import("./publish-worker"));
  ({ processCollaboratorInvites: run } = await import("./collaborators"));
  ({ withPostDeliveries } = await import("@/lib/content/post-delivery"));
  const { seedWorkspace } = await import("../../../tests/helpers/workspace");
  WS = await seedWorkspace(db, schema, { slug: `collab-${Date.now()}` });
  OTHER_WS = await seedWorkspace(db, schema, { slug: `collab-other-${Date.now()}` });
});
beforeEach(async () => {
  if (!TEST_DB) return;
  log.length = 0;
  await licenseInstance();
  await db.delete(schema.channels).where(sql`workspace_id in (${WS}, ${OTHER_WS})`);
  await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  if (!TEST_DB) return;
  await gate.clearLicense();
  await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
  for (const id of [WS, OTHER_WS]) await db.delete(schema.workspaces).where(eq(schema.workspaces.id, id));
  await db.$client.end();
});

/** An Instagram channel. `login: "instagram"` = connected through Instagram Login (no Facebook Page token). */
async function channel(username: string, opts: { ws?: string; login?: "facebook" | "instagram"; status?: "active" | "paused" } = {}) {
  const tokens = opts.login === "instagram" ? { access_token: "", messaging_token: `ig-${username}` } : { access_token: `page-${username}` };
  const [row] = await db.insert(schema.channels).values({
    workspace_id: opts.ws ?? WS, platform: "instagram", platform_id: `id-${username}`, username, connection_mode: "manual_token",
    token_encrypted: encryptTokens(tokens), webhook_secret: "wh", status: opts.status ?? "active",
  }).returning();
  return row!;
}

/** A reel published by the worker, with these collaborators on it. */
async function publish(logins: string[], author: { login?: "instagram" } = {}) {
  const ig = await channel("author", author);
  const [media] = await db.insert(schema.media).values({ workspace_id: WS, checksum: `c${Math.random()}`, storage_key: "k", url: "https://cdn/a.mp4", kind: "video" }).returning();
  const [delivery] = await db.insert(schema.deliveries).values({
    workspace_id: WS, channel_id: ig.id, format: "reel", status: "scheduled", scheduled_at: sql`now()`, run_at: sql`now()`,
    payload: { format: "reel", media: [{ mediaId: media!.id }], options: { collaborators: logins } },
  }).returning();
  vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    Response.json(init?.method === "POST" ? { id: "900" } : { status_code: "FINISHED" })));
  await processPublish({ postId: delivery!.id }, helpers);
  vi.unstubAllGlobals();
  return delivery!.id;
}

interface Meta {
  collaborators?: { username: string; invite_status: string }[];
  /** ig-user-id → pages of invitations */
  invites?: Record<string, { media_id: string; media_owner_username: string }[][]>;
  accept?: () => Response;
}

/** Answers like Meta; returns every request made. */
function meta({ collaborators = [], invites = {}, accept }: Meta) {
  const calls: { method: string; path: string; token: string; body?: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? Object.fromEntries(init.body as URLSearchParams) : undefined;
    const path = url.pathname.replace(/^\/v[\d.]+\//, "");
    calls.push({ method, path, token: body?.access_token ?? url.searchParams.get("access_token")!, body });
    if (method === "POST") return accept?.() ?? Response.json({ success: true });
    if (path.endsWith("/collaborators")) return Response.json({ data: collaborators.map((c, i) => ({ id: String(i), ...c })) });
    const pages = invites[path.split("/")[0]!] ?? [[]];
    const page = Number(url.searchParams.get("after") ?? 0);
    return Response.json({ data: pages[page], ...(page + 1 < pages.length ? { paging: { cursors: { after: String(page + 1) }, next: "https://graph.facebook.com/next" } } : {}) });
  }));
  return calls;
}

const states = async (deliveryId: string) => Object.fromEntries((await db.select().from(schema.postCollaborators)
  .where(eq(schema.postCollaborators.delivery_id, deliveryId))).map((row) => [row.login, row.status]));
const jobs = async (deliveryId: string) => (await db.execute<{ payload: { attempt: number }; minutes: number }>(sql`
  select j.payload, round(extract(epoch from (j.run_at - (d.sent_at at time zone 'UTC'))) / 60)::int as minutes
  from graphile_worker._private_jobs j, deliveries d where j.key = ${`collab:${deliveryId}`} and d.id = ${deliveryId}`)).rows;
const attempt = (deliveryId: string, n = 0) => run({ deliveryId, workspaceId: WS, attempt: n }, helpers);
const own = { media_id: "900", media_owner_username: "Author" };
const pending = (...names: string[]) => names.map((username) => ({ username, invite_status: "Pending" }));

describe.skipIf(!TEST_DB)("collaboration invitations", () => {
  it("records each login and plans the first check a minute after publication", async () => {
    const id = await publish(["friend", "stranger"]);
    expect(await states(id)).toEqual({ friend: "pending", stranger: "pending" });
    expect(await jobs(id)).toEqual([{ payload: { deliveryId: id, workspaceId: WS, attempt: 0 }, minutes: 1 }]);
  });

  it("does nothing when the post went out without a licence", async () => {
    await gate.clearLicense();
    const id = await publish(["friend"]);
    expect(await states(id)).toEqual({});
    expect(await jobs(id)).toEqual([]);
  });

  it("accepts the invitation to this post and leaves the others alone", async () => {
    const id = await publish(["friend", "stranger"]);
    const friend = await channel("Friend");
    const calls = meta({
      collaborators: pending("friend", "stranger"),
      invites: { "id-Friend": [[{ media_id: "900", media_owner_username: "someone" }], [own]] },
    });
    await attempt(id);
    expect(calls.filter((c) => c.method === "POST")).toEqual([{ method: "POST", path: "id-Friend/collaboration_invites", token: "page-Friend",
      body: { media_id: "900", accept: "true", access_token: "page-Friend" } }]);
    expect(calls[0]).toMatchObject({ path: "900/collaborators", token: "page-author" });
    expect(await states(id)).toEqual({ friend: "accepted", stranger: "pending" });
    const [row] = await db.select().from(schema.postCollaborators).where(and(eq(schema.postCollaborators.delivery_id, id), eq(schema.postCollaborators.login, "friend")));
    expect(row!.channel_id).toBe(friend.id);
    expect(await jobs(id)).toEqual([{ payload: { deliveryId: id, workspaceId: WS, attempt: 1 }, minutes: 5 }]);
  });

  it("logs both ids when the author's invitation names another media", async () => {
    const id = await publish(["friend"]);
    await channel("friend");
    const calls = meta({ invites: { "id-friend": [[{ media_id: "777", media_owner_username: "author" }]] } });
    await attempt(id);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(log.join("\n")).toContain("invite media 777, post media 900");
    expect(log.join("\n")).not.toContain("page-");
  });

  it("does not touch the same account connected in another workspace", async () => {
    const id = await publish(["friend"]);
    await channel("friend", { ws: OTHER_WS });
    const calls = meta({ invites: { "id-friend": [[own]] } });
    await attempt(id);
    expect(calls.map((c) => [c.path, c.token])).toEqual([["900/collaborators", "page-author"]]);
    expect(await states(id)).toEqual({ friend: "pending" });
  });

  it("skips a paused channel", async () => {
    const id = await publish(["friend"]);
    await channel("friend", { status: "paused" });
    const calls = meta({ invites: { "id-friend": [[own]] } });
    await attempt(id);
    expect(calls).toHaveLength(1);
  });

  it("accepts on a later check when the invitation is not there yet, and then stops", async () => {
    const id = await publish(["friend"]);
    await channel("friend");
    meta({ collaborators: pending("friend") });
    await attempt(id);
    expect(await states(id)).toEqual({ friend: "pending" });
    meta({ invites: { "id-friend": [[own]] } });
    await attempt(id, 1);
    expect(await states(id)).toEqual({ friend: "accepted" });
    await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
    const again = meta({});
    await attempt(id, 1);
    expect(again).toEqual([]);
    expect(await jobs(id)).toEqual([]);
  });

  it("reads the state first after an unclear answer and takes either spelling of accepted", async () => {
    const id = await publish(["friend"]);
    await channel("friend");
    meta({ invites: { "id-friend": [[own]] }, accept: () => new Response("", { status: 502 }) });
    await attempt(id);
    expect(await states(id)).toEqual({ friend: "pending" });
    const calls = meta({ collaborators: [{ username: "Friend", invite_status: "ACCPETED" }] });
    await attempt(id, 1);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(await states(id)).toEqual({ friend: "accepted" });
  });

  it("keeps the delivery sent, waits for the next interval on a limit and gives up after a day", async () => {
    const id = await publish(["friend"]);
    await channel("friend");
    meta({ invites: { "id-friend": [[own]] }, accept: () => Response.json({ error: { code: 4, message: "Application request limit reached" } }, { status: 400 }) });
    await attempt(id, 3);
    expect(await jobs(id)).toEqual([{ payload: { deliveryId: id, workspaceId: WS, attempt: 4 }, minutes: 180 }]);
    const [row] = await db.select().from(schema.postCollaborators).where(eq(schema.postCollaborators.delivery_id, id));
    expect(row!.last_error).toContain("Application request limit reached");
    await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
    await attempt(id, 6);
    expect(await jobs(id)).toEqual([]);
    expect(await states(id)).toEqual({ friend: "pending" });
    const [delivery] = await db.select().from(schema.deliveries).where(eq(schema.deliveries.id, id));
    expect(delivery!.status).toBe("sent");
  });

  it("makes no call for an author connected through Instagram Login", async () => {
    const id = await publish(["friend"], { login: "instagram" });
    await channel("friend");
    await db.execute(sql.raw("truncate table graphile_worker._private_jobs cascade"));
    const calls = meta({});
    await attempt(id);
    expect(calls).toEqual([]);
    expect(await states(id)).toEqual({ friend: "unknown" });
    expect(await jobs(id)).toEqual([]);
  });

  it("makes no call for a collaborator connected through Instagram Login", async () => {
    const id = await publish(["friend"]);
    await channel("friend", { login: "instagram" });
    const calls = meta({ collaborators: pending("friend") });
    await attempt(id);
    expect(calls.map((c) => c.path)).toEqual(["900/collaborators"]);
    expect(await states(id)).toEqual({ friend: "unknown" });
  });

  it("shows the state with the post in the API", async () => {
    const id = await publish(["friend"]);
    const [row] = await withPostDeliveries([{ delivery_id: id }], WS);
    expect(row!.delivery).toMatchObject({ collaborators: [{ login: "friend", status: "pending", lastError: null }] });
  });
});
