import { isZernioChannel } from "@/lib/channels/health-sweep";
import { BRAND } from "@/lib/brand";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { html, raw } from "hono/html";
import { desc, eq, and, count, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { events as eventsTbl, conversations as conversationsTbl, messages as messagesTbl, commentLogs as commentLogsTbl, deliveries as deliveriesTbl } from "@/db/schema";
import { authenticateDashboard, type AuthContext } from "@/lib/auth";
import {
  listChannels,
  getChannel,
  getChannelRateState,
  reconnectManualToken,
  setChannelStatus,
  setChannelDisplayName,
  setChannelDefaultFirstComment, setChannelPublishTarget,
  setChannelDefaultAiDisclosure,
  setChannelDefaultAutoStory,
  setChannelHidden,
  setChannelGmailQuery,
  setChannelAiDraftSettings,
  deleteChannel,
  runHealthCheck,
  isChannelSort,
  CHANNEL_STATUSES,
  type ChannelSort,
  type ChannelStatus,
  type PublicChannel,
} from "@/lib/channels/service";
import { firstCommenter } from "@/lib/deliveries/first-comment";
import { FACEBOOK_VIDEO_CAROUSEL_HINT } from "@/lib/platforms/facebook-video-carousel";
import { can, missingPublishScopes, grantedScopes } from "@/lib/channels/capabilities";
import { getProviderForPlatform, getProvider as getPublishProvider } from "@/lib/providers";
import { renderSourcesManager, countSources } from "./sources";
import { registerChannelPick } from "./channel-pick";
import { channelInsightsPanel } from "./insights";
import { DEFAULT_DRAFT_PROMPT } from "@/lib/ai/draft";
import { isAiConfigured } from "@/lib/ai/client";
import { aiUnconfiguredBanner } from "../components/ai-notice";
import { platform as platformEnum } from "@/db/schema";
import { listDeliveries } from "@/lib/deliveries/service";
import { listBrands, assignChannelBrand, type BrandRow } from "@/lib/brands/service";
import { ApiError } from "@/lib/api/response";
import { getInstanceLicense, hasFeature } from "@/lib/license/gate";
import { proMessage, type Feature } from "@/lib/license/features";
import { env } from "@/lib/env";
import { renderPage } from "../layout";
import { statusBadge, pill, dot, type Tone } from "../components/status";
import { platformCell, platformLabel, platformColor, platformGlyph } from "../components/platform";
import { btn } from "../components/button";
import { icon } from "../components/icons";
import { allowCommentsHref, reconnectHref } from "../components/reconnect";
import { SERVICE_SECRET_ATTRS } from "../components/secret-field";
import { relTime, localTime } from "../components/format";
import { isHtmx, toastHeader, type ToastTone } from "../components/toast";

type Html = ReturnType<typeof html>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_WARN_DAYS = Number(process.env.CHANNEL_TOKEN_WARN_DAYS ?? 7);

const STATUS_META: Record<ChannelStatus, { label: string; tone: Tone }> = {
  active: { label: "Healthy", tone: "ok" },
  needs_reauth: { label: "Needs reauth", tone: "warn" },
  paused: { label: "Paused", tone: "neutral" },
  disabled: { label: "Disabled", tone: "neutral" },
};

async function auth(c: Context): Promise<AuthContext | null> {
  return authenticateDashboard(c.req.raw).catch(() => null);
}

// ── capability badges (CHANNELS-ARCHITECTURE: a channel is an account WITH capabilities) ─────────
const CAP_LABEL: { cap: Parameters<typeof can>[1]; label: string }[] = [
  { cap: "publish", label: "publish" },
  { cap: "comment_reply", label: "reply" },
  { cap: "dm", label: "DM" },
  { cap: "poll_comments", label: "poll" },
];
const capabilityCtx = (ch: PublicChannel) => ({ platform: ch.platform, connection_mode: ch.connection_mode, metadata: ch.metadata });
/** Channels that only publish have no conversations to show. */
const hasInbox = (ch: PublicChannel): boolean =>
  (["comment_reply", "dm", "poll_comments"] as const).some((cap) => can(capabilityCtx(ch), cap));
export function capabilityBadges(ch: PublicChannel): Html {
  const ctx = capabilityCtx(ch);
  let on = CAP_LABEL.filter((c) => can(ctx, c.cap));
  // A13: a `facebook_only` IG channel cannot reliably RECEIVE DMs at Standard Access (see messagingHint),
  // so the structural "DM" capability pill is misleading here — drop it. UI-only: the structural
  // `channelCapabilities` and the REST `capabilities` array are unchanged (API consumers get the full
  // structural caps + `messaging_connection` to interpret).
  if (ch.messaging_connection === "facebook_only") on = on.filter((c) => c.cap !== "dm");
  if (on.length === 0) return html`<small>—</small>`;
  return html`<span class="pill-row">${on.map((c) => pill(c.label, "info"))}${ch.platform === "facebook" ? html`<span aria-disabled="${String(ch.video_carousel !== "available")}" title="${ch.video_carousel === "available" ? "Video in Facebook carousels is available" : FACEBOOK_VIDEO_CAROUSEL_HINT}">${pill("video carousel", ch.video_carousel === "available" ? "info" : "neutral")}</span>` : ""}</span>`;
}

// ── IG messaging connection visibility (IGML: "make it visible when/what works") ─────────────────
/** B1/B4: which token powers messaging on an IG channel — `Instagram Login` (reliable DMs at
 *  Standard Access) vs `Facebook only` (DMs not guaranteed). Empty for non-IG channels (null). */
export function messagingConnectionBadge(ch: PublicChannel): Html {
  if (ch.messaging_connection === "instagram_login") return pill("Instagram Login", "info");
  if (ch.messaging_connection === "facebook_only") return pill("Facebook only", "neutral");
  return html``;
}

export function publishingHint(ch: PublicChannel): Html {
  const missing = missingPublishScopes(ch);
  const videoHint = ch.platform === "facebook" && ch.video_carousel !== "available" ? html`<div class="notice notice-warn">${FACEBOOK_VIDEO_CAROUSEL_HINT}</div>` : html``;
  if (!missing.length) return videoHint;
  const href = reconnectHref({ ...ch, messaging_connection: null });
  return html`${videoHint}<div class="notice notice-warn">Missing publishing permission (${missing.join(", ")}). <a href="${href}">Reconnect to publish.</a></div>`;
}

/** B2: a per-channel capability note, rendered for BOTH messaging-connection states. A
 *  `facebook_only` IG channel publishes/comments but won't receive IG DMs at the access level
 *  self-hosters use, so nudge the operator to connect Instagram Login; an `instagram_login`
 *  channel is a full standalone connection, so reassure that DMs/comments/publishing all work and
 *  that each account is connected individually. Empty for non-IG / unset channels. */
export function messagingHint(ch: PublicChannel): Html {
  const publishing = !missingPublishScopes(ch).length;
  if (ch.messaging_connection === "facebook_only")
    return html`<div class="notice notice-warn">
      ${publishing ? "Publishing and comments are active. " : ""}Instagram <strong>direct messages</strong> aren't delivered on the Facebook connection —
      <a href="/api/oauth/instagram-login">connect Instagram Login</a> to receive and reply to DMs.
    </div>`;
  if (ch.messaging_connection === "instagram_login")
    return html`<div class="notice notice-info">
      ${publishing ? "Full Instagram connection — direct messages, comments and publishing are active" : "Instagram connection — direct messages are active"} for this account. Each Instagram account is connected individually.
    </div>`;
  return html``;
}

/** B3: surface the last recorded error so a degraded-but-still-"active" channel (e.g. the IG
 *  messaging webhook subscribe that failed silently) isn't invisible. Reuses the `bad` pill tone —
 *  no parallel status-label map. Empty when there's no error. */
export function lastErrorNote(ch: PublicChannel): Html {
  if (!ch.last_error) return html``;
  return html`<div class="ch-last-error">${pill("last error", "bad")} <small>${ch.last_error}</small></div>`;
}

/** A2: in-panel guide for connecting Instagram, surfaced under the Instagram tiles of the connect sheet.
 *  Explains the two-path connection model (Instagram has a real asymmetry Facebook doesn't): a full
 *  standalone **Instagram Login** vs the bulk **Facebook Login / managed connection**, *when* to use
 *  each, why DMs don't arrive on a Facebook connection (Meta's **Advanced Access** / App Review), how
 *  to spot an account missing DMs (the `Facebook only` badge), and that PRO features stay PRO
 *  regardless of connection method. Includes a durable self-host Meta-app setup walkthrough as a
 *  visually subordinate nested sub-section. Reuses the `guide-*`/`notice-*` styling + `pill`; UI-only. */
export function instagramLoginInstructions(): Html {
  const redirectUri = `${env.APP_URL.replace(/\/$/, "")}/api/oauth/instagram-login/callback`;
  return html`<details class="guide-panel" style="margin-top:.75rem">
    <summary class="guide-summary">Which Instagram option should I use?</summary>
    <div class="guide-body">
      <p>There are two ways to connect Instagram, and they have different capabilities:</p>
      <ul class="guide-steps">
        <li>
          <strong>Instagram Login</strong> (the "Instagram" tile): a full standalone
          connection for <strong>one</strong> Instagram account — supporting
          <strong>publishing, comments, direct messages, and follow-gate</strong> — and it
          <strong>does not require a Facebook page</strong>. You connect each account individually.
        </li>
        <li>
          <strong>Facebook Login</strong> ("Instagram via Facebook", or a managed connection): bulk-connects
          <strong>all</strong> linked Instagram accounts at once — but only
          <strong>publishing and comments</strong>. Instagram <strong>direct messages</strong> are
          not delivered this way at the access level self-hosters use — that would need Meta's
          <strong>Advanced Access</strong> (a full App Review), which most self-hosters skip.
        </li>
      </ul>
      <p>When to use which:</p>
      <ul class="guide-steps">
        <li>One or a few accounts, want everything (especially DMs): just use
          <strong>Instagram Login</strong> — nothing else needed.</li>
        <li>Many accounts, mainly publishing: bulk-connect via
          <strong>Facebook Login / a managed connection</strong>, then add
          <strong>Instagram Login</strong> on the accounts where you want DMs.</li>
      </ul>
      <p>
        <strong>Connected but DMs don't work?</strong> A channel showing the
        <strong>"Facebook only"</strong> badge means its DM webhooks won't arrive — connect that
        account again with the <strong>"Instagram"</strong> tile to enable
        <strong>direct messages</strong>.
      </p>
      <div class="notice notice-info">
        <strong>PRO</strong> features (follow-gate, drip sequences, manual replies, Auto-Story,
        automatic first comment, …) require a PRO license
        <strong>regardless of how the account is connected</strong> — Instagram Login does not unlock
        them for free.
      </div>
      <details class="guide-panel" style="margin-top:.75rem">
        <summary class="guide-summary">Self-host setup: configuring the Meta app ${pill("self-host setup", "info")}</summary>
        <div class="guide-body">
          <p>Instagram Business Login needs your own Meta app:</p>
          <ol class="guide-steps">
            <li>Create a Meta app at <strong>developers.facebook.com</strong> and add the
              <strong>Instagram</strong> product → <strong>API setup with Instagram login</strong>
              (this is what enables Instagram Business Login).</li>
            <li>Set <code>INSTAGRAM_APP_ID</code> and <code>INSTAGRAM_APP_SECRET</code> from that
              Instagram product. <strong>Note:</strong> these are the <strong>Instagram</strong> app
              id/secret — different from the Facebook app's <code>META_APP_ID</code>/<code>META_APP_SECRET</code>.</li>
            <li>Register this OAuth redirect URI in the Instagram Login settings: <code>${redirectUri}</code></li>
            <li>Give the Instagram account the <strong>Instagram Tester</strong> role (App roles → Roles)
              and accept the invite on Instagram (Settings → Apps and websites → Tester Invites) —
              required even when the app is Live.</li>
            <li>The Instagram account must be a <strong>Business or Creator</strong> account, with
              message access allowed for connected tools <em>(Meta moves this setting around — if you
              can't find it, search Instagram Help for "allow access to messages")</em>.</li>
          </ol>
          <p class="guide-note">Connecting subscribes that account to messaging webhooks automatically (per-account) — no extra step.</p>
        </div>
      </details>
    </div>
  </details>`;
}

/** The per-row reconnect action — only shown on a channel that actually needs it. */
function reauthAction(ch: PublicChannel): Html {
  if (ch.status !== "needs_reauth") return html`<small>—</small>`;
  // reconnectHref is the single source of truth for the destination (incl. IG-Login awareness);
  // this section only varies the label/markup per connection mode.
  const href = reconnectHref(ch);
  if (ch.connection_mode === "derived") return html`<a href="${href}">Reconnect master →</a>`;
  if (ch.connection_mode === "oauth") return html`<a class="act" role="button" href="${href}">Reconnect</a>`;
  // manual_token → reconnect on the detail page (paste a fresh token).
  return html`<a class="act outline" role="button" href="${href}">Reconnect →</a>`;
}

function countsHeader(
  byStatus: Record<ChannelStatus, number>,
  byPlatform: Record<string, number>,
  active: { status?: string; platform?: string; showHidden?: boolean },
  hiddenCount: number,
): Html {
  const statusChips = CHANNEL_STATUSES.map((s) => {
    const meta = STATUS_META[s];
    const on = active.status === s;
    const href = on ? "/channels" : `/channels?status=${s}`;
    return html`<a class="count-chip ${on ? "is-on" : ""}" href="${href}">
      ${pill(meta.label, meta.tone)}<span class="count-n">${byStatus[s]}</span>
    </a>`;
  });
  const platformBits = Object.entries(byPlatform)
    .sort((a, b) => b[1] - a[1])
    .map(([p, n]) => {
      const on = active.platform === p;
      const href = on ? "/channels" : `/channels?platform=${p}`;
      return html`<a class="count-plat ${on ? "is-on" : ""}" href="${href}">${platformLabel(p)} <b>${n}</b></a>`;
    });
  const hiddenChip = hiddenCount > 0 || active.showHidden
    ? html`<a class="count-plat${active.showHidden ? " is-on" : ""}" href="${active.showHidden ? "/channels" : "/channels?showHidden=1"}">
        Hidden <b>${hiddenCount}</b>
      </a>`
    : "";
  return html`<div class="counts-bar">
    <div class="counts-status">${statusChips}</div>
    ${platformBits.length || hiddenChip ? html`<div class="counts-plat">${platformBits}${hiddenChip}</div>` : ""}
  </div>`;
}

function filterBar(
  platforms: string[],
  active: { platform?: string; status?: string; q?: string; sort: ChannelSort; showHidden?: boolean },
): Html {
  const platformOpts = platforms.map(
    (p) => html`<option value="${p}"${active.platform === p ? raw(" selected") : raw("")}>${platformLabel(p)}</option>`,
  );
  const statusOpts = CHANNEL_STATUSES.map(
    (s) => html`<option value="${s}"${active.status === s ? raw(" selected") : raw("")}>${STATUS_META[s].label}</option>`,
  );
  const sortOpts = SORT_LABELS.map(
    ([v, label]) => html`<option value="${v}"${active.sort === v ? raw(" selected") : raw("")}>${label}</option>`,
  );
  const hiddenField = active.showHidden ? html`<input type="hidden" name="showHidden" value="1" />` : "";
  const hasFilters = !!(active.platform || active.status || active.q || active.sort !== "recent");
  return html`<form class="filter-bar" method="get" action="/channels" role="search">
    <div class="filter-search">
      <svg class="ico" width="15" height="15" aria-hidden="true"><use href="#i-search" /></svg>
      <input type="search" name="q" value="${active.q ?? ""}" placeholder="Search name or account id" aria-label="Search channels" />
    </div>
    <select name="platform" aria-label="Filter by platform">
      <option value="">All platforms</option>
      ${platformOpts}
    </select>
    <select name="status" aria-label="Filter by status">
      <option value="">All statuses</option>
      ${statusOpts}
    </select>
    <select name="sort" aria-label="Sort channels">${sortOpts}</select>
    ${hiddenField}
    <button class="btn btn-secondary btn-sm" type="submit">Apply</button>
    ${hasFilters ? html`<a class="filter-clear" href="${active.showHidden ? "/channels?showHidden=1" : "/channels"}">Clear</a>` : ""}
  </form>`;
}

const SORT_LABELS: [ChannelSort, string][] = [
  ["recent", "Newest"],
  ["name", "Name"],
  ["status", "Status"],
  ["platform", "Platform"],
];

/** Per-row brand assignment select (htmx PUT; toast only — the group regroups on reload). */
function brandSelect(ch: PublicChannel, brands: BrandRow[]): Html {
  const opts = brands.map(
    (b) => html`<option value="${b.key}"${ch.brand_key === b.key ? raw(" selected") : raw("")}>${b.name}</option>`,
  );
  return html`<select class="brand-assign" name="brandKey" aria-label="Assign brand"
    hx-put="/channels/${ch.id}/brand" hx-target="this" hx-swap="none">
    <option value=""${!ch.brand_key ? raw(" selected") : raw("")}>— unassigned —</option>
    ${opts}
  </select>`;
}

function channelAvatar(ch: PublicChannel): string | undefined {
  return ch.profile_picture ?? undefined;
}
function channelHandle(ch: PublicChannel): string | undefined {
  return ch.username ?? undefined;
}

/** The per-card primary action: reconnect when the token is stale, otherwise a quiet "Manage" link. */
function cardAction(ch: PublicChannel): Html {
  if (ch.status === "needs_reauth") return reauthAction(ch);
  return html`<a class="act outline" role="button" href="/channels/${ch.id}">Manage →</a>`;
}

function channelCard(ch: PublicChannel, brands: BrandRow[]): Html {
  const tone = STATUS_META[ch.status].tone;
  const color = platformColor(ch.platform, ch.metadata);
  const name = ch.display_name ?? ch.provider_account_id;
  const handle = channelHandle(ch);
  const handleStr = handle ? (handle.startsWith("@") ? handle : `@${handle}`) : null;
  const handleBit = handleStr && handleStr !== ch.display_name && handleStr !== ch.provider_account_id
    ? html`<span class="acct-handle">${handleStr}</span>`
    : "";
  const idBit = ch.display_name ? html`<span class="acct-id">${ch.provider_account_id}</span>` : "";
  // Real profile picture + a small brand-glyph badge; brand-coloured glyph tile when there's no photo.
  const av = channelAvatar(ch);
  const avatar = av && av.startsWith("https://")
    ? html`<span class="conv-av"><img class="conv-av-i" src="${av}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" /><span class="conv-pg" style="background:${color}">${platformGlyph(ch.platform, 9, ch.metadata)}</span></span>`
    : html`<span class="conv-av"><span class="conv-av-i" style="background:${color}">${platformGlyph(ch.platform, 18, ch.metadata)}</span></span>`;
  return html`<article class="post-card ch-card tone-edge-${tone}">
    <a class="ch-card-head" href="/channels/${ch.id}">
      ${avatar}
      <span class="ch-meta">
        <span class="acct-name">${name}</span>
        ${handleBit}
        ${idBit}
      </span>
      ${statusBadge(ch.status)}
    </a>
    <div class="detail-sub"><span class="mode-tag">${ch.connection_mode}</span>${capabilityBadges(ch)}${messagingConnectionBadge(ch)}</div>
    ${publishingHint(ch)}
    ${lastErrorNote(ch)}
    <div class="ch-foot">${brandSelect(ch, brands)}<span class="ch-foot-act">${cardAction(ch)}</span></div>
  </article>`;
}

/** Group channel cards by owning brand (brands A→Z, then Unassigned). */
function channelGroups(items: PublicChannel[], brands: BrandRow[]): Html {
  const nameByKey = new Map(brands.map((b) => [b.key, b.name] as const));
  const groups = new Map<string, PublicChannel[]>();
  for (const ch of items) {
    const k = ch.brand_key ?? "";
    const arr = groups.get(k);
    if (arr) arr.push(ch);
    else groups.set(k, [ch]);
  }
  const orderedKeys = [...brands]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((b) => b.key)
    .filter((k) => groups.has(k));
  if (groups.has("")) orderedKeys.push("");
  // A lone "Unassigned" group needs no header; brand groups always label themselves.
  const showHeads = orderedKeys.length > 1 || orderedKeys[0] !== "";
  return html`${orderedKeys.map((k) => {
    const list = groups.get(k)!;
    const label = k === "" ? "Unassigned" : (nameByKey.get(k) ?? k);
    const head = showHeads ? html`<div class="cred-subhead">${label} (${list.length})</div>` : "";
    return html`${head}<div class="card-grid">${list.map((ch) => channelCard(ch, brands))}</div>`;
  })}`;
}

const CHANNEL_ERRORS: Record<string, string> = {
  access_denied: "Access denied — you cancelled the connection.",
  missing_params: "The provider returned an incomplete connection response. Please try again.",
  oauth_expired: "The connection session expired — please try again.",
  invalid_state: "This connection attempt expired or is no longer valid. Please start again.",
  no_pages: "No Facebook Pages found. Make sure you manage at least one Page.",
  no_ig_accounts: "No Instagram Business accounts found linked to your Pages.",
  no_gmail_accounts: "No Gmail account was returned. Check access and try again.",
  yt_no_refresh: "YouTube did not grant offline access. Reconnect and approve the requested access.",
  youtube_not_configured: "YouTube isn’t configured on this instance. Ask the instance administrator to set it up.",
  gmail_not_configured: "Gmail isn’t configured on this instance. Ask the instance administrator to set it up.",
  yt_no_channel: "No YouTube channel was found for this Google account.",
  yt_no_access: "Google did not give access to YouTube. Connect again and tick the YouTube permissions.",
  linkedin_limit: "LinkedIn can refresh at most 50 channels per connection, including existing channels. Pause, disable or remove some LinkedIn channels, then reconnect.",
  oauth_failed: "Connection failed. Please try again.",
  scope_unavailable: "The provider's app does not allow the requested permissions. For LinkedIn Company Pages, add the Community Management API product to the LinkedIn app, or connect your profile instead.",
  pro_required: "That channel needs a PRO license.",
  instagram_login_not_configured:
    "Instagram Business Login isn't configured (set INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET).",
};

async function channelsPage(c: Context): Promise<Response> {
  const a = await auth(c);
  if (!a) return c.redirect("/login");
  const ws = a.workspaceId;
  const url = new URL(c.req.url);

  const platformParam = (platformEnum.enumValues as string[]).includes(url.searchParams.get("platform") ?? "") ? url.searchParams.get("platform")! : undefined;
  const showHidden = url.searchParams.get("showHidden") === "1";
  const statusParam = url.searchParams.get("status") || undefined;
  const status = (statusParam && (CHANNEL_STATUSES as string[]).includes(statusParam) ? statusParam : undefined) as ChannelStatus | undefined;
  const q = url.searchParams.get("q")?.trim() || undefined;
  const sortParam = url.searchParams.get("sort") || undefined;
  const sort: ChannelSort = isChannelSort(sortParam) ? sortParam : "recent";
  const sourceId = url.searchParams.get("sourceId") || undefined;
  const errorKey = url.searchParams.get("error") || undefined;
  const connected = url.searchParams.get("connected");
  const connectedCount = url.searchParams.get("count");

  const [{ items, countsByPlatform, countsByStatus, hiddenCount }, brands, lic] = await Promise.all([
    listChannels({ workspaceId: ws, limit: 100, platform: platformParam, status, q, sort, sourceId, showHidden }),
    listBrands(ws),
    getInstanceLicense(),
  ]);

  const platformsForFilter = Object.keys(countsByPlatform).sort();
  const totalChannels = CHANNEL_STATUSES.reduce((n, s) => n + countsByStatus[s], 0);
  const noChannels = totalChannels === 0; // truly empty workspace (vs. none matching a filter)
  const noMatch = !noChannels && items.length === 0;
  const connect: ConnectOpts = {
    canMultiChannel: lic.features.has("multi_channel"),
    canNonMeta: lic.features.has("non_meta_channels"),
    upgradeUrl: lic.upgradeUrl,
    hasFb: items.some((ch) => ch.platform === "facebook" && ch.status !== "disabled"),
    hasIg: items.some((ch) => ch.platform === "instagram" && ch.status !== "disabled"),
  };
  const sources = lic.features.has("managed_connection") ? await countSources(ws) : 0;
  const attention = countsByStatus.needs_reauth;

  return c.html(
    renderPage({
      title: "Channels",
      nav: "channels",
      features: lic.features,
      products: lic.products,
      breadcrumb: noChannels ? "No channels yet" : sourceId ? `${items.length} shown · filtered by source` : `${items.length} shown`,
      body: html`<div class="set-head ch-head">
          <p class="muted">${noChannels ? "No channels yet" : `${totalChannels} connected${attention ? ` · ${attention} need attention` : ""}`}</p>
          <button class="btn btn-primary ch-connect-cta" type="button" onclick="document.getElementById('connect-sheet').showModal()">${icon("plus", "ico", 14)} Connect channel</button>
        </div>
        ${await connectSheet(connect, url.searchParams.get("connect") === "1")}
        ${errorKey ? html`<div class="auth-error">${CHANNEL_ERRORS[errorKey] ?? "Something went wrong."}</div>` : ""}
        ${connected && connectedCount ? html`<div class="notice notice-ok">${connectedCount} ${platformLabel(connected)} account(s) connected.</div>` : ""}
        ${noChannels
          ? html`<section class="panel ch-empty">
              <h2>Connect your first channel</h2>
              <p>Pick a platform. You can add more at any time with “+ Connect channel”.</p>
              ${await connectGroups(connect)}
            </section>`
          : html`${countsHeader(countsByStatus, countsByPlatform, { status, platform: platformParam, showHidden }, hiddenCount)}
            ${filterBar(platformsForFilter, { platform: platformParam, status, q, sort, showHidden })}
            ${noMatch
              ? html`<section class="panel"><div class="empty">
                  <span class="empty-ic">${icon("search", "ico", 20)}</span>
                  <p class="empty-title">No channels match these filters</p>
                  <p class="empty-body">Try a different search, status or platform.</p>
                  <a class="btn btn-secondary" href="${showHidden ? "/channels?showHidden=1" : "/channels"}">Clear filters</a>
                </div></section>`
              : channelGroups(items, brands)}`}
        <details class="panel ch-sources" id="sources"${sources ? raw(" open") : raw("")} x-init="if (location.hash === '#sources') $el.open = true">
          <summary class="panel-head"><h3>Managed connections</h3><span class="muted">${sources ? `${sources} source${sources === 1 ? "" : "s"} · ` : ""}connects all accounts of a Meta Business at once</span></summary>
          <div class="set-body">${await renderSourcesManager(ws)}</div>
        </details>`,
    }),
  );
}

// ── connect a channel (CTA sheet + empty-state tiles) ────────────────────────────────────────

interface ConnectOpts { canMultiChannel: boolean; canNonMeta: boolean; upgradeUrl: string; hasFb: boolean; hasIg: boolean }
interface ConnectTile { platform: string; name: string; does: string; href: string; locked: boolean }

function tileAvatar(platform: string): Html {
  return html`<span class="ct-av" style="background:${platformColor(platform)}">${platformGlyph(platform, 18)}</span>`;
}

function connectTile(t: ConnectTile, upgradeUrl: string): Html {
  const body = html`${tileAvatar(t.platform)}<span><b>${t.name}</b><small>${t.does}</small></span>`;
  if (t.locked) return html`<a class="ct-tile is-locked" href="${upgradeUrl}" target="_blank" rel="noopener" title="Requires a PRO license">${body}<span class="ct-lock">${icon("lock", "ico", 11)} PRO</span></a>`;
  return html`<a class="ct-tile" href="${t.href}">${body}</a>`;
}

/** Telegram has no OAuth: the tile unfolds the BotFather steps and the bot-token form in place. */
function tokenTile(o: ConnectOpts, discord = false): Html {
  const t: ConnectTile = discord ? { platform: "discord", name: "Discord", does: "Publish to a text channel", href: "", locked: !o.canNonMeta } : { platform: "telegram", name: "Telegram bot", does: "Messages to your bot", href: "", locked: !o.canNonMeta };
  if (t.locked) return connectTile(t, o.upgradeUrl);
  return html`<div class="ct-tg" x-data="{ open: false }" :class="{ 'is-open': open }">
    <button class="ct-tile" type="button" @click="open = !open" :aria-expanded="open">${tileAvatar(t.platform)}<span><b>${t.name}</b><small>${t.does}</small></span></button>
    <div class="ct-tg-body" x-show="open" x-cloak>
      ${discord ? discordForm() : html`<p>In Telegram, message <a href="https://t.me/BotFather" target="_blank" rel="noopener">@BotFather</a> → <code>/newbot</code> → copy the bot token. We set up the webhook for you.</p>
      <form class="ct-form" hx-post="/channels/telegram/connect" hx-ext="json-enc" hx-target="find .ct-err" hx-swap="innerHTML"
        @htmx:before-send="$el.elements.token.value = ''">
        <label class="label">Bot token<input class="input" type="password" name="token" placeholder="123456789:AA..." ${SERVICE_SECRET_ATTRS} required /></label>
        <button class="btn btn-primary btn-sm" type="submit">Connect Telegram</button>
        <div class="ct-err" role="alert"></div>
      </form>`}
    </div>
  </div>`;
}

function discordForm(): Html {
  return html`<p>In Discord, open Edit Channel → Integrations → Webhooks, select “New Webhook”, choose a text channel, then “Copy Webhook URL”.</p>
    <form class="ct-form" hx-post="/channels/connect-token" hx-ext="json-enc" hx-target="find .ct-err" hx-swap="innerHTML" @htmx:before-send="$el.elements.token.value = ''" @htmx:after-swap="$event.target.scrollIntoView({ block: 'nearest' })">
      <input type="hidden" name="platform" value="discord" />
      <label class="label">Webhook URL<input class="input" type="password" name="token" aria-describedby="discord-url-error" ${SERVICE_SECRET_ATTRS} required /></label>
      <div class="ct-err" role="alert" id="discord-url-error"></div>
      <button class="btn btn-primary btn-sm" type="submit">Connect Discord</button>
    </form>`;
}

function tiktokTokenForm(): Html {
  return html`<form class="ct-form" hx-post="/channels/connect-token" hx-ext="json-enc" hx-target="find .ct-err" hx-swap="innerHTML" @htmx:before-send="$el.elements.zernio_api_key.value = ''">
      <input type="hidden" name="platform" value="tiktok" />
      <label class="label">API key for multiple TikTok accounts<input class="input" type="password" name="zernio_api_key" ${SERVICE_SECRET_ATTRS} required maxlength="512" /></label>
      <button class="btn btn-primary btn-sm" type="submit">Connect TikTok accounts</button>
      <div class="ct-err" role="status"></div>
    </form>
    <p class="ct-note">By default, connect through this instance's TikTok app using OAuth. Paste a token from another TikTok app only with that app's client key and secret. Tokens refresh automatically; reconnect here with all four values if needed.</p>
    <form class="ct-form" hx-post="/channels/connect-token" hx-ext="json-enc" hx-target="find .ct-err" hx-swap="innerHTML">
      <input type="hidden" name="platform" value="tiktok" />
      <label class="label">Access token<input class="input" type="password" name="access_token" ${SERVICE_SECRET_ATTRS} required maxlength="4096" /></label>
      <label class="label">Refresh token<input class="input" type="password" name="refresh_token" ${SERVICE_SECRET_ATTRS} required maxlength="4096" /></label>
      <label class="label">Issuing app client key<input class="input" name="client_key" autocomplete="off" required maxlength="256" /></label>
      <label class="label">Issuing app client secret<input class="input" type="password" name="client_secret" ${SERVICE_SECRET_ATTRS} required maxlength="4096" /></label>
      <button class="btn btn-primary btn-sm" type="submit">Connect TikTok</button>
      <div class="ct-err" role="alert"></div>
    </form>`;
}

/** Platform tiles grouped as on the mockup. Visibility/lock rules are the old connect buttons':
 *  one FB + one IG on FREE, non-Meta platforms PRO, direct-OAuth publishers only when configured. */
async function connectGroups(o: ConnectOpts): Promise<Html> {
  const ids = ["threads", "tiktok", "linkedin", "x"] as const;
  const configs = await Promise.all(ids.map((id) => getPublishProvider(id).oauthConfig?.()));
  const generic = ids.filter((_, i) => configs[i] != null);
  const pub = (id: (typeof generic)[number], name: string, does: string): ConnectTile[] =>
    generic.includes(id) ? [{ platform: id, name, does, href: `/api/oauth/connect/${id}`, locked: !o.canNonMeta }] : [];
  const group = (label: string, tiles: Html[], after: Html | string = "") =>
    html`<div class="ct-group">${label}</div><div class="ct-tiles">${tiles}</div>${after}`;
  const tile = (t: ConnectTile) => connectTile(t, o.upgradeUrl);
  const freeNote = (o.hasFb || o.hasIg) && !o.canMultiChannel
    ? html`<p class="ct-note">Free includes one Facebook + one Instagram channel. More channels — and Telegram — are PRO.</p>`
    : "";
  return html`${group("Meta", [
      { platform: "facebook", name: "Facebook Page", does: "Publish, Messenger DMs, comments", href: "/api/oauth/facebook", locked: o.hasFb && !o.canMultiChannel },
      { platform: "instagram", name: "Instagram", does: "DMs, comments, publish. One account, no Facebook Page needed", href: "/api/oauth/instagram-login", locked: false },
      { platform: "instagram", name: "Instagram via Facebook", does: "Many accounts at once through their Pages; publish and comments", href: "/api/oauth/instagram", locked: o.hasIg && !o.canMultiChannel },
      ...pub("threads", "Threads", "Publish"),
    ].map(tile), html`${instagramLoginInstructions()}${freeNote}`)}
    ${group("Video and social", [
      { platform: "youtube", name: "YouTube", does: "Upload videos, reply to comments", href: "/api/oauth/youtube", locked: !o.canNonMeta },
      ...pub("tiktok", "TikTok", "Publish videos"),
      ...pub("linkedin", "LinkedIn", "Publish to your profile"),
      ...pub("linkedin", "LinkedIn Company Page", "Publish as your company Pages").map((t) => ({ ...t, href: `${t.href}?pages=1` })),
      ...pub("x", "X", "Publish posts"),
    ].map(tile), html`<details class="ct-adv"><summary>TikTok — Advanced: paste a token</summary>
      ${o.canNonMeta ? tiktokTokenForm() : html`<a href="${o.upgradeUrl}" target="_blank" rel="noopener">Requires a PRO license</a>`}
    </details>`)}
    ${group("Messaging and email", [
      tokenTile(o), tokenTile(o, true),
      tile({ platform: "gmail", name: "Gmail", does: "Inbox and replies by email", href: "/api/oauth/gmail", locked: !o.canNonMeta }),
    ])}`;
}

async function connectSheet(o: ConnectOpts, openOnLoad: boolean): Promise<Html> {
  return html`<dialog class="sheet ch-sheet" id="connect-sheet" aria-labelledby="connect-sheet-title"${openOnLoad ? raw(` x-init="$el.showModal()"`) : raw("")} @click="if ($event.target === $el) $el.close()">
    <div class="sheet-h"><div><h4 id="connect-sheet-title">Connect a channel</h4><p class="muted">Pick a platform. You will sign in on its own page and come back here.</p></div>
      <button type="button" class="btn btn-ghost btn-sm" @click="$el.closest('dialog').close()" aria-label="Close">${icon("close", "ico", 14)}</button></div>
    <div class="sheet-b">
      ${await connectGroups(o)}
      <details class="ct-adv" id="ct-token"><summary>Advanced: connect with a token</summary>
        <form class="ct-form" hx-post="/channels/connect-token" hx-ext="json-enc" hx-target="find .ct-err" hx-swap="innerHTML">
          <label class="label">Platform<select name="platform"><option value="facebook">Facebook</option><option value="instagram">Instagram</option></select></label>
          <label class="label">Long-lived or System User token<input class="input" name="token" placeholder="paste the token" autocomplete="off" required /></label>
          <button class="btn btn-primary btn-sm" type="submit">Connect</button>
          <div class="ct-err" role="alert"></div>
        </form>
      </details>
    </div>
    <div class="sheet-f ct-foot">
      <a href="#sources" onclick="this.closest('dialog').close(); document.getElementById('sources').open = true">Managed connections →</a>
    </div>
  </dialog>`;
}

// ── channel detail ───────────────────────────────────────────────────────────────────────────

function metaRow(label: string, value: Html | string): Html {
  return html`<div class="meta-row"><dt>${label}</dt><dd>${value}</dd></div>`;
}

function tokenExpiry(expires: Date | null): Html {
  if (!expires) return html`<span class="meta-mono">— <small>no expiry</small></span>`;
  const days = (expires.getTime() - Date.now()) / 86400000;
  const expired = days <= 0;
  const near = !expired && days <= TOKEN_WARN_DAYS;
  const tag = expired ? pill("expired", "bad") : near ? pill(relTime(expires), "warn") : pill(relTime(expires), "ok");
  return html`<span class="meta-mono">${localTime(expires)}</span> ${tag}`;
}

function tokenPanel(ch: PublicChannel): Html {
  const reasonRow = ch.needs_reauth_reason ? metaRow("Reauth reason", html`<span class="reason">${ch.needs_reauth_reason}</span>`) : "";
  const lastErrorRow = ch.last_error ? metaRow("Last error", lastErrorNote(ch)) : "";
  return html`<section class="panel">
    <div class="panel-head"><h3>Token</h3></div>
    ${publishingHint(ch)}
    ${messagingHint(ch)}
    <dl class="meta-list">
      ${metaRow("Access token", html`<code class="token-mask">••••••••••••••••</code>`)}
      ${metaRow("Access token expires", tokenExpiry(ch.token_expires_at))}
      ${ch.messaging_connection === "instagram_login"
        ? metaRow("Messaging token expires", tokenExpiry(ch.messaging_token_expires_at)) : ""}
      ${reasonRow}
      ${lastErrorRow}
    </dl>
  </section>`;
}

function ratePanel(rate: { tokens: number; updatedAt: Date } | undefined): Html {
  if (!rate) {
    return html`<section class="panel">
      <div class="panel-head"><h3>Rate limit</h3></div>
      <dl class="meta-list">${metaRow("Bucket", html`<small>No activity yet — bucket unallocated.</small>`)}</dl>
    </section>`;
  }
  const low = rate.tokens <= 5;
  return html`<section class="panel">
    <div class="panel-head"><h3>Rate limit</h3></div>
    <dl class="meta-list">
      ${metaRow("Tokens left", html`<span class="meta-mono">${rate.tokens}</span> ${low ? pill("low", "warn") : ""}`)}
      ${metaRow("Refilled", html`<span class="meta-mono">${relTime(rate.updatedAt)}</span>`)}
    </dl>
  </section>`;
}

function eventTone(type: string): Tone {
  if (type.endsWith(".failed") || type.endsWith(".needs_reauth")) return "bad";
  if (type.endsWith(".data_access_expiring") || type.endsWith(".held")) return "warn";
  if (type.endsWith(".published") || type.endsWith(".sent") || type.endsWith(".reconnected")) return "ok";
  return "info";
}

const HX_HEAD = `hx-target="#ch-detail-head" hx-swap="outerHTML"`;
function actionForm(action: string, label: string, variant: "secondary" | "danger", confirmMsg?: string): Html {
  const hxConfirm = confirmMsg ? raw(` hx-confirm="${confirmMsg}" data-confirm-label="${label}"`) : raw("");
  return html`<form method="post" action="${action}" hx-post="${action}" ${raw(HX_HEAD)}${hxConfirm}>${btn({ label, variant })}</form>`;
}

function reconnectControl(ch: PublicChannel): Html {
  if (ch.platform === "discord" && ch.status === "needs_reauth") return btn({ label: "Reconnect", href: "#reconnect-discord", variant: "primary", icon: "reconnect" });
  const href = reconnectHref(ch);
  if (ch.connection_mode === "derived") return btn({ label: "Reconnect master", href, variant: "primary", icon: "reconnect" });
  if (ch.connection_mode === "oauth") return btn({ label: "Reconnect", href, variant: "primary", icon: "reconnect" });
  return html``;
}

/** A3: clarify what "Reconnect" does for an `instagram_login` channel. `reconnectHref` routes these to
 *  the IG-Login flow (re-mints the 60-day messaging token — the realistic reauth; FB page tokens are
 *  effectively permanent). But that value is also true for a COMBINED Facebook-page + IG-Login channel,
 *  where one button would misleadingly imply Facebook publishing is also fixed. So when Facebook
 *  publishing is also affected on such a channel, point the operator at the Facebook reauth too.
 *  Empty for non-`instagram_login` channels (incl. `facebook_only` and plain Facebook). */
export function reconnectNote(ch: PublicChannel): Html {
  if (ch.messaging_connection !== "instagram_login") return html``;
  return html`<div class="notice notice-info" style="flex-basis:100%">
    Reconnecting re-mints Instagram messaging. If this is a combined Facebook + Instagram channel and
    Facebook publishing is also affected, <a href="/api/oauth/instagram">reconnect Facebook</a> too.
  </div>`;
}

function actionBar(ch: PublicChannel, waiting: number): Html {
  const back = `/channels/${ch.id}`;
  const history = ch.platform === "youtube" ? " Its conversations and statistics are deleted within 7 days."
    : `${can(ch, "dm") || can(ch, "comment_reply") ? " Its conversations stay in the inbox, but you cannot reply until you connect it again." : ""}${
      can(ch, "insights") ? " We stop collecting statistics and keep past data." : ""}`;
  const remove = actionForm(`${back}/remove`, "Remove", "danger", `Remove this channel? It stops publishing and leaves the list.${history}${waiting
    ? ` ${waiting} scheduled ${waiting === 1 ? "post" : "posts"} on it will not be published while it is removed.` : ""}`);
  const hideToggle = ch.hidden_at ? actionForm(`${back}/unhide`, "Unhide", "secondary") : actionForm(`${back}/hide`, "Hide", "secondary");
  if (ch.status === "disabled") {
    return html`<div class="action-bar">${actionForm(`${back}/enable`, "Enable", "secondary")}${hideToggle}${remove}</div>`;
  }
  const pauseOrResume = ch.status === "paused"
    ? actionForm(`${back}/resume`, "Resume", "secondary")
    : actionForm(`${back}/pause`, "Pause", "secondary");
  return html`<div class="action-bar">
    ${reconnectControl(ch)}
    ${reconnectNote(ch)}
    ${actionForm(`${back}/health-check`, "Health-check", "secondary")}
    ${pauseOrResume}
    ${hideToggle}
    ${actionForm(`${back}/disable`, "Disable", "danger", "Disable this channel? It will stop publishing until you enable it.")}
    ${remove}
  </div>`;
}

const CH_DISCLOSURE_LABELS: Array<[string, string]> = [
  ["", "Not set — inherit the brand's"],
  ["none", "No AI — nothing to disclose"],
  ["ai_assisted", "AI-assisted — AI used in production"],
  ["ai_generated", "AI-generated — realistic AI content"],
];

/**
 * AIDISC2: per-channel AI declaration — the middle layer of the post → channel → brand cascade, for
 * when one platform's output differs from the rest of the brand's. Most operators should set this on
 * the BRAND instead (one material goes out to every channel of a brand); this is the exception hatch.
 */
function aiDisclosurePanel(ch: PublicChannel, oob = false): Html {
  const cur = ch.default_ai_disclosure ?? "";
  return html`<section class="panel" id="ai-disclosure-panel"${oob ? raw(' hx-swap-oob="true"') : raw("")}>
    <div class="panel-head"><h3>AI disclosure</h3></div>
    <div class="set-body">
      <p class="set-lead">
        Declared for posts on this channel that don't set their own. Overrides the brand's default;
        leave unset to inherit it. Sets the platform's native AI flag where one exists and puts the
        line at the start of the caption.
      </p>
      <form class="panel-form" method="post" action="/channels/${ch.id}/ai-disclosure"
        hx-post="/channels/${ch.id}/ai-disclosure" hx-target="#ch-detail-head" hx-swap="outerHTML"
        x-data="{ disc: '${cur}' }">
        <select name="level" aria-label="Default AI disclosure" x-model="disc" style="width:100%">
          ${CH_DISCLOSURE_LABELS.map(([v, label]) => html`<option value="${v}"${cur === v ? raw(" selected") : raw("")}>${label}</option>`)}
        </select>
        <input name="note" value="${ch.default_ai_disclosure_note ?? ""}" maxlength="255"
          aria-label="Disclosure line shown in the caption"
          placeholder="Standard wording used when a level is set"
          x-show="disc === 'ai_assisted' || disc === 'ai_generated'" x-cloak
          style="width:100%;margin-top:6px;font:inherit" />
        ${btn({ label: "Save AI disclosure", variant: "secondary", size: "sm" })}
      </form>
    </div>
  </section>`;
}

function publishTargetPanel(ch: PublicChannel, oob = false): Html {
  if (ch.platform !== "telegram") return html``;
  return html`<section class="panel" id="publish-target-panel"${oob ? raw(' hx-swap-oob="true"') : raw("")}>
    <div class="panel-head"><h3>Publish to</h3></div>
    <div class="set-body">
      <p class="set-lead">
        Channel or group where PostStack publishes scheduled posts. Add the bot as an administrator of the
        channel with permission to post messages first. ${ch.publish_target ? html`Currently <strong>${ch.publish_target}</strong>.` : "Not set — this bot only serves the inbox."}
      </p>
      <form class="panel-form" method="post" action="/channels/${ch.id}/publish-target"
        hx-post="/channels/${ch.id}/publish-target" hx-target="#ch-detail-head" hx-swap="outerHTML">
        <input name="target" value="${ch.publish_target ?? ""}" maxlength="64" placeholder="@my_channel or -1001234567890"
          aria-label="Publish to (Telegram @username or chat id)" style="width:100%;font:inherit" />
        <p class="card-hint">Leave empty to stop publishing.</p>
        ${btn({ label: "Save publish target", variant: "secondary", size: "sm" })}
      </form>
    </div>
  </section>`;
}

/** FIRSTCOMMENT1: per-channel default first-comment editor (shown only for platforms that can
 *  comment on their own posts). The per-post override travels on the publish request, not here. */
function firstCommentPanel(ch: PublicChannel, licensed: boolean, upgradeUrl: string, oob = false): Html {
  const commenter = firstCommenter(ch.platform);
  if (!commenter) return html``;
  // Same out-of-band pattern as the Auto-Story panel: the control lives here, not in #ch-detail-head,
  // so the save action re-renders this panel in place (reflecting the saved value), no page reload.
  const allow = commenter.scope && ch.connection_mode === "oauth" && !grantedScopes(ch.metadata)?.includes(commenter.scope)
    ? html`<p class="set-lead">Comments need one more Threads permission. Allow it once, then reconnecting keeps it.</p>
      <p><a class="btn btn-secondary btn-sm" href="${allowCommentsHref(ch.platform)}">Allow comments on Threads</a></p>`
    : "";
  const body = licensed
    ? html`${allow}<p class="set-lead">
        Auto-posted as the first comment under every post published to this channel
        (e.g. “link in the comments 👇”). Leave empty to turn it off.
        ${commenter.limit ? `Up to ${commenter.limit.max} characters.` : ""} ${commenter.note ?? ""}
      </p>
      <form class="panel-form" method="post" action="/channels/${ch.id}/first-comment"
        hx-post="/channels/${ch.id}/first-comment" hx-target="#ch-detail-head" hx-swap="outerHTML">
        <textarea class="textarea" name="firstComment" rows="3" maxlength="2000"
          placeholder="e.g. Grab the free guide → https://…"
          aria-label="Default first comment">${ch.default_first_comment ?? ""}</textarea>
        ${btn({ label: "Save first comment", variant: "secondary", size: "sm" })}
      </form>`
    : html`<p class="set-lead">
        Auto-post a first comment (e.g. “link in the comments 👇”) under every post published to this channel.
      </p>
      <a class="btn btn-secondary btn-sm" href="${upgradeUrl}" target="_blank" rel="noopener" style="opacity:.85" title="Requires a PRO license">${icon("lock", "ico", 13)} First comment (PRO)</a>`;
  return html`<section class="panel" id="first-comment-panel"${oob ? raw(' hx-swap-oob="true"') : raw("")}>
    <div class="panel-head"><h3>First comment</h3></div>
    <div class="set-body">${body}</div>
  </section>`;
}

/** Whether the channel's platform can publish a Story (STORY1). Duck-typed off the PUBLISH provider
 *  so a new Story-capable platform lights up the panel automatically. */
function platformSupportsStory(platform: string): boolean {
  try {
    return getProviderForPlatform(platform).publishStory != null;
  } catch {
    return false;
  }
}

const FACEBOOK_REEL_STORY_DOCS_URL =
  "https://github.com/jurczykpawel/poststack/blob/main/docs/STORIES.md#facebook-adds-a-shortened-reel-preview-to-your-story";

/** FBSTORY1: Facebook can share every new reel of a Page to its Story as a cut-off preview. That is a
 *  Page setting in Business Suite the Graph API cannot read or change, so we only point at the Page's
 *  reel composer (built from the stored page id, no API call) and the guide. Shown regardless of the
 *  PRO license: Facebook does it whether or not PostStack's auto-Story is on. */
function facebookReelStoryHint(ch: PublicChannel): Html {
  if (ch.platform !== "facebook") return html``;
  const composerUrl = `https://business.facebook.com/latest/reels_composer/?asset_id=${encodeURIComponent(ch.provider_account_id)}`;
  return html`<p class="card-hint" data-fb-reel-story-hint>
    Seeing a cut-off reel with “Watch video” in this Page’s Story? Facebook adds it itself when the Page’s
    “Share to Facebook story” setting is on.
    <a href="${composerUrl}" target="_blank" rel="noopener">Check it in the reel composer</a>
    (add any video, go to Share, no need to publish) ·
    <a href="${FACEBOOK_REEL_STORY_DOCS_URL}" target="_blank" rel="noopener">How to turn it off</a>
  </p>`;
}

function storyPanel(ch: PublicChannel, licensed: boolean, upgradeUrl: string, oob = false): Html {
  if (!platformSupportsStory(ch.platform)) return html``;
  const on = ch.default_auto_story;
  // The toggle lives in THIS panel (not in #ch-detail-head), so the action's response re-renders it
  // out-of-band (hx-swap-oob) — the button label + status flip in place, no page reload.
  const body = licensed
    ? html`<p class="set-lead">
        Auto-publish a Story about every post published to this
        channel. ${on ? "Currently on." : "Currently off."}
      </p>
      <form class="panel-form" method="post" action="/channels/${ch.id}/auto-story"
        hx-post="/channels/${ch.id}/auto-story" hx-target="#ch-detail-head" hx-swap="outerHTML">
        <input type="hidden" name="enabled" value="${on ? "0" : "1"}" />
        ${btn({ label: on ? "Turn off auto-Story" : "Turn on auto-Story", variant: on ? "danger" : "secondary", size: "sm" })}
      </form>
      <form class="panel-form" method="post" action="/channels/${ch.id}/auto-story-mode" hx-post="/channels/${ch.id}/auto-story-mode" hx-target="#ch-detail-head" hx-swap="outerHTML">
        <label class="fld"><span>Default Story mode</span><select name="mode" aria-label="Default Story mode">
          <option value="card" ${ch.default_auto_story_mode === "card" ? "selected" : ""}>Generated card</option>
          <option value="media" ${ch.default_auto_story_mode === "media" ? "selected" : ""}>Post media (first item)</option>
        </select></label>
        <p class="card-hint">Post media falls back to a generated card when Story limits are not met.</p>
        ${btn({ label: "Save Story mode", variant: "secondary", size: "sm" })}
      </form>`
    : html`<p class="set-lead">
        Auto-publish a Story about every post published to this channel.
      </p>
      <a class="btn btn-secondary btn-sm" href="${upgradeUrl}" target="_blank" rel="noopener" style="opacity:.85" title="Requires a PRO license">${icon("lock", "ico", 13)} Auto-Story (PRO)</a>`;
  return html`<section class="panel" id="story-panel"${oob ? raw(' hx-swap-oob="true"') : raw("")}>
    <div class="panel-head"><h3>Auto-Story</h3></div>
    <div class="set-body">${body}${facebookReelStoryHint(ch)}</div>
  </section>`;
}

/** AIDRAFT1/ADPROMPT3 (Task 8): per-channel AI-draft settings (PRO). Two INDEPENDENT toggles enable
 *  drafting per reply surface (a comment with only the DM one on replies privately — "comment
 *  SŁOWO, get a link on priv"; only the public one on replies publicly; both on replies both ways; a
 *  genuine DM only ever consults the DM toggle), an optional prompt override per surface (blank
 *  inherits the workspace default), and two ADVANCED auto-send toggles that send a high-confidence
 *  draft WITHOUT manual approval. Mirrors the first-comment/auto-story out-of-band pattern: the form
 *  posts to /channels/:id/ai-draft, which re-renders #ch-detail-head and refreshes THIS panel
 *  out-of-band. Every dynamic value is escaped by `html`` (the saved prompt is operator text but
 *  escaped anyway). */
/** One "on/off" checkbox row, shared by the enable and autosend toggle pairs below (DRY — four
 *  toggles, one markup shape). */
function aiDraftToggle(name: string, label: Html, checked: boolean): Html {
  return html`<label class="compose-toggle">
    <input type="checkbox" name="${name}" value="1" ${checked ? raw("checked") : raw("")} />
    <span>${label}</span>
  </label>`;
}

/** One prompt-override textarea, shared by the DM and public-comment fields (DRY — same shape,
 *  different name/label/value). */
function aiDraftPromptField(name: string, label: string, ariaLabel: string, value: string | null): Html {
  return html`<label class="fld" style="margin-top:.6rem"><span>${label} <small>— blank inherits the workspace default, then the built-in default below</small></span>
    <textarea name="${name}" rows="3" maxlength="4000"
      placeholder="Inherit workspace default"
      aria-label="${ariaLabel}"
      style="width:100%;resize:vertical;font:inherit">${value ?? ""}</textarea>
  </label>`;
}

export function aiDraftPanel(ch: PublicChannel, licensed: boolean, upgradeUrl: string, oob = false, aiConfigured = true): Html {
  const body = licensed
    ? html`${aiConfigured ? html`` : aiUnconfiguredBanner("AI drafts")}
      <p class="set-lead">
        When enabled, ${BRAND.name} drafts an AI reply for new activity on this channel and parks it here
        for your approval. Leave a prompt blank to inherit the workspace default.
      </p>
      <form class="panel-form" method="post" action="/channels/${ch.id}/ai-draft"
        hx-post="/channels/${ch.id}/ai-draft" hx-target="#ch-detail-head" hx-swap="outerHTML">
        ${aiDraftToggle("dmEnabled", html`Draft AI replies for direct messages`, ch.ai_draft_dm_enabled)}
        ${aiDraftToggle("publicEnabled", html`Draft AI replies for public comments`, ch.ai_draft_public_enabled)}
        ${aiDraftPromptField("promptDm", "DM prompt override", "AI-draft DM prompt override", ch.ai_draft_prompt_dm)}
        ${aiDraftPromptField("promptPublic", "Public comment prompt override", "AI-draft public comment prompt override", ch.ai_draft_prompt_public)}
        <p class="muted" style="font-size:.72rem;margin:.2rem 0 0">Built-in default (used when both are blank): <span class="mono">${DEFAULT_DRAFT_PROMPT}</span></p>
        ${aiDraftToggle("autosendDm", html`Auto-send DM drafts <small>(advanced — sends without review (no approval))</small>`, ch.ai_draft_autosend_dm)}
        ${aiDraftToggle("autosendPublic", html`Auto-send public drafts <small>(advanced — sends without review (no approval))</small>`, ch.ai_draft_autosend_public)}
        ${btn({ label: "Save AI-draft settings", variant: "secondary", size: "sm" })}
      </form>`
    : html`<p class="set-lead">
        Draft AI replies for new messages and comments on this channel, parked here for your approval.
      </p>
      <a class="btn btn-secondary btn-sm" href="${upgradeUrl}" target="_blank" rel="noopener" style="opacity:.85" title="Requires a PRO license">${icon("lock", "ico", 13)} AI-drafted replies (PRO)</a>`;
  return html`<section class="panel" id="ai-draft-panel"${oob ? raw(' hx-swap-oob="true"') : raw("")}>
    <div class="panel-head"><h3>AI-drafted replies</h3></div>
    <div class="set-body">${body}</div>
  </section>`;
}

/** Gmail-channel ingest filter panel — shown only for Gmail channels.
 *  Saves gmail_query via POST /api/v1/channels/:id/gmail-filter. */
function gmailFilterPanel(ch: PublicChannel, oob = false): Html {
  if (ch.platform !== "gmail") return html``;
  return html`<section class="panel" id="gmail-filter-panel"${oob ? raw(' hx-swap-oob="true"') : raw("")}>
    <div class="panel-head"><h3>Ingest filter</h3></div>
    <div class="set-body">
      <p class="set-lead">
        Gmail search query that controls which messages ${BRAND.name} pulls in.
        Leave empty to use the default (<code>in:inbox</code>).
        Mail from the last 3 days that starts matching later (for example a label added afterwards)
        is also picked up. Changing the filter never imports older mail.
      </p>
      <form class="panel-form" method="post" action="/channels/${ch.id}/gmail-filter"
        hx-post="/channels/${ch.id}/gmail-filter" hx-target="#ch-detail-head" hx-swap="outerHTML">
        <input name="query" type="text" maxlength="1000"
          placeholder="e.g. label:Support from:vip@x.com"
          value="${ch.gmail_query ?? ""}"
          aria-label="Gmail ingest query"
          style="width:100%;font:inherit" />
        ${btn({ label: "Save filter", variant: "secondary", size: "sm" })}
      </form>
    </div>
  </section>`;
}

function manualReconnectForm(ch: PublicChannel): Html {
  if (ch.connection_mode !== "manual_token") return html``;
  if (ch.platform === "discord") return html`<section class="panel" id="reconnect-discord"><div class="panel-head"><h3>Reconnect Discord</h3></div><div class="set-body">${discordForm()}</div></section>`;
  if (isZernioChannel(ch)) return html`<section class="panel"><div class="panel-head"><h3>Reconnect through the API</h3></div><div class="set-body"><p class="set-lead">This channel was connected through the API. To replace its key, connect it the same way again.</p></div></section>`;
  if (ch.platform === "tiktok") return html`<section class="panel"><div class="panel-head"><h3>Reconnect TikTok</h3></div><div class="set-body">${tiktokTokenForm()}</div></section>`;
  return html`<section class="panel">
    <div class="panel-head"><h3>Reconnect</h3></div>
    <div class="set-body">
      <p class="set-lead">Paste a fresh long-lived / System User token to reconnect this channel.</p>
      <form class="connect-form" method="post" action="/channels/${ch.id}/reconnect">
        <input class="input" name="token" placeholder="paste long-lived / System User token" required />
        ${btn({ label: "Reconnect", variant: "primary", size: "sm", icon: "reconnect" })}
      </form>
    </div>
  </section>`;
}

async function detailHead(workspaceId: string, ch: PublicChannel): Promise<Html> {
  const [{ n: waiting }] = await db.select({ n: count() }).from(deliveriesTbl).where(and(
    eq(deliveriesTbl.workspace_id, workspaceId), eq(deliveriesTbl.channel_id, ch.id), inArray(deliveriesTbl.status, ["scheduled", "held"]),
  ));
  const name = ch.display_name ?? ch.provider_account_id;
  const statusTone = STATUS_META[ch.status].tone;
  const av = channelAvatar(ch);
  const avatar = av && av.startsWith("https://")
    ? html`<img class="detail-avatar" src="${av}" alt="" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
    : "";
  const handle = channelHandle(ch);
  const handleStr = handle ? (handle.startsWith("@") ? handle : `@${handle}`) : null;
  const handleBit = handleStr ? html`<code class="detail-handle">${handleStr}</code>` : "";
  return html`<section class="detail-head tone-edge-${statusTone}" id="ch-detail-head">
    <div class="detail-id">
      <span class="detail-glyph">${avatar}${platformCell(ch.platform, ch.metadata)}</span>
      <div class="detail-name">
        <h2>${name}</h2>
        <div class="detail-sub">
          ${statusBadge(ch.status)}
          <span class="mode-tag">${ch.connection_mode}</span>
          ${capabilityBadges(ch)}
          ${messagingConnectionBadge(ch)}
          ${handleBit}
          ${ch.provider_account_id === ch.display_name ? "" : html`<code class="detail-acct">${ch.provider_account_id}</code>`}
        </div>
        <details class="ch-rename">
          <summary>Rename</summary>
          <form class="ch-rename-form" method="post" action="/channels/${ch.id}/rename"
            hx-post="/channels/${ch.id}/rename" hx-target="#ch-detail-head" hx-swap="outerHTML">
            <input name="displayName" value="${ch.display_name ?? ""}" placeholder="Display name" aria-label="Channel display name" required maxlength="200" />
            ${btn({ label: "Save", variant: "secondary", size: "sm" })}
          </form>
        </details>
      </div>
    </div>
    ${actionBar(ch, waiting)}
  </section>`;
}

async function channelDetailPage(c: Context): Promise<Response> {
  const a = await auth(c);
  if (!a) return c.redirect("/login");
  const id = c.req.param("id");
  if (!id || !UUID_RE.test(id)) return c.text("not found", 404);
  const ch = await getChannel(a.workspaceId, id);
  if (!ch) return c.text("not found", 404);

  const [rate, posts, events] = await Promise.all([
    getChannelRateState(a.workspaceId, id),
    listDeliveries({ workspaceId: a.workspaceId, limit: 10, channelId: id }),
    db.query.events.findMany({
      where: and(eq(eventsTbl.workspace_id, a.workspaceId), eq(eventsTbl.subject_id, id)),
      orderBy: [desc(eventsTbl.created_at)],
      limit: 10,
    }),
  ]);

  const name = ch.display_name ?? ch.provider_account_id;
  const lic = await getInstanceLicense();
  const [aiConfigured, insightsPanel] = await Promise.all([isAiConfigured(), channelInsightsPanel(a.workspaceId, ch, lic.features.has("insights"))]);
  // Per-channel activity stats — PRO (reuses contacts_crm: knowing your audience/volume).
  const canStats = lic.features.has("contacts_crm");
  const stats = canStats
    ? await (async () => {
        const [conv, msg, cmt, posts] = await Promise.all([
          db.select({ n: count() }).from(conversationsTbl).where(eq(conversationsTbl.channel_id, id)),
          db.select({ n: count() }).from(messagesTbl).innerJoin(conversationsTbl, eq(conversationsTbl.id, messagesTbl.conversation_id)).where(eq(conversationsTbl.channel_id, id)),
          db.select({ n: count() }).from(commentLogsTbl).where(eq(commentLogsTbl.channel_id, id)),
          db.select({ n: count() }).from(deliveriesTbl).where(and(eq(deliveriesTbl.channel_id, id), eq(deliveriesTbl.status, "sent"))),
        ]);
        return { conversations: conv[0]?.n ?? 0, messages: msg[0]?.n ?? 0, comments: cmt[0]?.n ?? 0, posts: posts[0]?.n ?? 0 };
      })()
    : null;

  const postRows = posts.items.length
    ? posts.items.map((p) => html`<a class="rec-row" href="/queue">
        <span class="rec-time">${relTime(p.created_at)}</span>
        <span class="rec-fmt">${p.format}</span>
        ${statusBadge(p.status)}
      </a>`)
    : html`<div class="rec-empty"><small>No posts for this channel yet.</small></div>`;

  const eventRows = events.length
    ? events.map((e) => html`<div class="feed-row">
        ${dot(eventTone(e.type))}
        <span class="feed-main"><span class="feed-type">${e.type}</span></span>
        <span class="feed-time">${relTime(e.created_at)}</span>
      </div>`)
    : html`<div class="rec-empty"><small>No events recorded for this channel.</small></div>`;

  return c.html(
    renderPage({
      title: name,
      nav: "channels",
      features: lic.features,
      products: lic.products,
      breadcrumb: `Channels / ${name}`,
      primaryAction: btn({ label: "All channels", href: "/channels", variant: "ghost" }),
      body: html`${await detailHead(a.workspaceId, ch)}
        <div class="action-bar" style="margin:.5rem 0">
          ${hasInbox(ch) ? btn({ label: "View inbox", href: `/inbox?channel=${ch.id}`, variant: "secondary" }) : ""}
          ${btn({ label: "Published posts", href: `/queue?channel=${ch.id}`, variant: "secondary" })}
        </div>
        ${stats
          ? html`<section class="panel"><div class="panel-head"><h3>Stats</h3></div>
              <div class="set-body" style="display:flex;flex-wrap:wrap;gap:1.5rem">
                <div><div class="kpi-n">${stats.posts}</div><div class="kpi-l">Posts published</div></div>
                ${hasInbox(ch) ? html`<div><div class="kpi-n">${stats.conversations}</div><div class="kpi-l">Conversations</div></div>
                <div><div class="kpi-n">${stats.messages}</div><div class="kpi-l">Messages</div></div>
                <div><div class="kpi-n">${stats.comments}</div><div class="kpi-l">Comments</div></div>` : ""}
              </div></section>`
          : html`<section class="panel"><div class="set-body"><p class="set-lead" style="margin:0">${icon("lock", "ico", 13)} Channel stats (posts & messages) are a PRO feature.</p></div></section>`}
        ${insightsPanel}
        ${publishTargetPanel(ch)}
        ${firstCommentPanel(ch, lic.features.has("first_comment"), lic.upgradeUrl)}
        ${aiDisclosurePanel(ch)}
        ${storyPanel(ch, lic.features.has("auto_story"), lic.upgradeUrl)}
        ${can(ch, "dm") || can(ch, "comment_reply") ? aiDraftPanel(ch, lic.features.has("ai_draft"), lic.upgradeUrl, false, aiConfigured) : ""}
        ${gmailFilterPanel(ch)}
        <div class="detail-grid">${tokenPanel(ch)}${ratePanel(rate)}</div>
        <div class="detail-grid">
          <section class="panel">
            <div class="panel-head"><h3>Recent posts</h3><a class="panel-more" href="/queue?channel=${ch.id}">Queue →</a></div>
            <div class="panel-body">${postRows}</div>
          </section>
          <section class="panel">
            <div class="panel-head"><h3>Event history</h3><a class="panel-more" href="/activity?source=events">Events →</a></div>
            <div class="panel-body">${eventRows}</div>
          </section>
        </div>
        ${manualReconnectForm(ch)}`,
    }),
  );
}

export function registerChannels(r: Hono, guard: MiddlewareHandler): void {
  r.get("/channels", guard, channelsPage);
  registerChannelPick(r, guard);
  r.get("/channels/:id", guard, channelDetailPage);

  // Operational actions: perform via the service, then respond (303 no-JS / detail-head swap + toast for HTMX).
  // `oob` lets a route whose control lives OUTSIDE #ch-detail-head (e.g. the Auto-Story panel) return
  // an extra out-of-band fragment so that panel refreshes in place too — no full page reload.
  function action(
    run: (ws: string, id: string, c: Context) => Promise<unknown>,
    toast: (ch: PublicChannel) => string,
    oob?: (ch: PublicChannel) => Html,
    feature?: Feature,
    errorToast = false,
  ) {
    return async (c: Context) => {
      const a = await auth(c);
      if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
      const id = c.req.param("id");
      if (!id || !UUID_RE.test(id)) return c.text("not found", 404);
      // PRO gate (defense-in-depth): the UI hides the control when unlicensed, but block the endpoint
      // too so it can't be toggled out-of-band on a free instance.
      if (feature && !(await hasFeature(feature))) return c.text(proMessage(feature), 402);
      try {
        await run(a.workspaceId, id, c);
      } catch (err) {
        if (err instanceof ApiError && errorToast && isHtmx(c)) { toastHeader(c, "bad", err.message); return c.body(null, 204); }
        if (err instanceof ApiError) return c.text(err.message, err.status as 400);
        throw err;
      }
      if (!isHtmx(c)) return c.redirect(`/channels/${id}`, 303);
      const ch = await getChannel(a.workspaceId, id);
      if (!ch) return c.text("not found", 404);
      const tone: ToastTone = ch.status === "active" ? "ok" : ch.status === "needs_reauth" ? "warn" : "info";
      toastHeader(c, tone, toast(ch));
      return c.html(html`${await detailHead(a.workspaceId, ch)}${oob ? oob(ch) : ""}`);
    };
  }

  r.post("/channels/:id/health-check", guard, action((ws, id) => runHealthCheck(ws, id), (ch) =>
    ({
      active: "Health check passed",
      needs_reauth: "Health check: channel needs reauth",
      paused: "Health check: the channel is paused. Resume it to publish.",
      disabled: "Health check: the channel is disabled. Enable it to publish.",
    })[ch.status]));
  r.post("/channels/:id/pause", guard, action((ws, id) => setChannelStatus(ws, id, "paused"), () => "Channel paused"));
  r.post("/channels/:id/resume", guard, action((ws, id) => setChannelStatus(ws, id, "active"), () => "Channel resumed", undefined, undefined, true));
  r.post("/channels/:id/disable", guard, action((ws, id) => setChannelStatus(ws, id, "disabled"), () => "Channel disabled"));
  r.post("/channels/:id/enable", guard, action((ws, id) => setChannelStatus(ws, id, "active"), () => "Channel enabled", undefined, undefined, true));
  r.post("/channels/:id/rename", guard, action(async (ws, id, c) => {
    const form = await c.req.parseBody();
    await setChannelDisplayName(ws, id, String(form.displayName ?? ""));
  }, () => "Name updated"));
  r.post("/channels/:id/publish-target", guard, action(async (ws, id, c) => {
    const form = await c.req.parseBody();
    await setChannelPublishTarget(ws, id, String(form.target ?? ""));
  }, (ch) => ch.publish_target ? "Publish target saved" : "Publishing turned off", (ch) => publishTargetPanel(ch, true), undefined, true));
  r.post("/channels/:id/first-comment", guard, action(async (ws, id, c) => {
    const form = await c.req.parseBody();
    await setChannelDefaultFirstComment(ws, id, String(form.firstComment ?? ""));
  }, (ch) => ch.default_first_comment ? "First comment saved" : "First comment turned off",
    (ch) => firstCommentPanel(ch, true, "", true), "first_comment", true));
  r.post("/channels/:id/ai-disclosure", guard, action(async (ws, id, c) => {
    const form = await c.req.parseBody();
    const raw = String(form.level ?? "");
    const level = raw === "none" || raw === "ai_assisted" || raw === "ai_generated" ? raw : null;
    await setChannelDefaultAiDisclosure(ws, id, level, String(form.note ?? ""));
  }, (ch) => ch.default_ai_disclosure ? "AI disclosure saved" : "AI disclosure cleared",
    // Deliberately NOT license-gated: this is a legal-compliance control (EU AI Act Art. 50), not a
    // premium feature. Everything else on this page passes a feature name here; this one must not.
    (ch) => aiDisclosurePanel(ch, true)));
  r.post("/channels/:id/auto-story", guard, action(async (ws, id, c) => {
    const form = await c.req.parseBody();
    await setChannelDefaultAutoStory(ws, id, String(form.enabled ?? "") === "1");
  }, (ch) => ch.default_auto_story ? "Auto-Story turned on" : "Auto-Story turned off",
    (ch) => storyPanel(ch, true, "", true), "auto_story"));
  r.post("/channels/:id/auto-story-mode", guard, action(async (ws, id, c) => {
    const form = await c.req.parseBody();
    const mode = String(form.mode ?? "");
    if (mode !== "card" && mode !== "media") throw new ApiError("validation_error", "Invalid Story mode", 422);
    await setChannelDefaultAutoStory(ws, id, undefined, mode);
  }, () => "Story mode saved", (ch) => storyPanel(ch, true, "", true), "auto_story"));
  r.post("/channels/:id/gmail-filter", guard, action(async (ws, id, c) => {
    const form = await c.req.parseBody();
    const q = String(form.query ?? "").slice(0, 1000);
    await setChannelGmailQuery(ws, id, q);
  }, (ch) => ch.gmail_query ? "Filter saved" : "Filter cleared",
    (ch) => gmailFilterPanel(ch, true), undefined, true));
  // AIDRAFT1 (Task 8): persist per-channel AI-draft settings. Dedicated handler (not the generic
  // `action()`) because it needs feature-specific status codes: free → 403 (no write), invalid
  // target → 422, foreign channel → 404. PRO gate enforced server-side (defense-in-depth: the UI
  // hides the form on a free instance, but a forged POST is refused here too).
  r.post("/channels/:id/ai-draft", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const id = c.req.param("id");
    if (!id || !UUID_RE.test(id)) return c.text("not found", 404);
    if (!(await hasFeature("ai_draft"))) {
      if (isHtmx(c)) toastHeader(c, "warn", "AI-drafted replies are a PRO feature.");
      return c.text(proMessage("ai_draft"), 403);
    }
    // Ownership first — a foreign / missing id is a 404 before we read the body.
    if (!(await getChannel(a.workspaceId, id))) return c.text("not found", 404);
    const form = await c.req.parseBody();
    await setChannelAiDraftSettings(a.workspaceId, id, {
      dmEnabled: String(form.dmEnabled ?? "") === "1",
      publicEnabled: String(form.publicEnabled ?? "") === "1",
      promptDm: String(form.promptDm ?? ""),
      promptPublic: String(form.promptPublic ?? ""),
      autosendDm: String(form.autosendDm ?? "") === "1",
      autosendPublic: String(form.autosendPublic ?? "") === "1",
    });
    const ch = await getChannel(a.workspaceId, id);
    if (!ch) return c.text("not found", 404);
    if (!isHtmx(c)) return c.redirect(`/channels/${id}`, 303);
    toastHeader(c, "ok", "AI-draft settings saved");
    return c.html(html`${await detailHead(a.workspaceId, ch)}${aiDraftPanel(ch, true, "", true, await isAiConfigured())}`);
  });

  r.post("/channels/:id/hide", guard, action((ws, id) => setChannelHidden(ws, id, true), () => "Channel hidden"));
  r.post("/channels/:id/unhide", guard, action((ws, id) => setChannelHidden(ws, id, false), () => "Channel unhidden"));
  r.post("/channels/:id/reconnect", guard, action(async (ws, id, c) => {
    const token = String((await c.req.parseBody()).token ?? "").trim();
    if (!token) throw new ApiError("invalid_request", "Token is required", 400);
    await reconnectManualToken(ws, id, token);
  }, () => "Channel reconnected"));

  // Remove = soft delete → list leaves; HTMX redirects to the list with a toast.
  r.post("/channels/:id/remove", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const id = c.req.param("id");
    if (!id || !UUID_RE.test(id)) return c.text("not found", 404);
    try {
      await deleteChannel(a.workspaceId, id);
    } catch (err) {
      if (err instanceof ApiError) return c.text(err.message, err.status as 400);
      throw err;
    }
    if (!isHtmx(c)) return c.redirect("/channels", 303);
    toastHeader(c, "ok", "Channel removed");
    c.header("HX-Redirect", "/channels");
    return c.body(null, 200);
  });

  // Assign / clear a channel's brand (toast only; reload regroups).
  r.put("/channels/:id/brand", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const id = c.req.param("id");
    if (!id || !UUID_RE.test(id)) return c.text("not found", 404);
    const brandKey = String((await c.req.parseBody()).brandKey ?? "").trim();
    try {
      await assignChannelBrand(a.workspaceId, id, brandKey || null);
    } catch (err) {
      if (err instanceof ApiError) return c.text(err.message, err.status as 400);
      throw err;
    }
    if (isHtmx(c)) toastHeader(c, "ok", brandKey ? "Brand assigned" : "Brand cleared");
    return c.body(null, 200);
  });
}
