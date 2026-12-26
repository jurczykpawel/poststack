import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import type { InsightMetric, InsightObservation, InsightsConnector } from "@/lib/insights/types";

// A second platform's connector proves the screen is generic: its catalog drives cards and labels.
const fake = vi.hoisted(() => {
  const catalog: InsightMetric[] = [{
    key: "watch_time", label: "Watch time", level: "account", unit: "milliseconds", period: "day", grain: "day",
    aggregation: "sum", additive: true, definitionVersion: "test-watch-time-v1", coverageBasis: "provider_end_time", cardOrder: 1, chartable: true,
  }];
  return { catalog, access: vi.fn(), fetch: vi.fn(), consentTransport: vi.fn(async () => null) };
});
vi.mock("@/lib/insights/catalog", async (original) => {
  const actual = await original<typeof import("@/lib/insights/catalog")>();
  const connector: InsightsConnector = { source: "test_video", catalog: () => fake.catalog, access: fake.access, fetch: fake.fetch, consentTransport: fake.consentTransport };
  return { ...actual, getInsightsConnector: (platform: Parameters<typeof actual.getInsightsConnector>[0]) => platform === "tiktok" ? connector : actual.getInsightsConnector(platform) };
});

const WS = randomUUID(), OTHER_WS = randomUUID(), BARE_WS = randomUUID(), USER = randomUUID(), BARE_USER = randomUUID();
const IG = randomUUID(), YT = randomUUID(), TG = randomUUID(), FOREIGN = randomUUID(), BARE_TG = randomUUID();
const LA = "America/Los_Angeles";
const DAY = 86400000;
let db: typeof import("@/lib/db").db;
let s: typeof import("@/db/schema");
let app: ReturnType<typeof import("@/server/app").buildApp>;
let service: typeof import("@/lib/insights/service");
let gate: typeof import("@/lib/license/gate");
let licenseInstance: typeof import("@/lib/license/__fixtures__/license-instance").licenseInstance;
let cookie: string, bareCookie: string;
let revision: string;
let fetchSpy: ReturnType<typeof vi.fn>;

/** Provider calendar day `offset` days from today in `zone`, as YYYY-MM-DD. */
function day(offset: number, zone = LA): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return new Date(Date.parse(`${today}T00:00:00Z`) + offset * DAY).toISOString().slice(0, 10);
}
/** Instant at which a provider day starts in `zone`. */
function dayStart(d: string, zone = LA): string {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const offset = (t: number) => {
    const p = Object.fromEntries(fmt.formatToParts(t).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
  };
  const midnight = Date.parse(`${d}T00:00:00Z`);
  return new Date(midnight - offset(midnight - offset(midnight))).toISOString();
}

function observation(d: string, value: string, overrides: Partial<InsightObservation> = {}, zone = LA): InsightObservation {
  const next = new Date(Date.parse(`${d}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
  return {
    platform: "instagram", metricKey: "reach", level: "account", subjectKey: "ig-account", grain: "day", period: "day", metricType: "time_series",
    windowStart: dayStart(d, zone), windowEnd: dayStart(next, zone), snapshotDay: d, providerDay: d, fetchedAt: new Date(Date.now() - 3600000).toISOString(),
    boundaryBasis: "provider_end_time", value, state: "available", dimensions: {}, queryParams: {}, transport: "facebook", apiVersion: "v26.0",
    definitionVersion: "instagram-reach-v1", coverageBasis: "provider_end_time", ...overrides,
  };
}

const usage = { percent: null, regainAfterSeconds: null };
const page = async (path: string, headers: Record<string, string> = {}, who = cookie) => {
  const res = await app.request(path, { headers: { cookie: who, ...headers } });
  return { status: res.status, text: await res.text(), headers: res.headers };
};
const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(form).toString() });
const graphCalls = () => fetchSpy.mock.calls.filter(([url]) => /graph\.(facebook|instagram)\.com/.test(String(url)));
const connection = (channelId: string, set: Partial<typeof import("@/db/schema").insightConnections.$inferInsert>) =>
  db.update(s.insightConnections).set(set).where(and(eq(s.insightConnections.workspace_id, WS), eq(s.insightConnections.channel_id, channelId)));

async function connect(channelId: string, transport: string, rev: string) {
  await service.setCollectionMode({ workspaceId: WS, channelId }, "on");
  await connection(channelId, { transport, credential_revision: rev });
}

beforeAll(async () => {
  Object.assign(process.env, {
    DATABASE_URL: process.env.TEST_DATABASE_URL, JWT_SECRET: "insights-ui-test-secret-at-least-32-chars",
    ENCRYPTION_KEY: "insights-ui-encryption-at-least-32-chars", CRON_SECRET: "insights-ui-cron-secret-at-least-32-chars", APP_URL: "http://localhost:3000",
  });
  ({ db } = await import("@/lib/db")); s = await import("@/db/schema");
  service = await import("@/lib/insights/service");
  gate = await import("@/lib/license/gate");
  ({ licenseInstance } = await import("@/lib/license/__fixtures__/license-instance"));
  const { encryptTokens } = await import("@/lib/crypto");
  const { signSession } = await import("@/lib/auth");
  revision = (await import("@/lib/insights/credentials")).insightCredentialRevision("facebook", "test-user-token");
  cookie = `session=${await signSession(USER, WS)}`;
  bareCookie = `session=${await signSession(BARE_USER, BARE_WS)}`;
  app = (await import("@/server/app")).buildApp();
  await db.insert(s.workspaces).values([{ id: WS, name: "Insights UI", slug: WS }, { id: OTHER_WS, name: "Other", slug: OTHER_WS }, { id: BARE_WS, name: "Bare", slug: BARE_WS }]);
  await db.insert(s.users).values([{ id: USER, email: `${USER}@example.com`, password_hash: "unused" }, { id: BARE_USER, email: `${BARE_USER}@example.com`, password_hash: "unused" }]);
  await db.insert(s.workspaceMembers).values([{ workspace_id: WS, user_id: USER, role: "owner" }, { workspace_id: BARE_WS, user_id: BARE_USER, role: "owner" }]);
  await db.insert(s.brands).values([{ workspace_id: WS, key: "alpha", name: "Alpha" }, { workspace_id: WS, key: "beta", name: "Beta" }]);
  const tokens = encryptTokens({ access_token: "test-page-token", user_access_token: "test-user-token" });
  // One insert shares created_at; IG is made older so "first channel" does not depend on random ids.
  await db.insert(s.channels).values([
    { id: IG, workspace_id: WS, platform: "instagram", platform_id: "ig-account", display_name: "IG Account", brand_key: "alpha", token_encrypted: tokens, webhook_secret: "unused", created_at: new Date(Date.now() - 60000) },
    { id: YT, workspace_id: WS, platform: "tiktok", platform_id: "yt-account", display_name: "Video Account", brand_key: "beta", token_encrypted: tokens, webhook_secret: "unused" },
    { id: TG, workspace_id: WS, platform: "telegram", platform_id: "tg-account", display_name: "Chat Account", token_encrypted: tokens, webhook_secret: "unused" },
    { id: FOREIGN, workspace_id: OTHER_WS, platform: "instagram", platform_id: "foreign-account", display_name: "Foreign Account", token_encrypted: tokens, webhook_secret: "unused" },
    { id: BARE_TG, workspace_id: BARE_WS, platform: "telegram", platform_id: "bare-tg", display_name: "Bare Chat", token_encrypted: tokens, webhook_secret: "unused" },
  ]);
  await licenseInstance("pro");
});
beforeEach(async () => {
  for (const table of [s.insightObservations, s.insightPosts, s.insightConnections]) await db.delete(table).where(eq(table.workspace_id, WS));
  await db.execute(sql`select graphile_worker.remove_job(key) from graphile_worker._private_jobs where payload->>'workspaceId' = ${WS}`);
  await db.update(s.channels).set({ status: "active" }).where(eq(s.channels.workspace_id, WS));
  fetchSpy = vi.fn(async () => new Response("unavailable", { status: 503 }));
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(async () => {
  vi.unstubAllGlobals(); vi.clearAllMocks();
  if (!(await gate.hasFeature("insights"))) await licenseInstance("pro");
});
afterAll(async () => {
  await db.execute(sql`select graphile_worker.remove_job(key) from graphile_worker._private_jobs where payload->>'workspaceId' = ${WS}`);
  for (const id of [WS, OTHER_WS, BARE_WS]) await db.delete(s.workspaces).where(eq(s.workspaces.id, id));
  for (const id of [USER, BARE_USER]) await db.delete(s.users).where(eq(s.users.id, id));
});

describe("insights page selection and URL state", () => {
  it("lists channels with the capability on any platform and selects the first by default", async () => {
    const { status, text } = await page("/insights");
    expect(status).toBe(200);
    expect(text).toContain(`value="${IG}"`);
    expect(text).toContain(`value="${YT}"`);
    expect(text).not.toContain(`value="${TG}"`);
    expect(text).toMatch(new RegExp(`<option value="${IG}" selected`));
    expect(graphCalls()).toEqual([]);
  });

  it("does not replace a channel from another workspace with the first one", async () => {
    const { status, text } = await page(`/insights?channel=${FOREIGN}`);
    expect(status).toBe(200);
    expect(text).toContain("This channel is not available");
    expect(text).not.toContain("Foreign Account");
    expect(text).not.toMatch(/<option value="[^"]+" selected/);
    expect(text).not.toContain("ins-card");
  });

  it("filters the channel list by brand without summing accounts", async () => {
    const { text } = await page("/insights?brand=beta");
    expect(text).not.toContain(`value="${IG}"`);
    expect(text).toMatch(new RegExp(`<option value="${YT}" selected`));
  });

  it("keeps brand, channel, range and metric in links, forms and htmx history", async () => {
    await connect(YT, "test", "test-revision");
    await connection(YT, { access_state: "ready", reason: "none" });
    const full = await page(`/insights?brand=beta&channel=${YT}&range=30&metric=watch_time`);
    expect(full.text).toContain("<html");
    expect(full.text).toContain('hx-push-url="true"');
    expect(full.text).toMatch(/name="range" value="30"[^>]*aria-pressed="true"/);
    expect(full.text).toMatch(/name="range" value="7"[^>]*aria-pressed="false"/);
    expect(full.text).toMatch(/name="metric" value="watch_time"[^>]*aria-pressed="true"/);
    expect(full.text).toContain('<input type="hidden" name="brand" value="beta"');
    const fragment = await page(`/insights?brand=beta&channel=${YT}&range=30&metric=watch_time`, { "HX-Request": "true" });
    expect(fragment.text).not.toContain("<html");
    expect(fragment.text).toContain('id="insights-root"');
    expect(fragment.text).toMatch(/name="range" value="30"[^>]*aria-pressed="true"/);
    const restore = await page(`/insights?channel=${YT}&range=30`, { "HX-Request": "true", "HX-History-Restore-Request": "true" });
    expect(restore.text).toContain("<html");
  });
});

describe("insights cards and chart", () => {
  it("renders another platform's catalog, including a stored true zero, without Instagram copy", async () => {
    await connect(YT, "test", "test-revision");
    await service.storeInsightBatch({ workspaceId: WS, channelId: YT }, "test-revision", { usage, observations: [-7, -6, -5, -4, -3, -2, -1].map((offset) =>
      observation(day(offset, "UTC"), "0", { platform: "tiktok", metricKey: "watch_time", subjectKey: "yt-account", transport: "test", apiVersion: "test-v1", definitionVersion: "test-watch-time-v1" }, "UTC")) });
    const { text } = await page(`/insights?brand=beta&channel=${YT}`);
    expect(text).toContain("Watch time");
    expect(text).toMatch(/class="ins-card-v">0 ms</);
    expect(text).not.toContain("Reach");
    expect(text).not.toContain("Instagram");
    expect(text).not.toContain("NaN");
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it("never shows a summed reach total; daily values stay in the chart and table", async () => {
    await connect(IG, "facebook", revision);
    await service.storeInsightBatch({ workspaceId: WS, channelId: IG }, revision, { usage, observations: [observation(day(-5), "5"), observation(day(-4), "7")] });
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toMatch(/class="ins-card-v">—</);
    expect(text).toContain("Total not available for unique metrics");
    expect(text).toContain("Dates follow Instagram");
    expect(text).not.toMatch(/class="ins-card-v">12</);
    expect(text).toMatch(new RegExp(`<th scope="row">${day(-5)}[^<]*</th><td>5</td>`));
    expect(text).toMatch(new RegExp(`<th scope="row">${day(-4)}[^<]*</th><td>7</td>`));
    expect(text).toContain("Some days have no data yet");
    // Inactive catalog entries are named, never rendered as cards with an invented zero.
    expect(text).toContain("Not collected for this channel yet");
    expect(text.match(/class="ins-card[ "]/g)).toHaveLength(1);
    expect(graphCalls()).toEqual([]);
  });
});

describe("insights states", () => {
  it("offers to turn collection on, naming only account metrics", async () => {
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("Turn on Insights for IG Account");
    expect(text).toContain('action="/insights/collection"');
    expect(text).not.toContain('action="/insights/consent"');
    expect(text).not.toMatch(/demograph|audience|posts statistics/i);
  });

  it("shows first sync while access is checked", async () => {
    await service.setCollectionMode({ workspaceId: WS, channelId: IG }, "on");
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("Collecting the first data");
  });

  describe("first collection waiting for the next attempt", () => {
    const YOUTUBE = randomUUID();
    beforeAll(async () => {
      const { encryptTokens } = await import("@/lib/crypto");
      await db.insert(s.channels).values({ id: YOUTUBE, workspace_id: WS, platform: "youtube", platform_id: "real-yt", display_name: "Studio",
        token_encrypted: encryptTokens({ access_token: "test-youtube-access", refresh_token: "test-youtube-refresh" }), webhook_secret: "unused" });
    });
    afterAll(async () => { await db.delete(s.channels).where(eq(s.channels.id, YOUTUBE)); });

    const waiting = async (channelId: string, reason: "rate_limited" | "provider_unavailable", minutes: number) => {
      await service.setCollectionMode({ workspaceId: WS, channelId }, "on");
      const next = new Date(Date.now() + minutes * 60000);
      // The last attempt is older than the 15 minutes after which a silent first sync counts as delayed.
      await connection(channelId, { reason, backoff_until: next, last_attempt_at: minutes > 0 ? new Date(Date.now() - 20 * 60000) : null });
      return next;
    };

    it.each([
      ["Instagram", IG, "rate_limited", "A request limit has been reached."],
      ["YouTube", YOUTUBE, "rate_limited", "A request limit has been reached."],
      ["Instagram", IG, "provider_unavailable", "The platform did not answer the last request."],
      ["YouTube", YOUTUBE, "provider_unavailable", "The platform did not answer the last request."],
    ] as const)("tells the time and the reason on %s (%#)", async (_name, channelId, reason, sentence) => {
      const next = await waiting(channelId, reason, 300);
      for (const view of ["", "posts"]) {
        const { text } = await page(`/insights?channel=${channelId}&view=${view}`);
        expect(text).toContain("Collecting the first data");
        expect(text).toContain(`${sentence} Next attempt: <time datetime="${next.toISOString()}"`);
        expect(text).not.toContain("few minutes");
        expect(text).not.toContain("Collection looks delayed");
      }
    });

    it.each([["Instagram", IG], ["YouTube", YOUTUBE]])("keeps the usual card on %s once the time has passed", async (_name, channelId) => {
      await waiting(channelId, "rate_limited", -1);
      const { text } = await page(`/insights?channel=${channelId}`);
      expect(text).toContain("This usually takes a few minutes.");
      expect(text).not.toContain("Next attempt");
    });
  });

  it("asks for additional access with a consent action when a permission is missing or was declined", async () => {
    await connect(IG, "facebook", revision);
    await connection(IG, { access_state: "missing_permission", reason: "permission_required" });
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("Insights needs additional access");
    expect(text).toContain('action="/insights/consent"');
    expect(text).toContain("Publishing and Inbox keep working");
    expect(text).toContain("data you already collected stays");
  });

  it("asks to sign in again when the Insights login is no longer valid", async () => {
    await connect(IG, "facebook", revision);
    await connection(IG, { access_state: "needs_reauth", reason: "token_required" });
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("Sign in again to keep collecting");
    expect(text).toContain('action="/insights/consent"');
  });

  it("explains an account type without statistics", async () => {
    await connect(IG, "facebook", revision);
    await connection(IG, { access_state: "unsupported", reason: "permission_required" });
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("does not provide account statistics");
  });

  it("offers supported channels for a Facebook link", async () => {
    // TikTok is listed because this file gives it a connector.
    const hint = "Statistics are available for Instagram, TikTok, and YouTube.";
    expect((await page("/insights?brand=alpha")).text).not.toContain(hint);
    const id = randomUUID();
    await db.insert(s.channels).values({ id, workspace_id: WS, platform: "facebook", platform_id: id, display_name: "Page", token_encrypted: (await import("@/lib/crypto")).encryptTokens({ access_token: "test-page" }), webhook_secret: "unused" });
    expect((await page("/insights")).text).toContain(hint);
    const { text } = await page(`/insights?channel=${id}`);
    expect(text).toContain("Insights are unavailable for Facebook");
    expect(text).toContain(`value="${IG}"`);
    expect(text).not.toContain(`value="${id}"`);
  });

  it.each(["paused", "disabled"] as const)("explains a %s channel", async (status) => {
    await connect(IG, "facebook", revision);
    await db.update(s.channels).set({ status }).where(and(eq(s.channels.workspace_id, WS), eq(s.channels.id, IG)));
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("Channel is paused");
    expect(text).toContain(`href="/channels/${IG}"`);
  });

  it("keeps the last data with the next attempt while the platform limits requests", async () => {
    await connect(IG, "facebook", revision);
    await service.storeInsightBatch({ workspaceId: WS, channelId: IG }, revision, { usage, observations: [observation(day(-3), "9")] });
    const next = new Date(Date.now() + 3600000);
    await connection(IG, { backoff_until: next, reason: "rate_limited" });
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("A request limit has been reached. Next attempt: <time");
    expect(text).toContain(`datetime="${next.toISOString()}"`);
    expect(text).toMatch(new RegExp(`<th scope="row">${day(-3)}[^<]*</th><td>9</td>`));
  });

  it("flags a delayed worker after 48 hours without a successful sync", async () => {
    await connect(IG, "facebook", revision);
    await service.storeInsightBatch({ workspaceId: WS, channelId: IG }, revision, { usage, observations: [observation(day(-5), "4", { fetchedAt: new Date(Date.now() - 3 * DAY).toISOString() })] });
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("Collection looks delayed");
    expect(text).toContain("worker");
  });

  it("flags a first sync without progress for more than 15 minutes", async () => {
    await service.setCollectionMode({ workspaceId: WS, channelId: IG }, "on");
    await connection(IG, { last_attempt_at: new Date(Date.now() - 20 * 60000) });
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("Collection looks delayed");
  });

  it("shows an empty period for a connected channel without data in range", async () => {
    await connect(IG, "facebook", revision);
    await service.storeInsightBatch({ workspaceId: WS, channelId: IG }, revision, { usage, observations: [observation(day(-60), "4")] });
    const { text } = await page(`/insights?channel=${IG}`);
    expect(text).toContain("No data for this period yet");
  });

  it("points a workspace without a supported channel to Channels", async () => {
    const { text } = await page("/insights", {}, bareCookie);
    expect(text).toContain("Connect a channel that provides Insights");
    expect(text).toContain('href="/channels"');
    expect(text).not.toContain(`value="${BARE_TG}"`);
  });

  it("locks the page on FREE without inviting consent", async () => {
    await gate.clearLicense();
    const { status, text } = await page(`/insights?channel=${IG}`);
    expect(status).toBe(200);
    expect(text).toMatch(/<h1>Insights <span class="badge">PRO<\/span><\/h1>/);
    expect(text).toContain("Upgrade to PRO");
    expect(text).not.toContain("/insights/consent");
    expect(text).not.toContain("/insights/collection");
  });
});

describe("insights mutations", () => {
  it("turns collection on through the shared API handler, for htmx and plain forms", async () => {
    const htmx = await post("/insights/collection", { channel: IG, mode: "on", range: "7" }, { "HX-Request": "true" });
    expect(htmx.status).toBe(200);
    expect(await htmx.text()).toContain("Collecting the first data");
    expect((await service.getInsightStatus({ workspaceId: WS, channelId: IG })).collectionMode).toBe("on");
    const plain = await post("/insights/collection", { channel: IG, mode: "off" });
    expect(plain.status).toBe(303);
    expect(plain.headers.get("location")).toBe(`/insights?channel=${IG}&range=7`);
    expect((await service.getInsightStatus({ workspaceId: WS, channelId: IG })).collectionMode).toBe("off");
  });

  it("refresh queues once, polls the local status, then reports the next allowed time", async () => {
    await connect(IG, "facebook", revision);
    await connection(IG, { access_state: "ready", reason: "none" });
    const first = await post("/insights/refresh", { channel: IG }, { "HX-Request": "true" });
    expect(first.status).toBe(200);
    const queued = await first.text();
    expect(queued).toContain("hx-get=\"/insights/status?");
    expect(queued).toContain('hx-trigger="load delay:5s"');
    const second = await post("/insights/refresh", { channel: IG }, { "HX-Request": "true" });
    expect(second.status).toBe(200);
    const later = await second.text();
    expect(later).toContain("Next refresh available");
    expect(later).toMatch(/datetime="\d{4}-\d{2}-\d{2}T/);
    expect(graphCalls()).toEqual([]);
  });

  it("stops polling after 12 attempts with a lasting message", async () => {
    await connect(IG, "facebook", revision);
    const polling = await page(`/insights/status?channel=${IG}&n=3&since=`);
    expect(polling.text).toContain("n=4");
    expect(polling.text).toContain('hx-trigger="load delay:5s"');
    const done = await page(`/insights/status?channel=${IG}&n=12&since=`);
    expect(done.text).not.toContain("hx-trigger");
    expect(done.text).toContain("Still collecting");
  });

  it("shows the Insights status and link on the channel detail page", async () => {
    await connect(IG, "facebook", revision);
    await connection(IG, { access_state: "missing_permission", reason: "permission_required" });
    const { text } = await page(`/channels/${IG}`);
    expect(text).toContain("Additional access required");
    expect(text).toContain(`href="/insights?channel=${IG}"`);
    expect(text).toContain('action="/insights/consent"');
    const telegram = await page(`/channels/${TG}`);
    expect(telegram.text).not.toContain("ins-channel-panel");
  });
});

describe("insights posts tab", () => {
  const ref = { workspaceId: WS, channelId: IG };
  /** `id` doubles as the publish day of September 2026, so newest first is the highest id. */
  async function seedPosts(entries: Array<{ id: number; caption?: string | null; views?: string }>) {
    await connect(IG, "facebook", revision);
    await connection(IG, { access_state: "ready", reason: "none", last_success_at: new Date() });
    const posts = entries.map(({ id, caption }) => ({ subjectKey: `p${id}`, kind: "reel" as const, publishedAt: new Date(Date.UTC(2026, 8, 1, 0, id)).toISOString(),
      caption: caption === undefined ? `caption ${id}.` : caption, permalink: `https://www.instagram.com/p/p${id}/` }));
    const observations = entries.filter((e) => e.views !== undefined).map((e) => observation(day(-1), e.views!, {
      level: "post", subjectKey: `p${e.id}`, metricKey: "views", grain: "snapshot", period: "lifetime", metricType: "media_lifetime",
      definitionVersion: "instagram-media-v1", providerDay: null, fetchedAt: "2026-09-20T12:00:00.000Z",
    }));
    await service.storeInsightBatch(ref, revision, { usage, posts, observations });
  }
  const tab = (query = "", headers: Record<string, string> = {}) => page(`/insights?channel=${IG}&view=posts${query}`, headers);
  const captions = (text: string) => [...text.matchAll(/caption (\d+)\./g)].map((m) => Number(m[1]));
  const cell = (label: string, value: string) => new RegExp(`data-label="${label}">${value}</td>`);

  it("keeps Instagram post views during channel sign-in", async () => {
    await seedPosts([{ id: 1, views: "31" }]);
    await db.update(s.channels).set({ status: "needs_reauth" }).where(and(eq(s.channels.workspace_id, WS), eq(s.channels.id, IG)));
    const { text } = await tab();
    expect(text).toContain("Sign in again");
    expect(text).toMatch(cell("Views", "31"));
  });

  it("offers the tab next to the account screen, which stays the default", async () => {
    await seedPosts([{ id: 1, views: "3" }]);
    const account = await page(`/insights?channel=${IG}&range=30`);
    expect(account.text).toContain("view=posts");
    expect(account.text).toContain("ins-cards");
    expect(account.text).not.toContain("caption 1.");
    const posts = await tab("&range=30");
    expect(posts.status).toBe(200);
    expect(posts.text).toContain("caption 1.");
    expect(posts.text).not.toContain("ins-cards");
    expect(posts.text).not.toContain('name="range" value="30" aria-pressed');
    expect(posts.text).not.toContain("dashed line");
    expect(posts.text).toContain('<input type="hidden" name="view" value="posts"');
    expect(graphCalls()).toEqual([]);
  });

  it("shows every catalog metric, a true zero, a dash for a missing number and a safe link", async () => {
    await seedPosts([{ id: 2, views: "0" }, { id: 1, caption: null, views: "1504" }]);
    const { text } = await tab();
    for (const label of ["Views", "Reach", "Likes", "Comments", "Saves", "Shares", "Interactions"]) expect(text).toContain(`<th scope="col">${label}</th>`);
    expect(text).toMatch(cell("Views", "0"));
    expect(text).toMatch(cell("Views", "1,504"));
    expect(text).toMatch(cell("Likes", "—"));
    expect(text).toContain("No caption");
    expect(text).toContain("Reel");
    expect(text).toMatch(/href="https:\/\/www\.instagram\.com\/p\/p2\/" target="_blank" rel="noopener noreferrer"[^>]*>Open on Instagram/);
    expect(text).toContain("Totals since publishing · updated");
    expect(text).toContain('datetime="2026-09-20T12:00:00.000Z"');
    expect(text).toContain("Meta may update these numbers for up to 48 hours");
  });

  it("renders a caption as text and links only to https addresses", async () => {
    await seedPosts([{ id: 1, caption: '<img src=x onerror="alert(1)">' }]);
    const { text } = await tab();
    expect(text).toContain("&lt;img src=x");
    expect(text).not.toContain("<img src=x");
    const { postsList } = await import("./insights-posts");
    for (const permalink of ["http://example.test/p/1", "javascript:alert(1)", "not a link", null]) {
      const markup = String(postsList({ catalog: [], sort: "published", nextCursor: null, posts: [{ id: "1", kind: "image", publishedAt: "2026-09-01T00:00:00.000Z",
        caption: "x", permalink, metrics: {}, updatedAt: null, lastSeenAt: "2026-09-02T00:00:00.000Z" }] }, "Instagram"));
      expect(markup).not.toContain("Open on");
    }
  });

  it("sorts by a metric and pages with the same order", async () => {
    await seedPosts(Array.from({ length: 27 }, (_, i) => ({ id: i + 1, views: String(27 - i) })));
    const newest = await tab();
    expect(captions(newest.text)).toEqual(Array.from({ length: 25 }, (_, i) => 27 - i));
    expect(newest.text).not.toContain("Back to first page");
    const sorted = await tab("&sort=views");
    expect(captions(sorted.text)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(sorted.text).toMatch(/<option value="views" selected/);
    const next = /href="([^"]*cursor=[^"]*)"/.exec(sorted.text)![1].replaceAll("&amp;", "&");
    expect(next).toContain("sort=views");
    const second = await page(next);
    expect(captions(second.text)).toEqual([26, 27]);
    expect(second.text).toContain("Back to first page");
    expect(second.text).not.toContain(">Next<");
    // Changing channel or brand starts from the first page in the default order.
    expect(second.text).not.toMatch(/type="hidden" name="(sort|cursor)"/);
  });

  it("falls back to the first default page for a broken cursor or sort", async () => {
    await seedPosts([{ id: 2, views: "1" }, { id: 1, views: "9" }]);
    const ancient = Buffer.from(JSON.stringify(["published", "0000-01-01T00:00:00.000Z", "p1"])).toString("base64url");
    for (const query of ["&cursor=broken", "&sort=nope", "&sort=views&cursor=broken", `&cursor=${ancient}`, `&cursor=${"a".repeat(3000)}`]) {
      const res = await tab(query);
      expect(res.status, query).toBe(200);
      expect(captions(res.text), query).toEqual([2, 1]);
      expect(res.text, query).not.toContain("Back to first page");
    }
  });

  it("never lists another workspace's posts", async () => {
    await seedPosts([{ id: 1 }]);
    await db.insert(s.insightPosts).values({ workspace_id: OTHER_WS, channel_id: FOREIGN, platform: "instagram", subject_key: "foreign", kind: "image",
      published_at: new Date(), caption: "foreign caption", last_seen_at: new Date() });
    expect((await tab()).text).not.toContain("foreign caption");
    const foreign = await page(`/insights?channel=${FOREIGN}&view=posts`);
    expect(foreign.text).toContain("This channel is not available");
    expect(foreign.text).not.toContain("foreign caption");
  });

  it("locks the tab on FREE without showing stored posts", async () => {
    await seedPosts([{ id: 1 }]);
    await gate.clearLicense();
    const { text } = await tab();
    expect(text).toContain("Upgrade to PRO");
    expect(text).not.toContain("caption 1.");
  });

  it("shows the account screen for a channel without post results", async () => {
    await connect(YT, "test", "test-revision");
    await connection(YT, { access_state: "ready", reason: "none" });
    const { status, text } = await page(`/insights?channel=${YT}&view=posts`);
    expect(status).toBe(200);
    expect(text).toContain("ins-cards");
    expect(text).not.toContain("view=posts");
    expect(text).not.toContain('name="view"');
  });

  it("explains an empty list and keeps the tab across refresh and collection forms", async () => {
    await seedPosts([]);
    const { text } = await tab();
    expect(text).toContain("Posts from the last 90 days appear after the next collection");
    const off = await post("/insights/collection", { channel: IG, mode: "off", view: "posts" });
    expect(off.headers.get("location")).toBe(`/insights?channel=${IG}&range=7&view=posts`);
  });

  it("keeps collected posts visible while collection is off or access is missing", async () => {
    await seedPosts([{ id: 1 }]);
    await connection(IG, { access_state: "missing_permission", reason: "permission_required" });
    const missing = await tab();
    expect(missing.text).toContain("Insights needs additional access");
    expect(missing.text).toContain("caption 1.");
    await service.setCollectionMode(ref, "off");
    const off = await tab();
    expect(off.text).toContain("Previously collected data is shown below");
    expect(off.text).toContain("caption 1.");
  });
});

describe("insights reach card before the newest reading arrives", () => {
  /** The platform's stored unique total for provider days [from, to), as offsets from today. */
  const total = (from: number, to: number, value: string) => observation(day(from), value, {
    grain: "range", metricType: "total_value", windowStart: dayStart(day(from)), windowEnd: dayStart(day(to)), providerDay: null,
  });
  const reachCard = async (totals: InsightObservation[], range = 7) => {
    await connect(IG, "facebook", revision);
    await connection(IG, { access_state: "ready", reason: "none", last_success_at: new Date() });
    await service.storeInsightBatch({ workspaceId: WS, channelId: IG }, revision, { usage, observations: totals });
    const { text } = await page(`/insights?channel=${IG}&range=${range}`);
    return /<button type="submit" class="ins-card"[\s\S]*?<\/button>/.exec(text)![0];
  };
  const parts = (offset: number) => {
    const at = new Date(`${day(offset)}T00:00:00Z`);
    return { day: String(at.getUTCDate()), month: at.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }) };
  };

  it("shows the last full period with its dates and no percentage", async () => {
    const card = await reachCard([total(-8, -1, "4210"), total(-15, -8, "1000")]);
    expect(card).toMatch(/class="ins-card-v">4,210</);
    const first = parts(-8), last = parts(-2);
    expect(card).toMatch(new RegExp(`class="ins-card-d">${first.day}\\b[^<]*–[^<]*\\b${last.day} ${last.month}<`));
    expect(card).not.toContain("%");
    expect(card).not.toContain("Total not available");
  });

  it("does the same for 30 days", async () => {
    expect(await reachCard([total(-31, -1, "9000")], 30)).toMatch(/class="ins-card-v">9,000</);
  });

  it("prefers the current period when its total is there", async () => {
    const card = await reachCard([total(-7, 0, "55"), total(-8, -1, "4210")]);
    expect(card).toMatch(/class="ins-card-v">55</);
    expect(card).not.toContain("4,210");
  });

  it("keeps the dash when the newest total is two days behind", async () => {
    const card = await reachCard([total(-9, -2, "4210")]);
    expect(card).toMatch(/class="ins-card-v">—</);
    expect(card).toContain("Total not available for unique metrics");
  });
});

describe("insights screen for a YouTube channel", () => {
  const CHANNEL = randomUUID();
  const ref = { workspaceId: WS, channelId: CHANNEL };
  let ytRevision: string;

  beforeAll(async () => {
    const { encryptTokens } = await import("@/lib/crypto");
    ytRevision = (await import("@/lib/insights/credentials")).insightCredentialRevision("youtube", "test-refresh-token");
    await db.insert(s.channels).values({ id: CHANNEL, workspace_id: WS, platform: "youtube", platform_id: "yt-channel", display_name: "My Channel",
      token_encrypted: encryptTokens({ access_token: "test-access-token", refresh_token: "test-refresh-token" }), webhook_secret: "unused" });
  });
  afterAll(async () => { await db.delete(s.channels).where(eq(s.channels.id, CHANNEL)); });

  /** One read today: the channel numbers, and one video whose likes are hidden. */
  async function seed() {
    await connect(CHANNEL, "youtube", ytRevision);
    const readAt = new Date().toISOString(); // all numbers of one read share it
    const reading = (metricKey: string, value: string, level: "account" | "post") => observation(day(0, "UTC"), value, {
      platform: "youtube", metricKey, level, subjectKey: level === "account" ? "yt-channel" : "video-1", grain: "snapshot", period: "lifetime",
      metricType: level === "account" ? "profile_field" : "media_lifetime", providerDay: null, boundaryBasis: "read_day_utc", transport: "youtube", apiVersion: "v3",
      definitionVersion: level === "account" ? "youtube-channel-v1" : "youtube-video-v1", fetchedAt: readAt,
    }, "UTC");
    await service.storeInsightBatch(ref, ytRevision, { usage,
      posts: [{ subjectKey: "video-1", kind: "video", publishedAt: "2026-09-01T00:00:00.000Z", caption: "My first video", permalink: "https://www.youtube.com/watch?v=video-1" }],
      observations: [reading("subscribers", "1230", "account"), reading("views", "45000", "account"), reading("views", "77", "post"), reading("comments", "2", "post")],
    });
  }
  const screen = (query = "") => page(`/insights?channel=${CHANNEL}${query}`);
  const main = async (query = "") => (await screen(query)).text;
  const instagramCopy = /dashed line|48 hours|Pacific|30 days<\/button>|recent history|recent days|data you already collected stays/;

  it.each(["empty", "account", "posts"])("requests channel sign-in and preserves readings: %s", async (view) => {
    if (view === "empty") await connect(CHANNEL, "youtube", ytRevision);
    else await seed();
    await connection(CHANNEL, { last_attempt_at: new Date(Date.now() - 5 * DAY) });
    await db.update(s.channels).set({ status: "needs_reauth" }).where(and(eq(s.channels.workspace_id, WS), eq(s.channels.id, CHANNEL)));
    const text = await main(view === "posts" ? "&view=posts" : "");
    expect(text).toContain('href="/api/oauth/youtube">Sign in again');
    expect(text).not.toMatch(/Channel is paused|Collection looks delayed|action="\/insights\/refresh"/);
    if (view === "account") expect(text).toContain(">45,000<");
    if (view === "posts") expect(text).toContain('data-label="Views">77</td>');
    expect((await service.getInsightStatus(ref)).reason).toBe("token_required");
  });

  it("shows the latest channel totals as cards, without a range, chart or comparison", async () => {
    await seed();
    const text = await main("&range=30");
    expect(text).toMatch(/Subscribers<\/small><b class="ins-card-v">1,230</);
    expect(text).toMatch(/Views<\/small><b class="ins-card-v">45,000</);
    expect(text.match(/>Latest reading</g)).toHaveLength(2);
    expect(text).toContain("Totals since the channel started. YouTube rounds the subscriber count down.");
    expect(text).not.toMatch(instagramCopy);
    expect(text).not.toMatch(/ins-seg|ins-chart|vs previous|No data/);
  });

  it("lists videos with their title, a dash for hidden likes and a link to YouTube", async () => {
    await seed();
    const text = await main("&view=posts");
    expect(text).toContain("My first video");
    expect(text).toContain('data-label="Likes">—</td>');
    expect(text).toContain('data-label="Views">77</td>');
    expect(text).toContain("Open on YouTube");
    expect(text).toContain("Totals since publishing");
    expect(text).not.toMatch(instagramCopy);
  });

  it.each([["missing_permission", "Grant Insights access"], ["needs_reauth", "Sign in again"]] as const)("sends %s to reconnecting the channel and keeps the cards", async (state, label) => {
    await seed();
    await connection(CHANNEL, { access_state: state });
    for (const path of [`/insights?channel=${CHANNEL}`, `/channels/${CHANNEL}`]) {
      const { text } = await page(path);
      expect(text, path).toMatch(new RegExp(`<a class="btn btn-primary" href="/api/oauth/youtube">${label}</a>`));
      expect(text, path).toContain("Connect the channel again");
      expect(text, path).not.toContain('action="/insights/consent"');
      expect(text, path).not.toContain("data you already collected stays");
    }
    expect(await main()).toContain(">45,000<");
  });

  it("describes collecting, the first run and an empty result in YouTube's terms", async () => {
    const off = await main();
    expect(off).toContain("Turn on Insights for My Channel");
    expect(off).not.toMatch(instagramCopy);
    expect(off).not.toContain("additional permission");
    await service.setCollectionMode(ref, "on");
    const checking = await main();
    expect(checking).toContain("Collecting the first data");
    expect(checking).not.toMatch(instagramCopy);
    await connection(CHANNEL, { transport: "youtube", credential_revision: ytRevision, access_state: "ready", reason: "none", last_success_at: new Date() });
    const empty = await main();
    expect(empty).toContain("No data yet");
    expect(empty).not.toContain("for this period");
  });

  it("keeps the collected cards while collection is off", async () => {
    await seed();
    await service.setCollectionMode(ref, "off");
    const text = await main();
    expect(text).toContain("Previously collected data is shown below");
    expect(text).toContain(">1,230<");
  });
});
