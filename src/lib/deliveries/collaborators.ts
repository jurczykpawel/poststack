import type { JobHelpers } from "graphile-worker";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels, deliveries, postCollaborators } from "@/db/schema";
import { decryptTokens } from "@/lib/crypto";
import { addJob } from "@/lib/queue/client";
import { GRAPH_API_BASE } from "@/lib/platforms/constants";
import { errorText, redactSecrets } from "@/lib/redact";

// After a post with collaborators goes out, read who accepted and accept for the accounts connected here.

/** Minutes after publication; the last check is a day later. */
const CHECKS = [1, 5, 15, 60, 180, 480, 1440];

type Channel = typeof channels.$inferSelect;
type Row = typeof postCollaborators.$inferSelect;
type Invite = { media_id?: unknown; media_owner_username?: unknown };

async function schedule(deliveryId: string, workspaceId: string, attempt: number, publishedAt: Date) {
  await addJob("collaborator-invites", { deliveryId, workspaceId, attempt },
    { jobKey: `collab:${deliveryId}`, delayMs: publishedAt.getTime() + CHECKS[attempt]! * 60_000 - Date.now() });
}

export async function trackCollaborators(workspaceId: string, deliveryId: string, logins: string[]): Promise<void> {
  if (!logins.length) return;
  await db.insert(postCollaborators).values(logins.map((login) => ({ workspace_id: workspaceId, delivery_id: deliveryId, login }))).onConflictDoNothing();
  await schedule(deliveryId, workspaceId, 0, new Date());
}

export async function collaboratorsByDelivery(workspaceId: string, deliveryIds: string[]) {
  const rows = deliveryIds.length ? await db.select().from(postCollaborators)
    .where(and(eq(postCollaborators.workspace_id, workspaceId), inArray(postCollaborators.delivery_id, deliveryIds)))
    .orderBy(asc(postCollaborators.login)) : [];
  return Map.groupBy(rows, (row) => row.delivery_id);
}

/** The token of a Facebook Login connection; empty for Instagram Login, which has no invitation API. */
const pageToken = (channel: Channel) =>
  decryptTokens(channel.token_encrypted, [`ws:${channel.workspace_id}`, "channels.token_encrypted", channel.platform, channel.platform_id]).access_token;

async function graph<T>(path: string, params: Record<string, string>, method: "GET" | "POST" = "GET"): Promise<T> {
  const query = new URLSearchParams(params);
  const res = await fetch(`${GRAPH_API_BASE}/${path}${method === "GET" ? `?${query}` : ""}`,
    { method, ...(method === "POST" ? { body: query } : {}), redirect: "error", signal: AbortSignal.timeout(10_000) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!res.ok || data.error) throw new Error(`Instagram: ${data.error?.message ?? `HTTP ${res.status}`}`);
  return data;
}

async function save(row: Row, change: Partial<Pick<Row, "status" | "channel_id" | "last_error">>) {
  Object.assign(row, change);
  await db.update(postCollaborators).set(change).where(and(eq(postCollaborators.id, row.id), eq(postCollaborators.workspace_id, row.workspace_id)));
}

/** Accepts the invitation to exactly this post from this author; every other invitation is left alone. */
async function acceptInvite(row: Row, mediaId: string, author: string, helpers: JobHelpers) {
  const channel = await db.query.channels.findFirst({ where: and(
    eq(channels.workspace_id, row.workspace_id), eq(channels.platform, "instagram"), eq(channels.status, "active"),
    isNull(channels.deleted_at), sql`lower(${channels.username}) = ${row.login}`,
  ) });
  if (!channel) return;
  const token = pageToken(channel);
  if (!token) return save(row, { status: "unknown", channel_id: channel.id });
  await save(row, { channel_id: channel.id });
  const path = `${channel.platform_id}/collaboration_invites`;
  let after: string | undefined;
  const otherMedia: string[] = [];
  for (let page = 0; page < 5; page++) {
    const found = await graph<{ data?: Invite[]; paging?: { cursors?: { after?: string }; next?: string } }>(path,
      { access_token: token, limit: "50", ...(after ? { after } : {}) });
    for (const invite of found.data ?? []) {
      if (String(invite.media_owner_username).toLowerCase() !== author) continue;
      if (String(invite.media_id) !== mediaId) { otherMedia.push(String(invite.media_id)); continue; }
      const done = await graph<{ success?: boolean }>(path, { access_token: token, media_id: mediaId, accept: "true" }, "POST");
      if (done.success === true) await save(row, { status: "accepted", last_error: null });
      return;
    }
    after = found.paging?.next ? found.paging.cursors?.after : undefined;
    if (!after) break;
  }
  for (const id of otherMedia) helpers.logger.info(`collaborator invite of delivery ${row.delivery_id}: invite media ${id}, post media ${mediaId}`);
}

export async function processCollaboratorInvites(
  { deliveryId, workspaceId, attempt }: { deliveryId: string; workspaceId: string; attempt: number },
  helpers: JobHelpers,
): Promise<void> {
  const [found] = await db.select({ delivery: deliveries, author: channels }).from(deliveries)
    .innerJoin(channels, and(eq(channels.id, deliveries.channel_id), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)))
    .where(and(eq(deliveries.id, deliveryId), eq(deliveries.workspace_id, workspaceId), eq(deliveries.status, "sent")));
  const mediaId = found?.delivery.provider_handle;
  if (!found || !mediaId) return;
  const rows = (await collaboratorsByDelivery(workspaceId, [deliveryId])).get(deliveryId) ?? [];
  const open = () => rows.filter((row) => row.status !== "accepted");
  if (!open().length) return;
  const fail = async (row: Row, error: unknown) => {
    helpers.logger.error(redactSecrets(`collaborator check of delivery ${deliveryId}: ${errorText(error)}`));
    await save(row, { last_error: redactSecrets(errorText(error)) });
  };

  try {
    const token = pageToken(found.author);
    if (!token) {
      for (const row of open()) await save(row, { status: "unknown" });
      return;
    }
    const read = await graph<{ data?: { username?: string; invite_status?: string }[] }>(`${mediaId}/collaborators`, { access_token: token });
    // Meta's documentation also spells it "Accpeted".
    const accepted = new Set(read.data?.filter((c) => /^acc(ep|pe)ted$/i.test(c.invite_status ?? "")).map((c) => c.username?.toLowerCase()));
    for (const row of open()) await save(row, accepted.has(row.login) ? { status: "accepted", last_error: null } : { last_error: null });
  } catch (error) {
    for (const row of open()) await fail(row, error);
  }

  const author = found.author.username?.toLowerCase();
  if (author) for (const row of open()) await acceptInvite(row, mediaId, author, helpers).catch((error) => fail(row, error));

  if (open().length && attempt + 1 < CHECKS.length) await schedule(deliveryId, workspaceId, attempt + 1, found.delivery.sent_at ?? new Date());
}
