// Scoped Insights fixture: one Instagram channel with locally stored account observations, created
// in the e2e workspace and removed afterwards (observations and the connection cascade with it).
// Values mirror the shape the worker stores (decimal strings, provider days in the connector's
// zone); nothing here is fetched from or sent to the platform.
import { Client } from "pg";
import { createCipheriv, createHash, createHmac, randomBytes } from "crypto";
import { E2E_DATABASE_URL, serverEnv } from "../env";

const ZONE = "America/Los_Angeles";
const DAY = 86400000;
const USER_TOKEN = "e2e-insights-user-token";

/** Same format as src/lib/crypto.ts encryptTokens, under the server's ENCRYPTION_KEY. */
function encryptTokens(data: unknown): string {
  const key = createHash("sha256").update(serverEnv().ENCRYPTION_KEY).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
  return [iv.toString("hex"), cipher.getAuthTag().toString("hex"), enc.toString("hex")].join(":");
}

/** Same derivation as src/lib/insights/credentials.ts insightCredentialRevision. */
function revision(transport: string, token: string): string {
  return createHmac("sha256", serverEnv().ENCRYPTION_KEY).update(JSON.stringify(["insights-v1", transport, token])).digest("hex");
}

/** Provider day `offset` days from today in the connector's zone. */
export function providerDay(offset: number): string {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return new Date(Date.parse(`${today}T00:00:00Z`) + offset * DAY).toISOString().slice(0, 10);
}

function dayStart(day: string): Date {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const offset = (t: number) => {
    const p = Object.fromEntries(fmt.formatToParts(t).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
  };
  const midnight = Date.parse(`${day}T00:00:00Z`);
  return new Date(midnight - offset(midnight - offset(midnight)));
}

/** Daily reach by day offset; a missing offset is a day without data, "0" is a stored zero. */
export const REACH: Record<number, string> = {
  [-30]: "820", [-29]: "910", [-28]: "1040", [-27]: "760", [-26]: "880", [-25]: "1310", [-24]: "1190", [-23]: "990",
  [-22]: "1020", [-21]: "1480", [-20]: "1260", [-19]: "1105", [-18]: "970", [-17]: "1210", [-16]: "1380", [-15]: "1550",
  [-14]: "1300", [-13]: "1170", [-12]: "1420", [-11]: "1610", [-10]: "1290", [-9]: "1335", [-8]: "1460",
  [-7]: "1504", [-6]: "1188", [-5]: "0", /* -4 missing */ [-3]: "1712", [-2]: "2140", [-1]: "1320",
};

export type InsightsFixture = { channelId: string; cleanup: () => Promise<void> };

/** What the stored connection looks like. Defaults describe a healthy, recently synced channel with data. */
export type SeedOptions = {
  state?: "ready" | "missing_permission" | "unknown";
  mode?: "on" | "off";
  reason?: string;
  /** Hours since the last successful sync; null = never synced. */
  lastSuccessHoursAgo?: number | null;
  lastAttemptMinutesAgo?: number;
  /** Provider backoff / quota hold: minutes until the next attempt. */
  backoffInMinutes?: number;
  withData?: boolean;
  /** Stored Instagram posts, newest first; views grow with age so sorting reverses the list. */
  posts?: number;
};

export async function seedInsights(options: "ready" | "missing_permission" | SeedOptions = {}): Promise<InsightsFixture> {
  const opts: SeedOptions = typeof options === "string" ? { state: options } : options;
  const state = opts.state ?? "ready";
  const lastSuccessHoursAgo = opts.lastSuccessHoursAgo === undefined ? 2 : opts.lastSuccessHoursAgo;
  const db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  const { rows: [ws] } = await db.query<{ workspace_id: string }>("SELECT workspace_id FROM channels WHERE platform_id = 'fb_e2e_1'");
  const platformId = `ig_insights_e2e_${randomBytes(4).toString("hex")}`;
  const { rows: [channel] } = await db.query<{ id: string }>(
    `INSERT INTO channels (workspace_id, platform, platform_id, display_name, username, token_encrypted, webhook_secret, status, connection_mode, brand_key)
     VALUES ($1, 'instagram', $2, 'Insights Studio', 'insights_studio', $3, $4, 'active', 'oauth', 'e2e-brand') RETURNING id`,
    [ws.workspace_id, platformId, encryptTokens({ access_token: "e2e-insights-page-token", user_access_token: USER_TOKEN }), randomBytes(16).toString("hex")],
  );
  const now = Date.now();
  const lastSuccess = lastSuccessHoursAgo === null ? null : new Date(now - lastSuccessHoursAgo * 3600000);
  const lastAttempt = opts.lastAttemptMinutesAgo === undefined ? null : new Date(now - opts.lastAttemptMinutesAgo * 60000);
  const backoff = opts.backoffInMinutes === undefined ? null : new Date(now + opts.backoffInMinutes * 60000);
  const reason = opts.reason ?? (state === "ready" ? "none" : state === "missing_permission" ? "permission_required" : "first_sync");
  await db.query(
    `INSERT INTO insight_connections (workspace_id, channel_id, platform, collection_mode, access_state, transport, credential_revision, reason,
       last_success_at, last_attempt_at, backoff_until, access_checked_at)
     VALUES ($1, $2, 'instagram', $3, $4, 'facebook', $5, $6, $7, $8, $9, $10)`,
    [ws.workspace_id, channel.id, opts.mode ?? "on", state, revision("facebook", USER_TOKEN), reason, lastSuccess, lastAttempt, backoff, state === "unknown" ? null : lastSuccess ?? new Date(now)],
  );
  for (const [offset, value] of Object.entries(opts.withData === false ? {} : REACH)) {
    const day = providerDay(Number(offset));
    const next = providerDay(Number(offset) + 1);
    await db.query(
      `INSERT INTO insight_observations (workspace_id, channel_id, platform, metric_key, level, subject_key, grain, period, metric_type,
         window_start, window_end, provider_day, boundary_basis, snapshot_day, fetched_at, scalar, response_state, transport, api_version,
         definition_version, coverage_basis, query_key)
       VALUES ($1, $2, 'instagram', 'reach', 'account', $3, 'day', 'day', 'time_series', $4, $5, $6, 'provider_end_time', $6, $7, $8, 'available',
         'facebook', 'v26.0', 'instagram-reach-v1', 'provider_end_time', $9)`,
      [ws.workspace_id, channel.id, platformId, dayStart(day), dayStart(next), day, lastSuccess ?? new Date(now - 2 * 3600000), value, createHash("sha256").update(`e2e-reach-${day}`).digest("hex")],
    );
  }
  const fetched = new Date(now - 2 * 3600000);
  for (let i = 1; i <= (opts.posts ?? 0); i++) {
    const caption = i === 2 ? null : `Post ${i}. Behind the scenes of this week in the studio, with a caption long enough to wrap onto a second line.`;
    await db.query(
      `INSERT INTO insight_posts (workspace_id, channel_id, platform, subject_key, kind, published_at, caption, permalink, last_seen_at)
       VALUES ($1, $2, 'instagram', $3, $4, $5, $6, $7, $8)`,
      [ws.workspace_id, channel.id, `post-${i}`, i % 2 ? "reel" : "carousel", new Date(now - i * DAY), caption, `https://www.instagram.com/p/e2e-${i}/`, fetched],
    );
    for (const [metric, value] of [["views", 1000 + i * 37], ["reach", 800 + i], ["likes", i === 1 ? 0 : i * 3], ["comments", i], ["shares", 2], ["total_interactions", i * 7]] as const) {
      await db.query(
        `INSERT INTO insight_observations (workspace_id, channel_id, platform, metric_key, level, subject_key, grain, period, metric_type,
           window_start, window_end, boundary_basis, snapshot_day, fetched_at, scalar, response_state, transport, api_version,
           definition_version, coverage_basis, query_key)
         VALUES ($1, $2, 'instagram', $3, 'post', $4, 'snapshot', 'lifetime', 'media_lifetime', $5, $6, 'read_time', $7, $8, $9, 'available',
           'facebook', 'v26.0', 'instagram-media-v1', 'lifetime', $10)`,
        [ws.workspace_id, channel.id, metric, `post-${i}`, dayStart(providerDay(-1)), dayStart(providerDay(0)), providerDay(-1), fetched, String(value),
          createHash("sha256").update(`e2e-post-${i}-${metric}`).digest("hex")],
      );
    }
  }
  return {
    channelId: channel.id,
    cleanup: async () => {
      await db.query("DELETE FROM graphile_worker._private_jobs WHERE payload->>'channelId' = $1", [channel.id]);
      await db.query("DELETE FROM channels WHERE id = $1", [channel.id]);
      await db.end();
    },
  };
}

/** A YouTube channel with one read of its totals and two videos; the second one hides its likes. */
export async function seedYouTube(state: "ready" | "needs_reauth" = "ready"): Promise<InsightsFixture> {
  const db = new Client({ connectionString: E2E_DATABASE_URL });
  await db.connect();
  const { rows: [ws] } = await db.query<{ workspace_id: string }>("SELECT workspace_id FROM channels WHERE platform_id = 'fb_e2e_1'");
  const platformId = `yt_insights_e2e_${randomBytes(4).toString("hex")}`;
  const { rows: [channel] } = await db.query<{ id: string }>(
    `INSERT INTO channels (workspace_id, platform, platform_id, display_name, username, token_encrypted, webhook_secret, status, connection_mode)
     VALUES ($1, 'youtube', $2, 'Studio Channel', 'studio_channel', $3, $4, 'active', 'oauth') RETURNING id`,
    [ws.workspace_id, platformId, encryptTokens({ access_token: "e2e-youtube-access", refresh_token: "e2e-youtube-refresh" }), randomBytes(16).toString("hex")],
  );
  const fetched = new Date();
  await db.query(
    `INSERT INTO insight_connections (workspace_id, channel_id, platform, collection_mode, access_state, transport, credential_revision, reason, last_success_at, access_checked_at)
     VALUES ($1, $2, 'youtube', 'on', $3, 'youtube', $4, $5, $6, $6)`,
    [ws.workspace_id, channel.id, state, revision("youtube", "e2e-youtube-refresh"), state === "ready" ? "none" : "token_required", fetched],
  );
  const today = fetched.toISOString().slice(0, 10);
  const add = (level: "account" | "post", subject: string, metric: string, value: string) => db.query(
    `INSERT INTO insight_observations (workspace_id, channel_id, platform, metric_key, level, subject_key, grain, period, metric_type,
       window_start, window_end, boundary_basis, snapshot_day, fetched_at, scalar, response_state, transport, api_version, definition_version, coverage_basis, query_key)
     VALUES ($1, $2, 'youtube', $3, $4, $5, 'snapshot', 'lifetime', $6, $7, $8, 'read_day_utc', $9, $10, $11, 'available', 'youtube', 'v3', $12, 'lifetime total at the time of the read', $13)`,
    [ws.workspace_id, channel.id, metric, level, subject, level === "post" ? "media_lifetime" : "profile_field", new Date(`${today}T00:00:00Z`), new Date(Date.parse(`${today}T00:00:00Z`) + DAY), today, fetched, value,
      level === "post" ? "youtube-video-v1" : "youtube-channel-v1", createHash("sha256").update(`e2e-yt-${subject}-${metric}`).digest("hex")],
  );
  await add("account", platformId, "subscribers", "12300");
  await add("account", platformId, "views", "458912");
  const videos = [["video-open", "How we built the studio", "1520", "87", "14"], ["video-hidden", "A week behind the scenes, with a title long enough to wrap onto a second line", "990", null, "3"]] as const;
  for (const [i, [id, title, views, likes, comments]] of videos.entries()) {
    await db.query(
      `INSERT INTO insight_posts (workspace_id, channel_id, platform, subject_key, kind, published_at, caption, permalink, last_seen_at)
       VALUES ($1, $2, 'youtube', $3, 'video', $4, $5, $6, $7)`,
      [ws.workspace_id, channel.id, id, new Date(fetched.getTime() - (i + 1) * DAY), title, `https://www.youtube.com/watch?v=${id}`, fetched],
    );
    await add("post", id, "views", views);
    if (likes) await add("post", id, "likes", likes);
    await add("post", id, "comments", comments);
  }
  return {
    channelId: channel.id,
    cleanup: async () => {
      await db.query("DELETE FROM graphile_worker._private_jobs WHERE payload->>'channelId' = $1", [channel.id]);
      await db.query("DELETE FROM channels WHERE id = $1", [channel.id]);
      await db.end();
    },
  };
}
