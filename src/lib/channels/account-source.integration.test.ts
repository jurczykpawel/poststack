import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";

const TEST_DB = process.env.TEST_DATABASE_URL;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let svc: typeof import("./account-source");
let MetaTokenError: typeof import("@/lib/platforms/meta-token").MetaTokenError;
let closeQueue: typeof import("@/lib/queue/client").closeQueue;

const WS = "dddddddd-0000-0000-0000-0000000000d1";
const realFetch = globalThis.fetch;

// A master token's Graph responses, parameterized so tests can vary the enumerated accounts.
function mockGraph(opts: {
  debug?: Record<string, unknown>;
  me?: Record<string, unknown>;
  fbPages?: unknown[];
  igPages?: unknown[];
} = {}) {
  const debug = opts.debug ?? { app_id: "111", is_valid: true, type: "USER", expires_at: 0, data_access_expires_at: 0 };
  const me = opts.me ?? { id: "MASTER1", name: "Master Account" };
  const fbPages = opts.fbPages ?? [{ id: "FB1", name: "Page One", access_token: "PT1", picture: { data: { url: "u1" } } }];
  const igPages = opts.igPages ?? [
    { id: "FB1", name: "Page One", access_token: "PT1", instagram_business_account: { id: "IG1", name: "IG One", username: "ig_one", profile_picture_url: "p" } },
  ];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/debug_token")) return Response.json({ data: debug });
    if (url.includes("/subscribed_apps")) return Response.json({ success: true }); // inbound webhook subscribe
    if (url.includes("/me/accounts") && url.includes("instagram_business_account")) return Response.json({ data: igPages });
    if (url.includes("/me/accounts")) return Response.json({ data: fbPages });
    if (url.includes("/me?")) return Response.json(me);
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

beforeAll(async () => {
  if (!TEST_DB) return;
  process.env.DATABASE_URL = TEST_DB;
  process.env.ENCRYPTION_KEY = "0000000000000000000000000000000000000000000000000000000000000001";
  process.env.JWT_SECRET = "test-secret-at-least-32-characters-long";
  process.env.APP_URL = "http://localhost:3000";
  process.env.CRON_SECRET = "test-cron-secret-at-least-32-characters-long";
  process.env.META_APP_ID = "111";
  process.env.META_APP_SECRET = "sec";
  ({ db } = await import("@/lib/db"));
  s = await import("@/db/schema");
  svc = await import("./account-source");
  ({ MetaTokenError } = await import("@/lib/platforms/meta-token"));
  ({ closeQueue } = await import("@/lib/queue/client"));
});

beforeEach(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  await db.insert(s.workspaces).values({ id: WS, name: "AS", slug: `as-${WS}` });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (!TEST_DB) return;
  await db.execute(sql`truncate table graphile_worker._private_jobs cascade`);
  await db.delete(s.workspaces).where(eq(s.workspaces.id, WS));
  if (closeQueue) await closeQueue();
});

async function channelsFor(): Promise<Array<{ platform: string; platform_id: string; source_id: string | null; connection_mode: string }>> {
  return db.query.channels.findMany({
    where: eq(s.channels.workspace_id, WS),
    columns: { platform: true, platform_id: true, source_id: true, connection_mode: true },
  });
}

describe("connectAccountSource (real Postgres)", () => {
  it("stores a system_user master and mints derived FB + IG channels linked to it", async () => {
    if (!TEST_DB) return;
    mockGraph();
    const r = await svc.connectAccountSource(WS, "MASTER_TOKEN");

    expect(r.kind).toBe("system_user");
    expect(r.byPlatform).toEqual({ facebook: 1, instagram: 1 });

    const source = await db.query.accountSources.findFirst({ where: eq(s.accountSources.workspace_id, WS) });
    expect(source?.provider_account_id).toBe("MASTER1");
    expect(source?.kind).toBe("system_user");
    expect(source?.data_access_expires_at).toBeNull(); // system_user → no 90d wall
    expect(source?.last_synced_at).not.toBeNull();
    expect((source?.metadata as { scopes?: string[] }).scopes).toEqual([]);

    const chans = await channelsFor();
    expect(chans).toHaveLength(2);
    for (const c of chans) {
      expect(c.connection_mode).toBe("derived");
      expect(c.source_id).toBe(source?.id);
    }
    expect(chans.map((c) => c.platform).sort()).toEqual(["facebook", "instagram"]);
  });

  it("records the 90-day data-access wall for a long-lived USER master", async () => {
    if (!TEST_DB) return;
    const wall = Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60;
    mockGraph({ debug: { app_id: "111", is_valid: true, type: "USER", expires_at: wall, data_access_expires_at: wall, scopes: ["pages_show_list", "instagram_basic"] } });
    const r = await svc.connectAccountSource(WS, "USER_TOKEN");

    expect(r.kind).toBe("user");
    const source = await db.query.accountSources.findFirst({ where: eq(s.accountSources.workspace_id, WS) });
    expect(source?.data_access_expires_at).not.toBeNull();
    // the wall propagates to the derived channels for the badge/cron
    const chans = await db.query.channels.findMany({ where: eq(s.channels.workspace_id, WS), columns: { data_access_expires_at: true } });
    for (const c of chans) expect(c.data_access_expires_at).not.toBeNull();
  });

  it("rejects a PAGE token (managed connection needs a user/system-user token)", async () => {
    if (!TEST_DB) return;
    mockGraph({ debug: { app_id: "111", is_valid: true, type: "PAGE", profile_id: "FB1" } });
    await expect(svc.connectAccountSource(WS, "PAGE_TOKEN")).rejects.toBeInstanceOf(MetaTokenError);
    expect(await channelsFor()).toHaveLength(0);
  });

  it("is idempotent: re-connecting the same master updates the one source, no duplicate channels", async () => {
    if (!TEST_DB) return;
    mockGraph();
    await svc.connectAccountSource(WS, "MASTER_TOKEN");
    await svc.connectAccountSource(WS, "MASTER_TOKEN");

    const sources = await db.query.accountSources.findMany({ where: eq(s.accountSources.workspace_id, WS) });
    expect(sources).toHaveLength(1);
    expect(await channelsFor()).toHaveLength(2);
  });

  it("UNIFY P2.1: minted channels are FULL dual-capability — publish-token + webhook_secret + subscribed", async () => {
    if (!TEST_DB) return;
    const subscribed: string[] = [];
    const debug = { app_id: "111", is_valid: true, type: "SYSTEM_USER", expires_at: 0, data_access_expires_at: 0 };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/debug_token")) return Response.json({ data: debug });
      if (url.includes("/subscribed_apps")) {
        subscribed.push(url.split("/").slice(-2)[0] ?? ""); // the {pageId}/subscribed_apps id
        return Response.json({ success: true });
      }
      if (url.includes("/me/accounts") && url.includes("instagram_business_account"))
        return Response.json({ data: [{ id: "FB9", name: "P", access_token: "PT9", instagram_business_account: { id: "IG9", username: "ig9" } }] });
      if (url.includes("/me/accounts")) return Response.json({ data: [{ id: "FB9", name: "P", access_token: "PT9" }] });
      if (url.includes("/me?")) return Response.json({ id: "MASTER1", name: "Master" });
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    await svc.connectAccountSource(WS, "MASTER_TOKEN");

    const chans = await db.query.channels.findMany({
      where: eq(s.channels.workspace_id, WS),
      columns: { platform: true, platform_id: true, webhook_secret: true, token_encrypted: true, connection_mode: true, last_error: true },
    });
    expect(chans).toHaveLength(2);
    for (const c of chans) {
      expect(c.connection_mode).toBe("derived");
      expect(c.webhook_secret).toBeTruthy(); // can RECEIVE (inbound identity)
      expect(c.token_encrypted).toBeTruthy(); // can PUBLISH + reply (one token)
      expect(c.last_error).toBeNull(); // subscribe succeeded → not half-connected
    }
    // the underlying Page (FB9) was subscribed — IG inbound rides the same Page subscription
    expect(subscribed).toContain("FB9");
  });

  it("enumerates Pages ACROSS paging.next — a managed connection with > one page isn't truncated", async () => {
    if (!TEST_DB) return;
    // The me/accounts edge returns one Page per response page, linking to paging.next. Without
    // following it, FB2/IG2 (on page 2) would be silently dropped — the bug Task 7 closed.
    // Graph's paging.next preserves the original `fields` query — so the IG cursor still carries the
    // instagram_business_account marker the mock routes on.
    const nextFb = "https://graph.facebook.com/v20.0/me/accounts?fields=id,name,access_token&after=CURSOR";
    const nextIg = "https://graph.facebook.com/v20.0/me/accounts?fields=id,name,access_token,instagram_business_account&after=CURSOR";
    let fbCalls = 0;
    let igCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/debug_token"))
        return Response.json({ data: { app_id: "111", is_valid: true, type: "USER", expires_at: 0, data_access_expires_at: 0 } });
      if (url.includes("/subscribed_apps")) return Response.json({ success: true });
      if (url.includes("/me?")) return Response.json({ id: "MASTER1", name: "Master Account" });
      if (url.includes("/me/accounts") && url.includes("instagram_business_account")) {
        igCalls++;
        return igCalls === 1
          ? Response.json({ data: [{ id: "FB1", name: "P1", access_token: "PT1", instagram_business_account: { id: "IG1", username: "ig1" } }], paging: { next: nextIg } })
          : Response.json({ data: [{ id: "FB2", name: "P2", access_token: "PT2", instagram_business_account: { id: "IG2", username: "ig2" } }] });
      }
      if (url.includes("/me/accounts")) {
        fbCalls++;
        return fbCalls === 1
          ? Response.json({ data: [{ id: "FB1", name: "P1", access_token: "PT1" }], paging: { next: nextFb } })
          : Response.json({ data: [{ id: "FB2", name: "P2", access_token: "PT2" }] });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const r = await svc.connectAccountSource(WS, "MASTER_TOKEN");
    expect(r.byPlatform).toEqual({ facebook: 2, instagram: 2 });
    const fb = (await channelsFor()).filter((c) => c.platform === "facebook").map((c) => c.platform_id).sort();
    expect(fb).toEqual(["FB1", "FB2"]);
    const ig = (await channelsFor()).filter((c) => c.platform === "instagram").map((c) => c.platform_id).sort();
    expect(ig).toEqual(["IG1", "IG2"]);
  });

  it("skips a Page with no access token (one we can't mint) instead of minting a broken channel", async () => {
    if (!TEST_DB) return;
    mockGraph({
      fbPages: [
        { id: "FB1", name: "Mine", access_token: "PT1" },
        { id: "FB2", name: "Not mine — no token", access_token: undefined },
      ],
      igPages: [],
    });
    const r = await svc.connectAccountSource(WS, "MASTER_TOKEN");
    expect(r.byPlatform.facebook).toBe(1);
    const fb = (await channelsFor()).filter((c) => c.platform === "facebook").map((c) => c.platform_id);
    expect(fb).toEqual(["FB1"]);
  });
});

describe("syncAccountSource (real Postgres)", () => {
  it.each(["reconnect", "sync"] as const)("%s preserves removed derived channels and hidden choices", async (action) => {
    if (!TEST_DB) return;
    const { deleteChannel, listChannels, setChannelHidden } = await import("./service");
    mockGraph();
    const { sourceId } = await svc.connectAccountSource(WS, "MASTER_TOKEN");
    const before = await db.query.channels.findMany({ where: eq(s.channels.workspace_id, WS) });
    const ig = before.find((c) => c.platform === "instagram")!;
    await setChannelHidden(WS, ig.id, true);
    const hidden = await listChannels({ workspaceId: WS, showHidden: true });
    for (const c of before) await deleteChannel(WS, c.id);
    expect((await listChannels({ workspaceId: WS })).items).toHaveLength(0);
    expect((await listChannels({ workspaceId: WS, showHidden: true })).items).toHaveLength(0);

    mockGraph();
    const result = action === "sync" ? await svc.syncAccountSource(sourceId) : await svc.connectAccountSource(WS, "MASTER_TOKEN");
    expect(result).toMatchObject({ connected: 0, byPlatform: { facebook: 0, instagram: 0 } });
    expect(subscriptions()).toEqual([]);

    const after = await db.query.channels.findMany({ where: eq(s.channels.workspace_id, WS) });
    expect(after.map((c) => c.id).sort()).toEqual(before.map((c) => c.id).sort());
    for (const c of after) {
      expect(c.status).toBe("disabled");
      expect(c.deleted_at).toBeInstanceOf(Date);
      expect(c.token_encrypted).toBe("");
      expect(c.source_id).toBe(sourceId);
      expect(c.connection_mode).toBe("derived");
    }
    expect((await listChannels({ workspaceId: WS })).items).toHaveLength(0);
    expect((await listChannels({ workspaceId: WS, showHidden: true })).items).toHaveLength(0);
    expect(after.find(c => c.id === ig.id)!.hidden_at).toEqual(hidden.items[0].hidden_at);
  });

  it("re-enumerates and mints a newly-added page on the next sync", async () => {
    if (!TEST_DB) return;
    mockGraph();
    const { sourceId } = await svc.connectAccountSource(WS, "MASTER_TOKEN");
    expect(await channelsFor()).toHaveLength(2);

    // A second FB page appears under the same master.
    mockGraph({
      fbPages: [
        { id: "FB1", name: "Page One", access_token: "PT1" },
        { id: "FB2", name: "Page Two", access_token: "PT2" },
      ],
    });
    const r = await svc.syncAccountSource(sourceId);
    expect(r.byPlatform.facebook).toBe(2);

    const fb = (await channelsFor()).filter((c) => c.platform === "facebook").map((c) => c.platform_id).sort();
    expect(fb).toEqual(["FB1", "FB2"]);
  });

  it("bumps last_synced_at and clears prior error on a successful sync", async () => {
    if (!TEST_DB) return;
    mockGraph();
    const { sourceId } = await svc.connectAccountSource(WS, "MASTER_TOKEN");
    await db.update(s.accountSources).set({ last_error: "old failure", last_synced_at: null }).where(eq(s.accountSources.id, sourceId));

    await svc.syncAccountSource(sourceId);
    const source = await db.query.accountSources.findFirst({ where: eq(s.accountSources.id, sourceId) });
    expect(source?.last_error).toBeNull();
    expect(source?.last_synced_at).not.toBeNull();
  });

  it("no-ops on a disabled source", async () => {
    if (!TEST_DB) return;
    mockGraph();
    const { sourceId } = await svc.connectAccountSource(WS, "MASTER_TOKEN");
    await db.update(s.accountSources).set({ status: "disabled" }).where(eq(s.accountSources.id, sourceId));
    const r = await svc.syncAccountSource(sourceId);
    expect(r.connected).toBe(0);
  });
});

describe("markSourceNeedsReauth — cascade + one-click reconnect recovery", () => {
  it("cascades needs_reauth to active derived children", async () => {
    if (!TEST_DB) return;
    mockGraph();
    const { sourceId } = await svc.connectAccountSource(WS, "MASTER_TOKEN");

    await svc.markSourceNeedsReauth(sourceId, "token revoked");

    const source = await db.query.accountSources.findFirst({ where: eq(s.accountSources.id, sourceId) });
    expect(source?.status).toBe("needs_reauth");
    const chans = await db.query.channels.findMany({ where: eq(s.channels.source_id, sourceId), columns: { status: true } });
    expect(chans).toHaveLength(2);
    for (const c of chans) expect(c.status).toBe("needs_reauth");
  });

  it("reconnecting the master recovers the source AND all children in one shot", async () => {
    if (!TEST_DB) return;
    mockGraph();
    const { sourceId } = await svc.connectAccountSource(WS, "MASTER_TOKEN");
    await svc.markSourceNeedsReauth(sourceId, "token revoked");

    // Operator pastes a fresh token for the same account → one reconnect.
    mockGraph();
    await svc.connectAccountSource(WS, "FRESH_TOKEN");

    const source = await db.query.accountSources.findFirst({ where: eq(s.accountSources.id, sourceId) });
    expect(source?.status).toBe("active");
    expect(source?.needs_reauth_reason).toBeNull();
    const chans = await db.query.channels.findMany({ where: eq(s.channels.source_id, sourceId), columns: { status: true } });
    for (const c of chans) expect(c.status).toBe("active");
  });
});

describe("sweepAccountSources (real Postgres)", () => {
  it("syncs healthy sources and marks a source whose master went invalid as needs_reauth", async () => {
    if (!TEST_DB) return;
    mockGraph();
    const { sourceId } = await svc.connectAccountSource(WS, "MASTER_TOKEN");

    // Master token is now revoked → debug_token reports invalid → sync throws → sweep flags it.
    mockGraph({ debug: { app_id: "111", is_valid: false } });
    const r = await svc.sweepAccountSources();
    expect(r.failed).toBe(1);

    const source = await db.query.accountSources.findFirst({ where: eq(s.accountSources.id, sourceId) });
    expect(source?.status).toBe("needs_reauth");
    expect(source?.needs_reauth_reason).toBeTruthy();
  });
});

it("refreshes the Facebook video carousel state on managed connect, sync and reconnect", async () => {
  const fixture = (await import("@/lib/providers/__fixtures__/facebook-video-carousel.json")).default;
  const page = { id: fixture.debugWithAds.profile_id, name: "Video Page", access_token: "PAGE_TOKEN", tasks: ["ADVERTISE"] };
  const debug = { ...fixture.debugWithAds, type: "SYSTEM_USER" };
  const state = async () => (await db.query.channels.findFirst({ where: eq(s.channels.workspace_id, WS), columns: { video_carousel: true } }))!.video_carousel;
  mockGraph({ debug, fbPages: [page], igPages: [] });
  const connected = await svc.connectAccountSource(WS, "MASTER_TOKEN");
  expect(await state()).toBe("available");
  mockGraph({ debug, fbPages: [{ ...page, tasks: ["CREATE_CONTENT"] }], igPages: [] });
  await svc.syncAccountSource(connected.sourceId);
  expect(await state()).toBe("unavailable");
  mockGraph({ debug, fbPages: [{ ...page, tasks: undefined }], igPages: [] });
  await svc.connectAccountSource(WS, "MASTER_TOKEN");
  expect(await state()).toBe("unknown");
});

function subscriptions() {
  return vi.mocked(globalThis.fetch).mock.calls.flatMap(([input]) =>
    String(input).match(/\/([^/]+)\/subscribed_apps/)?.slice(1) ?? []);
}

describe("managed accounts shared across workspaces", () => {
  const other = "dddddddd-0000-0000-0000-0000000000d2";
  const pages = (...ids: string[]) => ({ igPages: [], fbPages: ids.map(id => ({ id, name: id, access_token: "PT" })) });
  const source = () => db.query.accountSources.findFirst({ where: eq(s.accountSources.workspace_id, WS) });
  const owner = () => db.query.channels.findFirst({ where: eq(s.channels.workspace_id, other) });

  beforeEach(async () => {
    await db.insert(s.workspaces).values({ id: other, name: "Other", slug: other });
    const { upsertChannels } = await import("./upsert");
    await upsertChannels(other, "facebook", [{ platformId: "FB1", displayName: "X", tokens: { access_token: "original" } }]);
  });

  afterEach(async () => {
    await db.delete(s.workspaces).where(eq(s.workspaces.id, other));
  });

  it.each(["connect", "sweep"])("%s keeps available Pages active", async action => {
    const before = await owner();
    if (action === "sweep") {
      mockGraph(pages("Y"));
      await svc.connectAccountSource(WS, "MASTER");
    }
    mockGraph(pages("FB1", "Y", "Z"));
    if (action === "sweep") expect(await svc.sweepAccountSources()).toMatchObject({ failed: 0 });
    else expect(await svc.connectAccountSource(WS, "MASTER")).toMatchObject({ connected: 2, byPlatform: { facebook: 2, instagram: 0 } });
    expect(subscriptions().sort()).toEqual(["Y", "Z"]);
    expect(await owner()).toEqual(before);
    expect((await source())?.status).toBe("active");
    const rows = await db.query.channels.findMany({ where: eq(s.channels.workspace_id, WS) });
    expect(rows.map(c => [c.platform_id, c.status]).sort()).toEqual([["Y", "active"], ["Z", "active"]]);
  });

  it("subscribes the available Instagram account via its taken Page", async () => {
    mockGraph();
    expect(await svc.connectAccountSource(WS, "MASTER")).toMatchObject({ connected: 1, byPlatform: { facebook: 0, instagram: 1 } });
    expect(subscriptions()).toEqual(["FB1"]);
  });

  it("rejects fully taken connects before writing the source and still allows sync", async () => {
    mockGraph(pages("FB1"));
    await expect(svc.connectAccountSource(WS, "NEW")).rejects.toBeInstanceOf(MetaTokenError);
    expect(await source()).toBeUndefined();
    mockGraph(pages("Y"));
    const { sourceId } = await svc.connectAccountSource(WS, "OLD");
    mockGraph(pages("FB1"));
    expect((await svc.syncAccountSource(sourceId)).connected).toBe(0);
    expect((await source())?.status).toBe("active");
    await svc.markSourceNeedsReauth(sourceId, "expired");
    const before = await source();
    await expect(svc.connectAccountSource(WS, "NEW")).rejects.toBeInstanceOf(MetaTokenError);
    expect(await source()).toEqual(before);
    expect(subscriptions()).toEqual([]);
  });
});

it.each(["paused", "disabled"] as const)("sync and source reconnect refresh a %s Page without releasing it", async status => {
  if (!TEST_DB) return;
  const { decryptTokens } = await import("@/lib/crypto");
  mockGraph({ igPages: [] });
  const { sourceId } = await svc.connectAccountSource(WS, "MASTER_TOKEN");
  await db.update(s.channels).set({ status }).where(eq(s.channels.workspace_id, WS));
  const created = () => db.query.events.findMany({ where: and(eq(s.events.workspace_id, WS), eq(s.events.type, "channel.created")) });
  const before = (await created()).length;
  for (const action of ["sync", "reconnect"]) {
    mockGraph({ igPages: [], fbPages: [{ id: "FB1", name: "Updated", access_token: action }] });
    const result = action === "sync" ? await svc.syncAccountSource(sourceId) : await svc.connectAccountSource(WS, "MASTER_TOKEN");
    expect(result.connected).toBe(1);
    const page = await db.query.channels.findFirst({ where: eq(s.channels.workspace_id, WS) });
    expect(page?.status).toBe(status);
    expect(decryptTokens(page!.token_encrypted, [`ws:${WS}`, "channels.token_encrypted", "facebook", "FB1"]).access_token).toBe(action);
    expect((await db.execute(sql`select 1 from graphile_worker.jobs where task_identifier in ('drain-channel', 'resume-channel-enrollments')`)).rows).toHaveLength(0);
  }
  expect(await created()).toHaveLength(before);
});

it("source sync preserves disabled Instagram messaging credentials", async () => {
  if (!TEST_DB) return;
  const { decryptTokens } = await import("@/lib/crypto");
  const { upsertChannels } = await import("./upsert");
  mockGraph();
  const { sourceId } = await svc.connectAccountSource(WS, "MASTER_TOKEN");
  const expiresAt = new Date(2000000000000);
  await upsertChannels(WS, "instagram", [{ platformId: "IG1", displayName: "IG", tokens: { access_token: "" } }],
    { augmentMessagingToken: { token: "dm", expiresAt } });
  const where = and(eq(s.channels.workspace_id, WS), eq(s.channels.platform, "instagram"));
  await db.update(s.channels).set({ status: "disabled" }).where(where);
  expect((await svc.syncAccountSource(sourceId)).connected).toBe(2);
  const ig = await db.query.channels.findFirst({ where });
  expect(ig).toMatchObject({ status: "disabled", messaging_token_expires_at: expiresAt });
  expect(decryptTokens(ig!.token_encrypted, [`ws:${WS}`, "channels.token_encrypted", "instagram", "IG1"]))
    .toMatchObject({ messaging_token: "dm", messaging_token_expires_at: 2000000000 });
});
