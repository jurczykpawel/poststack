import { LinkedInLimitError } from "@/lib/providers/errors";
import { scheduleInsightCredentialCheck } from "@/lib/insights/lifecycle";
import { and, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels, platform as platformEnum, channelConnectionMode as connModeEnum } from "@/db/schema";
import { encryptTokens, decryptTokens } from "@/lib/crypto";
import { addJobTx } from "@/lib/queue/client";
import { randomBytes } from "crypto";
import type { ConnectedAccount } from "@/lib/platforms/base";
import { hasFeature, ProRequiredError } from "@/lib/license/gate";
import { checkGrantedScopes } from "./granted-scopes";
import { refreshGoogleAccessToken, YouTubeApiError } from "@/lib/youtube/client";
import type { GoogleApp } from "@/lib/platforms/google-oauth";
import { emitEventNow } from "@/lib/events";

const META_PLATFORMS = new Set<Platform>(["facebook", "instagram"]);

/**
 * Free-tier channel limits: one Facebook + one Instagram channel, nothing else.
 * A 2nd+ channel of the same Meta platform needs `multi_channel`; any non-Meta
 * channel needs `non_meta_channels`. Reconnecting an already-connected account
 * (same platform_id) is never gated. Throws ProRequiredError (→ 402) when the
 * instance isn't licensed for the needed feature.
 */
export async function assertChannelsAllowed(workspaceId: string, platform: Platform, accounts: ConnectedAccount[]): Promise<void> {
  const existing = await db.query.channels.findMany({
    where: and(eq(channels.workspace_id, workspaceId), eq(channels.platform, platform), ne(channels.status, "disabled")),
    columns: { platform_id: true },
  });
  const existingIds = new Set(existing.map((c) => c.platform_id));
  const newIds = accounts.map((a) => a.platformId).filter((id) => !existingIds.has(id));
  if (newIds.length === 0) return; // pure reconnect / token refresh

  if (!META_PLATFORMS.has(platform)) {
    if (!(await hasFeature("non_meta_channels"))) throw new ProRequiredError("non_meta_channels");
    return;
  }
  if (existingIds.size + newIds.length > 1 && !(await hasFeature("multi_channel"))) {
    throw new ProRequiredError("multi_channel");
  }
}

type Platform = (typeof platformEnum.enumValues)[number];
type ChannelConnectionMode = (typeof connModeEnum.enumValues)[number];

const MAX_ACCOUNTS_PER_OAUTH = 50;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Every caller takes the channel first and the Google account second, so two of them cannot deadlock. */
export async function lockChannelAccount(tx: Tx, platform: Platform, platformId: string, googleAccountId?: string | null) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`channel:${platform}:${platformId}`}))`);
  if (googleAccountId) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`google-account:${googleAccountId}`}))`);
}

/** Throws when Google says the access is gone; an unclear answer lets the channel be saved. */
async function assertGoogleAccess(refreshToken: string, app: GoogleApp) {
  try {
    await refreshGoogleAccessToken({ refreshToken, ...app });
  } catch (error) {
    if (error instanceof YouTubeApiError && error.reconnectRequired) throw error;
  }
}

// Under the account advisory lock, include disabled and removed rows in recovery
// without changing live ownership, token merging or event classification.
async function lockRecovery(tx: Tx,
  workspaceId: string, platform: Platform, platformId: string, preserveStatus: boolean, deferDrain?: boolean) {
  const [previous] = await tx.select({ status: channels.status, deleted: channels.deleted_at, token: channels.token_encrypted })
    .from(channels).where(and(eq(channels.workspace_id, workspaceId), eq(channels.platform, platform),
      eq(channels.platform_id, platformId))).for("update");
  const status = preserveStatus && !previous?.deleted && (previous?.status === "paused" || previous?.status === "disabled")
    ? previous.status : "active";
  return {
    status,
    token: previous?.deleted ? null : previous?.token,
    async enqueue(channelId: string) {
      if (!previous || status !== "active" || (previous.status === "active" && !previous.deleted)) return false;
      if (!deferDrain) await addJobTx(tx, "drain-channel", { channelId }, { jobKey: `drain-channel:${channelId}` });
      if (previous.status === "paused") {
        await addJobTx(tx, "resume-channel-enrollments", { channelId }, { jobKey: `resume-channel:${channelId}` });
      }
      return true;
    },
  } as const;
}

/**
 * Upsert channels from connected accounts (OAuth or a pasted manual token).
 * Creates a new Channel or updates the tokens on an existing one.
 * Webhook secret is only generated on first creation — not rotated on reconnect.
 *
 * An account (platform, platform_id) belongs to exactly one workspace. That
 * ownership is claimed atomically under a transaction-scoped advisory lock, so
 * two concurrent connects of the same page/bot cannot each create a row in a
 * different workspace (which would make webhook routing ambiguous).
 *
 * INVARIANT: this is the *only* path that inserts a channel. The "one account,
 * one workspace" guarantee that incoming-event routing relies on (workers resolve
 * a channel by (platform, platform_id)) is enforced here in the application layer,
 * not by a global DB constraint. The DB unique index is intentionally per-workspace
 * (workspace_id, platform, platform_id) — a superset of the old key — so the
 * uniqueness migration can never fail on data the previous schema allowed; a global
 * (platform, platform_id) index would be migration-breaking. If a new code path ever
 * needs to create a channel, it MUST go through this function (or replicate the lock +
 * cross-workspace ownership check) so the routing invariant holds.
 */
export async function upsertChannels(
  workspaceId: string,
  platform: Platform,
  accounts: ConnectedAccount[],
  opts: {
    skipTakenTikTokAccounts?: boolean;
    connectionMode?: ChannelConnectionMode;
    linkedinMemberId?: string;
    grantedScopes?: string[];
    deferDrain?: boolean;
    reconnectPlatformId?: string;
    /** Called with the encrypted token each account was written with. */
    onSaved?: (platformId: string, tokenEncrypted: string) => void;
    explicitlySelected?: boolean;
    /** Link these channels to a managed connection (account_sources.id). Stamped on derived channels. */
    sourceId?: string | null;
    /** The ~90-day data-access wall inherited from the source (for the badge + expiry cron). */
    dataAccessExpiresAt?: Date | null;
    /**
     * IGML5: Instagram Business Login. Instead of writing `account.tokens`, ADD the IG-Login IGQW
     * `messaging_token` (+ its expiry) to the EXISTING channel's encrypted blob — preserving the FB
     * page token (`access_token`/`user_access_token`/`page_id`) so publishing/comments keep working.
     * If no live channel exists for the account, a minimal IG-Login-only channel is created.
     */
    augmentMessagingToken?: { token: string; expiresAt: Date };
    /** The Google app that issued the refresh token: it is tried once under the locks, before saving. */
    googleApp?: () => GoogleApp | Promise<GoogleApp>;
  } = {}
): Promise<{ recoveredChannelIds: string[]; savedPlatformIds: string[] }> {
  const connectionMode = opts.connectionMode ?? "oauth";
  const sourceId = opts.sourceId ?? null;
  const dataAccessExpiresAt = opts.dataAccessExpiresAt ?? null;
  if (accounts.length > MAX_ACCOUNTS_PER_OAUTH) {
    if (platform === "linkedin") throw new LinkedInLimitError();
    throw new Error(`Too many accounts (${accounts.length}), max ${MAX_ACCOUNTS_PER_OAUTH}`);
  }

  if (opts.augmentMessagingToken) {
    return augmentMessagingTokens(workspaceId, platform, accounts, opts.augmentMessagingToken, connectionMode, opts.deferDrain);
  }

  const sharedKey = platform === "tiktok" && connectionMode === "manual_token" && opts.skipTakenTikTokAccounts;
  const googleApp = await opts.googleApp?.();

  // One transaction for every account: either all channels are written or none is,
  // so a later account's rejection rolls back the earlier ones instead of leaving
  // them half-connected.
  const results = await db.transaction(async (tx) => {
    // A scope change invalidates earlier grants for this member. Lock siblings so a
    // concurrent disconnect or Page reassignment cannot be overwritten by stale data.
    const selected = accounts;
    const member = opts.linkedinMemberId;
    if (platform === "linkedin" && member && accounts.length) {
      // Serialize overlapping selections before taking individual row locks.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"linkedin:" + workspaceId}))`);
      const siblings = await tx.select({ platformId: channels.platform_id, displayName: channels.display_name,
        username: channels.username, picture: channels.profile_picture }).from(channels).where(and(
        eq(channels.workspace_id, workspaceId), eq(channels.platform, platform), isNull(channels.deleted_at),
        inArray(channels.status, ["active", "needs_reauth"]), notInArray(channels.platform_id, accounts.map(a => a.platformId)),
        opts.grantedScopes && !opts.grantedScopes.includes("w_organization_social")
          ? sql`${channels.metadata}->>'subKind' IS DISTINCT FROM 'organization'` : undefined,
        sql`case when ${channels.metadata}->>'subKind' = 'organization'
          then ${channels.metadata}->>'memberId' else ${channels.platform_id} end = ${member}`,
      )).orderBy(channels.platform_id).limit(MAX_ACCOUNTS_PER_OAUTH + 1).for("update");
      if (accounts.length + siblings.length > MAX_ACCOUNTS_PER_OAUTH) {
        throw new LinkedInLimitError();
      }
      // Omit metadata to preserve the existing JSON on conflict.
      accounts = accounts.concat(siblings.map(row => ({
        platformId: row.platformId, displayName: row.displayName ?? row.platformId, username: row.username ?? undefined,
        profilePicture: row.picture ?? undefined, tokens: accounts[0]!.tokens,
      })));
    }
    // Acquire the per-account advisory locks in a stable order so two concurrent
    // multi-account connects can't deadlock taking them in different orders.
    const ordered = [...accounts].sort((a, b) =>
      a.platformId < b.platformId ? -1 : a.platformId > b.platformId ? 1 : 0,
    );
    const out: { platformId: string; channelId: string; recovered: boolean; isNew: boolean; displayName: string }[] = [];
    for (const account of ordered) {
      // Plaintext token-death clock for the badge + proactive expiry cron (no decrypt needed).
      // Page/System-User tokens carry no expires_at → NULL (permanent).
      const tokenExpiresAt =
        typeof account.tokens.expires_at === "number" && account.tokens.expires_at > 0
          ? new Date(account.tokens.expires_at * 1000)
          : null;

      // Serialize concurrent connects for this exact account; the lock releases on
      // commit, so the ownership check and the insert are one critical section.
      await lockChannelAccount(tx, platform, account.platformId, account.googleAccountId);
      if (googleApp && account.tokens.refresh_token) await assertGoogleAccess(account.tokens.refresh_token, googleApp);

      // Look at the LIVE (non-disabled) owner only. The partial unique index
      // guarantees at most one such row per account, so this is deterministic —
      // unlike matching any row, which could return a stale disabled duplicate and
      // let the upsert re-activate it into a raw unique-constraint violation.
      const live = await tx.query.channels.findFirst({
        where: and(
          eq(channels.platform, platform),
          eq(channels.platform_id, account.platformId),
          ne(channels.status, "disabled"),
        ),
        columns: { workspace_id: true },
      });
      if (live && live.workspace_id !== workspaceId) {
        if (sourceId || sharedKey) continue;
        throw new Error(`This ${platform} account is already connected to another workspace`);
      }

      const implicitAccount = META_PLATFORMS.has(platform) && accounts.length > 1 &&
        !opts.explicitlySelected && account.platformId !== opts.reconnectPlatformId;
      const recovery = await lockRecovery(tx, workspaceId, platform, account.platformId, !!sourceId || implicitAccount, opts.deferDrain);
      // IGML5 invariant preservation: this FB-side blob carries NO messaging_token. If the non-deleted
      // Instagram channel was previously augmented with an IG-Login messaging_token, merge that
      // token (+ its in-blob expiry) FORWARD — never let an FB-only write drop it (which would
      // break "column non-null ⟺ blob has messaging_token", lie in the badge, and silently kill IG
      // DMs with no needs_reauth). Mirrors mergeFbTokenFields in token-refresh-worker.ts.
      // New channel / non-instagram / no live messaging_token → unchanged (column stays NULL).
      const tokens = { ...account.tokens };
      let messagingTokenExpiresAt: Date | null = null;
      if (recovery.token && platform === "instagram") {
        try {
          const liveBlob = decryptTokens(recovery.token, [`ws:${workspaceId}`, "channels.token_encrypted", platform, account.platformId]);
          if (liveBlob.messaging_token) {
            tokens.messaging_token = liveBlob.messaging_token;
            if (liveBlob.messaging_token_expires_at != null) {
              tokens.messaging_token_expires_at = liveBlob.messaging_token_expires_at;
              const unix = Number(liveBlob.messaging_token_expires_at);
              messagingTokenExpiresAt = Number.isFinite(unix) && unix > 0 ? new Date(unix * 1000) : null;
            }
          }
        } catch (error) {
          if (recovery.token.startsWith("ps2.")) throw error;
          // Unreadable live blob (shouldn't happen) → write the FB-only tokens rather than fail.
        }
      }
      const encryptedTokens = encryptTokens(tokens);

      const [channel] = await tx
        .insert(channels)
        .values({
          workspace_id: workspaceId,
          platform,
          platform_id: account.platformId,
          display_name: account.displayName,
          username: account.username ?? null,
          profile_picture: account.profilePicture ?? null,
          video_carousel: account.videoCarousel ?? "unknown",
          token_encrypted: encryptedTokens,
          google_account_id: account.googleAccountId ?? null,
          webhook_secret: randomBytes(32).toString("hex"),
          status: "active",
          connection_mode: connectionMode,
          source_id: sourceId,
          token_expires_at: tokenExpiresAt,
          data_access_expires_at: dataAccessExpiresAt,
          messaging_token_expires_at: messagingTokenExpiresAt,
          ...(account.metadata ? { metadata: account.metadata } : {}),
        })
        .onConflictDoUpdate({
          target: [channels.workspace_id, channels.platform, channels.platform_id],
          setWhere: sourceId ? isNull(channels.deleted_at) : undefined,
          set: {
            display_name: member && !selected.includes(account) ? sql`${channels.display_name}` : account.displayName,
            // A reconnect where the provider returns no handle keeps the stored one.
            username: account.username ? account.username : sql`${channels.username}`,
            profile_picture: account.profilePicture ?? null,
            video_carousel: account.videoCarousel ?? "unknown",
            token_encrypted: encryptedTokens,
            google_account_id: account.googleAccountId ?? null,
            status: recovery.status,
            deleted_at: null,
            last_error: null,
            needs_reauth_reason: null,
            needs_reauth_at: null,
            connection_mode: connectionMode,
            source_id: sourceId,
            token_expires_at: tokenExpiresAt,
            data_access_expires_at: dataAccessExpiresAt,
            messaging_token_expires_at: messagingTokenExpiresAt,
            ...(account.metadata ? { metadata: sql`${channels.metadata} || ${JSON.stringify(account.metadata)}::jsonb` } : {}),
          },
        })
        .returning({ id: channels.id });

      if (!channel) continue;
      opts.onSaved?.(account.platformId, encryptedTokens);
      const recovered = await recovery.enqueue(channel.id);
      out.push({ platformId: account.platformId, channelId: channel.id, recovered, isNew: !live && recovery.status !== "disabled", displayName: account.displayName });
    }
    // Check only new channels after ownership filtering, before committing any writes.
    if (sharedKey && out.some(row => row.isNew) && !(await hasFeature("non_meta_channels"))) {
      throw new ProRequiredError("non_meta_channels");
    }
    return out;
  });

  if (META_PLATFORMS.has(platform)) {
    await checkGrantedScopes(workspaceId, results.map((r) => r.channelId)).catch(() => {});
  }

  // Log a connect/reconnect event per channel for the activity feed (/events). Best-effort and
  // post-commit: a logging failure must never roll back a successful connect.
  for (const r of results) {
    await emitEventNow(
      workspaceId,
      r.isNew ? "channel.created" : "channel.reconnected",
      { type: "channel", id: r.channelId },
      { platform, displayName: r.displayName },
    ).catch(() => {});
  }

  if (platform === "instagram" || platform === "youtube") for (const result of results) {
    await scheduleInsightCredentialCheck({ workspaceId, channelId: result.channelId });
  }

  const recoveredChannelIds = results.filter((r) => r.recovered).map((r) => r.channelId);
  return { recoveredChannelIds, savedPlatformIds: results.map(r => r.platformId) };
}

/**
 * IGML5: attach an Instagram Business Login IGQW `messaging_token` to a channel. For an EXISTING live
 * channel (same account) the blob is decrypted, the messaging token (+ expiry) merged in, and
 * re-encrypted — the FB page token and every other field are preserved. For an account with no live
 * channel, a minimal IG-Login-only channel is created (no FB page token; publishing/comments will
 * need a Facebook Login later). Reuses the same advisory-lock + cross-workspace ownership invariant
 * as the main upsert path so routing stays unambiguous.
 */
async function augmentMessagingTokens(
  workspaceId: string,
  platform: Platform,
  accounts: ConnectedAccount[],
  augment: { token: string; expiresAt: Date },
  connectionMode: ChannelConnectionMode,
  deferDrain?: boolean,
): Promise<{ recoveredChannelIds: string[]; savedPlatformIds: string[] }> {
  const expiresAtUnix = Math.floor(augment.expiresAt.getTime() / 1000);

  const ordered = [...accounts].sort((a, b) =>
    a.platformId < b.platformId ? -1 : a.platformId > b.platformId ? 1 : 0,
  );

  const results = await db.transaction(async (tx) => {
    const out: { platformId: string; channelId: string; recovered: boolean; isNew: boolean; displayName: string }[] = [];
    for (const account of ordered) {
      const lockKey = `channel:${platform}:${account.platformId}`;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

      const live = await tx.query.channels.findFirst({
        where: and(
          eq(channels.platform, platform),
          eq(channels.platform_id, account.platformId),
          ne(channels.status, "disabled"),
          isNull(channels.deleted_at),
        ),
        columns: { id: true, status: true, workspace_id: true, token_encrypted: true },
      });
      if (live && live.workspace_id !== workspaceId) {
        throw new Error(`This ${platform} account is already connected to another workspace`);
      }

      const recovery = await lockRecovery(tx, workspaceId, platform, account.platformId, false, deferDrain);
      if (live) {
        // Merge the messaging token INTO the existing blob — never clobber the FB page token.
        const blob = decryptTokens(live.token_encrypted, [`ws:${workspaceId}`, "channels.token_encrypted", platform, account.platformId]);
        blob.messaging_token = augment.token;
        blob.messaging_token_expires_at = expiresAtUnix;

        const [updated] = await tx
          .update(channels)
          .set({
            token_encrypted: encryptTokens(blob),
            messaging_token_expires_at: augment.expiresAt,
            status: "active",
            deleted_at: null,
            last_error: null,
            needs_reauth_reason: null,
          })
          .where(and(eq(channels.id, live.id), eq(channels.workspace_id, workspaceId), isNull(channels.deleted_at)))
          .returning({ id: channels.id });
        if (!updated) continue;

        const recovered = await recovery.enqueue(live.id);
        out.push({ platformId: account.platformId, channelId: live.id, recovered, isNew: false, displayName: account.displayName });
        continue;
      }

      // No LIVE channel for this account yet → minimal IG-Login-only channel (messaging token only).
      // A6: a DISABLED row may already exist for this exact (workspace, platform, platform_id) — the
      // `live` lookup excludes disabled, but the unique index covers it, so a raw insert would 500
      // (→ oauth_failed). Mirror the main path: onConflictDoUpdate the unique target to revive it
      // (active, attach the messaging token + expiry column, clear last_error) instead of crashing.
      const tokens: Record<string, unknown> = { access_token: "", messaging_token: augment.token };
      tokens.messaging_token_expires_at = expiresAtUnix;
      const encryptedTokens = encryptTokens(tokens as ConnectedAccount["tokens"]);
      const [channel] = await tx
        .insert(channels)
        .values({
          workspace_id: workspaceId,
          platform,
          platform_id: account.platformId,
          display_name: account.displayName,
          username: account.username ?? null,
          profile_picture: account.profilePicture ?? null,
          token_encrypted: encryptedTokens,
          webhook_secret: randomBytes(32).toString("hex"),
          status: "active",
          connection_mode: connectionMode,
          messaging_token_expires_at: augment.expiresAt,
        })
        .onConflictDoUpdate({
          target: [channels.workspace_id, channels.platform, channels.platform_id],
          set: {
            display_name: account.displayName,
            // A reconnect where the provider returns no handle keeps the stored one.
            username: account.username ? account.username : sql`${channels.username}`,
            profile_picture: account.profilePicture ?? null,
            token_encrypted: encryptedTokens,
            messaging_token_expires_at: augment.expiresAt,
            status: "active",
            deleted_at: null,
            last_error: null,
            needs_reauth_reason: null,
            connection_mode: connectionMode,
          },
        })
        .returning({ id: channels.id });
      out.push({ platformId: account.platformId, channelId: channel.id, recovered: await recovery.enqueue(channel.id), isNew: true, displayName: account.displayName });
    }
    return out;
  });

  for (const r of results) {
    await emitEventNow(
      workspaceId,
      r.isNew ? "channel.created" : "channel.reconnected",
      { type: "channel", id: r.channelId },
      { platform, displayName: r.displayName },
    ).catch(() => {});
  }

  if (platform === "instagram" || platform === "youtube") for (const result of results) {
    await scheduleInsightCredentialCheck({ workspaceId, channelId: result.channelId });
  }

  const recoveredChannelIds = results.filter((r) => r.recovered).map((r) => r.channelId);
  return { recoveredChannelIds, savedPlatformIds: results.map(r => r.platformId) };
}
