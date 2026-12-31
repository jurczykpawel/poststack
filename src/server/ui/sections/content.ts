import { ApiError } from "@/lib/api/response";
import { rescheduleForm } from "../components/reschedule";
import { rescheduleContent } from "@/lib/content/service";
import { postPatch } from "@/lib/content/schemas";
import { LIMITS } from "@/lib/api/limits";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { html, raw } from "hono/html";
import { inArray, and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { documentName } from "@/lib/media/service";
import { documentChip } from "../components/document-chip";
import { posts as postsTbl, content as contentTbl, deliveries, channels } from "@/db/schema";
import { isPending, shownError } from "./queue-data";
import { CHANNEL_REMOVED, getDelivery } from "@/lib/deliveries/service";
import { authenticateDashboard, type AuthContext } from "@/lib/auth";
import { getInstanceLicense, hasFeature } from "@/lib/license/gate";
import { instagramFields, instagramPatch } from "../components/instagram-fields";
import { listContent, getContent, getPost, patchPost, postMarker, TEXT_CHANGED, shownStatus, UPLOAD_STARTED, type PostRow } from "@/lib/content/service";
import { listBrands, getBrand, type BrandRow } from "@/lib/brands/service";
import { resolveChannelForBrandPlatform, unmappedChannelReason } from "@/lib/brands/resolve";
import { ARTICLE_URL_NEEDED, TIKTOK_TICK_CONSENT, publishPosts, type BatchConsent } from "@/lib/content/publish-batch";
import { POST_CHANGED_WHILE_PUBLISHING, TIKTOK_CONSENT_STALE, consentKey } from "@/lib/content/publish";
import { TIKTOK_AGREEMENT, TIKTOK_BRANDED_AGREEMENT, TIKTOK_CONFIRM_LABEL, TIKTOK_PROCESSING } from "../components/tiktok-panel";
import { renderPage } from "../layout";
import { statusBadge, statusLabel, postTone } from "../components/status";
import { platformCell, platformLabel } from "../components/platform";
import { btn } from "../components/button";
import { copyBtn } from "../components/copy";
import { urlLink } from "../components/url";
import { relTime, localTime } from "../components/format";
import { emptyState } from "../components/empty-state";
import { isHtmx, toastHeader } from "../components/toast";
import { icon, type IconName } from "../components/icons";
import { postPreview } from "../components/post-preview";
import { deliveryPostCard, type PostCardData } from "@/lib/posts/preview";
import { collaboratorsByDelivery } from "@/lib/deliveries/collaborators";
import { collaboratorStates } from "../components/collaborator-states";

type Html = ReturnType<typeof html>;
const ARTICLE_URL_INVALID = "Article URL must be an http(s) address without a username or password.";
const NOT_EDITABLE = "Publishing has already started for this post, so the description was not changed.";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Editorial content type → media glyph. Moving-media keywords get the video icon; everything else the image icon.
const typeIcon = (t: string | null): IconName => (t === "document" ? "file" : t && /vid|reel|clip|story|short/i.test(t) ? "video" : "image");

async function auth(c: Context): Promise<AuthContext | null> {
  return authenticateDashboard(c.req.raw).catch(() => null);
}

// ── brand chip ────────────────────────────────────────────────────────────────
function brandChip(profile: string | null, brand: BrandRow | undefined): Html {
  if (brand) {
    const swatch = brand.accent ? html`<span class="brand-swatch" style="background:${brand.accent}"></span>` : "";
    const ico = brand.icon ? html`<span class="brand-ico">${brand.icon}</span>` : "";
    return html`<a class="brand-chip" href="/brands">${ico}${swatch}${brand.name}</a>`;
  }
  if (profile) return html`<a class="brand-chip is-muted" href="/brands" title="Not a registered brand">${profile}</a>`;
  return html`<span class="brand-chip is-muted">no brand</span>`;
}

// ── list ────────────────────────────────────────────────────────────────────
function platformStrip(posts: { platform: string; status: string }[]): Html {
  if (!posts.length) return html`<small>—</small>`;
  return html`<div class="plat-strip">
    ${posts.map((p) => html`<span class="plat-dot tone-${postTone(p.status)}" title="${p.platform}: ${p.status}">${platformLabel(p.platform)}</span>`)}
  </div>`;
}

function libCard(
  c: { id: string; title: string; content_type: string | null; updated_at: Date },
  status: string,
  posts: { platform: string; status: string }[],
): Html {
  return html`<a class="lib-card" href="/content/${c.id}">
    <div class="lib-top">
      <span class="lib-thumb">${icon(typeIcon(c.content_type), "ico", 20)}</span>
      <span class="lib-id">
        <span class="lib-title">${c.title}</span>
        <span class="lib-type">${c.content_type ?? "—"}</span>
      </span>
      ${statusBadge(status)}
    </div>
    <div class="lib-foot">
      ${platformStrip(posts)}
      <span class="lib-when">${relTime(c.updated_at)}</span>
    </div>
    ${status === "needs_attention" ? html`<span class="btn btn-sm">Open to fix</span>` : ""}
  </a>`;
}

function filterBar(
  brands: BrandRow[],
  statuses: string[],
  active: { status?: string; profile?: string; q?: string },
): Html {
  const brandOpts = brands.map(
    (b) => html`<option value="${b.key}"${active.profile === b.key ? raw(" selected") : raw("")}>${b.name}</option>`,
  );
  // Status is open-set free text (NocoDB import), so the dropdown is built from the statuses actually
  // shown in this workspace — no guessing, no typing. The active value is included even if it somehow
  // isn't in the distinct set, so a deep-linked filter never silently drops.
  const statusValues = active.status && !statuses.includes(active.status) ? [active.status, ...statuses] : statuses;
  const statusOpts = statusValues.map(
    (s) => html`<option value="${s}"${active.status === s ? raw(" selected") : raw("")}>${statusLabel(s)}</option>`,
  );
  return html`<form class="filter-bar" method="get" action="/content" role="search">
    <div class="filter-search">
      ${icon("search", "ico", 15)}
      <input type="search" name="q" value="${active.q ?? ""}" placeholder="Search title…" aria-label="Search content" />
    </div>
    <select name="profile" aria-label="Filter by brand">
      <option value="">All brands</option>
      ${active.profile && !brands.some((b) => b.key === active.profile)
        ? html`<option value="${active.profile}" selected>${active.profile} (deleted)</option>` : ""}
      ${brandOpts}
    </select>
    <select name="status" aria-label="Filter by status">
      <option value="">All statuses</option>
      ${statusOpts}
    </select>
    <button class="btn btn-secondary btn-sm" type="submit">Apply</button>
    ${active.status || active.profile || active.q ? html`<a class="filter-clear" href="/content">Clear</a>` : ""}
  </form>`;
}

async function listPage(c: Context): Promise<Response> {
  const a = await auth(c);
  if (!a) return c.redirect("/login");
  const ws = a.workspaceId;
  const url = new URL(c.req.url);
  const status = url.searchParams.get("status")?.trim() || undefined;
  const profile = url.searchParams.get("profile")?.trim() || undefined;
  const q = url.searchParams.get("q")?.trim() || undefined;

  const [brands, { items }, lic, statusRows] = await Promise.all([
    listBrands(ws),
    listContent({ workspaceId: ws, limit: 200, shownStatus: status, profile, q }),
    getInstanceLicense(),
    // Distinct statuses shown in this workspace → drives the status dropdown (open-set, so derived
    // from data, not a hardcoded enum).
    db.selectDistinct({ status: shownStatus }).from(contentTbl)
      .where(eq(contentTbl.workspace_id, ws)).orderBy(sql`1`),
  ]);
  const statuses = statusRows.map((r) => r.status).filter((s): s is string => !!s);
  const nameByKey = new Map(brands.map((b) => [b.key, b.name] as const));

  const ids = items.map((i) => i.id);
  const statusById = ids.length ? await shownStatuses(ws, ids) : new Map<string, string>();
  const postsByContent = new Map<string, { platform: string; status: string }[]>();
  if (ids.length) {
    const rows = await db.query.posts.findMany({
      where: and(eq(postsTbl.workspace_id, ws), inArray(postsTbl.content_id, ids)),
      columns: { content_id: true, platform: true, status: true, delivery_id: true },
    });
    for (const r of await withDeliveryStatus(ws, rows)) {
      if (!r.content_id) continue;
      (postsByContent.get(r.content_id) ?? postsByContent.set(r.content_id, []).get(r.content_id)!).push(r);
    }
  }

  const groups = new Map<string, typeof items>();
  for (const it of items) {
    const k = it.profile?.trim() || "";
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(it);
  }
  const orderedKeys = [...groups.keys()].sort((a, b) => {
    if (a === "") return 1;
    if (b === "") return -1;
    return (nameByKey.get(a) ?? a).localeCompare(nameByKey.get(b) ?? b);
  });

  const empty = items.length === 0;
  const noFilters = !status && !profile && !q;
  const groupsHtml = orderedKeys.map((k) => {
    const list = groups.get(k)!;
    const brand = brands.find((b) => b.key === k);
    return html`<section class="lib-group">
      <div class="lib-group-head">${brandChip(k || null, brand)}<span class="panel-count">${list.length}</span></div>
      <div class="lib-grid">${list.map((it) => libCard(it, statusById.get(it.id) ?? it.status, postsByContent.get(it.id) ?? []))}</div>
    </section>`;
  });

  return c.html(
    renderPage({
      title: "Content",
      nav: "content",
      features: lic.features,
      products: lic.products,
      breadcrumb: `${items.length} shown`,
      body: html`${filterBar(brands, statuses, { status, profile, q })}
        ${empty
          ? noFilters
            ? emptyState({ title: "No content yet", body: "Author content in Compose, or via the API / agents — it appears here.", action: { label: "Compose", href: "/compose" } })
            : emptyState({ title: "No matches", body: "No content matches these filters.", action: { label: "Clear filters", href: "/content" } })
          : html`<div class="lib">${groupsHtml}</div>`}`,
    }),
  );
}

async function shownStatuses(ws: string, ids: string[]): Promise<Map<string, string>> {
  const rows = await db.select({ id: contentTbl.id, status: shownStatus }).from(contentTbl)
    .where(and(eq(contentTbl.workspace_id, ws), inArray(contentTbl.id, ids)));
  return new Map(rows.map((r) => [r.id, r.status]));
}

// ── post card ────────────────────────────────────────────────────────────────
const cardId = (id: string) => `post-card-${id}`;
const hxCard = (postId: string) => raw(`hx-target="#${cardId(postId)}" hx-swap="outerHTML"`);

interface DeliveryState { channelRemoved?: boolean; waitingReason?: string | null }

interface PostView {
  post: PostRow & DeliveryState;
  channelId?: string;
  channelLabel?: string;
  reason?: string;
  card?: PostCardData;
  documentName?: string;
  invites?: Parameters<typeof collaboratorStates>[0];
}

async function withDeliveryStatus<T extends { status: string; delivery_id: string | null }>(ws: string, posts: T[]): Promise<(T & DeliveryState)[]> {
  const ids = posts.flatMap((p) => p.delivery_id ? [p.delivery_id] : []);
  if (!ids.length) return posts;
  const rows = await db.select({ id: deliveries.id, status: deliveries.status, lastError: deliveries.last_error, channelRemoved: sql<boolean>`${channels.deleted_at} is not null` }).from(deliveries)
    .innerJoin(channels, eq(deliveries.channel_id, channels.id))
    .where(and(eq(deliveries.workspace_id, ws), inArray(deliveries.id, ids)));
  const byId = new Map(rows.map((d) => [d.id, d]));
  return posts.map((p) => {
    const d = p.delivery_id ? byId.get(p.delivery_id) : undefined;
    if (!d) return p;
    // A scheduled post may still store the reason of an earlier hold.
    return { ...p, status: d.status, channelRemoved: d.channelRemoved, waitingReason: shownError(d.status, d.status === "held" ? d.lastError : null, d.channelRemoved) };
  });
}

async function resolveTargets(ws: string, profile: string | null, posts: PostRow[]): Promise<PostView[]> {
  const brandKey = profile?.trim();
  const invites = await collaboratorsByDelivery(ws, posts.flatMap((p) => p.delivery_id ? [p.delivery_id] : []));
  return Promise.all(
    (await withDeliveryStatus(ws, posts)).map(async (post) => {
      if (post.status !== "planned") return { post, card: post.status === "sent" && post.delivery_id ? await deliveryPostCard(ws, post.delivery_id) : undefined, invites: invites.get(post.delivery_id ?? "") };
      if (!brandKey) return { post, reason: "Content has no brand — set its profile" };
      const ch = await resolveChannelForBrandPlatform(ws, brandKey, post.platform);
      return ch ? { post, channelId: ch.id, channelLabel: ch.label } : { post, reason: await unmappedChannelReason(ws, brandKey, post.platform) };
    }),
  );
}

async function resolvePosts(ws: string, profile: string | null, posts: PostRow[]): Promise<PostView[]> {
  return Promise.all((await resolveTargets(ws, profile, posts)).map(async (view) => {
    const url = view.post.video_url ?? view.post.media_url;
    return url ? { ...view, documentName: await documentName(url, ws) } : view;
  }));
}

function copyRow(label: string, value: string | null, copyLabel: string): Html {
  if (!value) return html``;
  return html`<div class="card-field">
    <span class="card-field-k">${label}</span>
    <span class="card-field-v">${value}</span>
    ${copyBtn(value, copyLabel)}
  </div>`;
}

const warning = (text: string) => html`<div class="card-warn">${icon("alert", "ico", 13)}<small>${text}</small></div>`;

const TIKTOK_AUDIENCE: Record<string, string> = { PUBLIC_TO_EVERYONE: "Everyone", MUTUAL_FOLLOW_FRIENDS: "Friends", FOLLOWER_OF_CREATOR: "Followers", SELF_ONLY: "Only me" };

/** What a person confirms before a TikTok Direct Post leaves; `value` ties the tick to what is on screen. */
function tiktokConfirmation(post: PostRow, value: string): Html {
  const audience = post.tiktok_privacy_level;
  const branded = post.tiktok_brand_content_toggle;
  const disclosure = branded ? "Paid partnership" : post.tiktok_brand_organic_toggle ? "Promotional content" : "";
  return html`<div class="card-consent">
    <p>Who can view: <strong>${audience ? TIKTOK_AUDIENCE[audience] ?? audience : "Not selected"}</strong></p>
    ${disclosure ? html`<p>Your photo/video will be labeled as '${disclosure}'</p>` : ""}
    <p>${TIKTOK_PROCESSING}</p>
    <p>${branded ? TIKTOK_BRANDED_AGREEMENT : TIKTOK_AGREEMENT}</p>
    <label class="compose-toggle"><input type="checkbox" name="tiktokConsent" value="${value}" autocomplete="off" x-model="confirmed" /><span>${TIKTOK_CONFIRM_LABEL}</span></label>
  </div>`;
}

function publishControl(contentId: string, v: PostView): Html {
  const { post } = v;
  if (post.status !== "planned") {
    return html`${v.card ? postPreview(v.card) : ""}<div class="card-published">
      ${statusBadge(post.status)}
      ${post.scheduled_date ? html`<small class="meta-mono">${localTime(post.scheduled_date)}</small>` : ""}
      ${post.delivery_id ? html`<a class="meta-mono" href="/queue/${post.delivery_id}">view delivery →</a>` : ""}
      ${urlLink(post.published_url, "open ↗")}
      ${collaboratorStates(v.invites)}
      ${post.waitingReason ? warning(post.waitingReason) : ""}
      ${post.delivery_id && isPending(post.status)
        ? html`${post.channelRemoved ? "" : rescheduleForm(`/content/${contentId}/posts/${post.id}/reschedule`, "#publish-panel")}`
        : ""}
    </div>`;
  }
  if (v.reason) {
    return html`<div class="card-warn">
      ${icon("alert", "ico", 13)}<small>${v.reason}</small> <a href="/brands">Set in Brands →</a>
    </div>`;
  }
  const action = `/content/${contentId}/posts/${post.id}/publish`;
  const value = post.platform === "tiktok" && post.tiktok_publish_mode === "direct" ? `${post.id}:${consentKey(v.channelId!, post)}` : "";
  return html`<div class="card-publish" x-init="needs['${post.id}'] = '${value}'">
    ${value ? tiktokConfirmation(post, value) : ""}
    <label class="pub-pick">
      <input type="checkbox" class="pub-check" name="postIds" value="${post.id}" autocomplete="off" x-model="selected" />
      <span class="pub-target">→ ${v.channelLabel}</span>
    </label>
    <button type="button" class="btn btn-primary btn-sm"
      hx-post="${action}" hx-include="#publish-panel" hx-target="#publish-panel" hx-swap="outerHTML"
      :disabled="!validFuture${value ? raw(` || !confirmed.includes('${value}')`) : ""}" x-text="rowLabel()">Publish now</button>
  </div>`;
}

function postCard(contentId: string, v: PostView, notice?: Html, focusEdit = false): Html {
  const { post } = v;
  const editHref = `/content/${contentId}/posts/${post.id}/edit`;
  const description = post.description ?? "";
  const mediaCount = Array.isArray(post.media_urls) ? post.media_urls.length : 0;
  return html`<article class="post-card" id="${cardId(post.id)}">
    <header class="post-card-head">
      ${platformCell(post.platform)} ${statusBadge(post.status)}
      <button class="btn btn-ghost btn-sm card-edit" hx-get="${editHref}" ${hxCard(post.id)} type="button"${focusEdit ? " autofocus" : ""}>Edit</button>
    </header>
    ${notice ?? ""}
    <div class="post-card-desc">
      <p class="card-desc-text">${description || html`<small>(no description)</small>`}</p>
      ${description ? copyBtn(description, "Copy caption") : ""}
    </div>
    <div class="post-card-fields">
      ${copyRow("Hashtags", post.hashtags, "Copy")}
      ${copyRow("Cover", post.cover_url, "Copy cover")}
      ${v.documentName ? documentChip(v.documentName) : ""}
      ${copyRow("Media", post.video_url ?? post.media_url, "Copy media")}
      ${mediaCount > 1 ? html`<div class="card-field" data-media-count><span class="card-field-k">Media</span><span class="panel-count">${mediaCount}</span></div>` : ""}
    </div>
    ${publishControl(contentId, v)}
  </article>`;
}

interface EditState {
  seenText?: string;
  typed?: Partial<PostRow>;
  articleUrlError?: string;
  notice?: Html;
}

function articleUrlField(post: PostRow, error?: string): Html {
  const errorId = `article-url-error-${post.id}`;
  return html`<label class="fld"><span>Article URL</span><input type="url" name="articleUrl" maxlength="${LIMITS.url}" value="${post.article_url ?? ""}" placeholder="https://example.com/article" ${error ? raw(`aria-invalid="true" aria-describedby="${errorId}" autofocus`) : ""} /></label>
    ${error ? html`<div class="notice notice-err" role="alert" id="${errorId}">${error}</div>` : ""}`;
}

function postCardEdit(contentId: string, stored: PostRow, contentType: string | null | undefined, licensed: boolean, { articleUrlError, notice, typed, seenText }: EditState): Html {
  const post = { ...stored, ...typed };
  const instagram = instagramFields(post, contentType, licensed);
  const fields = contentType === "article" ? "url," + instagram.fields : instagram.fields;
  const save = `/content/${contentId}/posts/${post.id}/description`;
  const cancel = `/content/${contentId}/posts/${post.id}/card`;
  return html`<article class="post-card post-card-editing" id="${cardId(post.id)}">
    <header class="post-card-head">${platformCell(post.platform)} ${statusBadge(post.status)}</header>
    ${notice ?? ""}
    <form method="post" action="${save}" hx-post="${save}" ${hxCard(post.id)}>
      <input type="hidden" name="seenText" value="${seenText ?? postMarker(stored, fields)}">
      <textarea maxlength="${LIMITS.text}" name="description" class="card-edit-area" rows="5" aria-label="Description"${articleUrlError ? "" : " autofocus"}>${post.description ?? ""}</textarea>
      ${contentType === "article" ? articleUrlField(post, articleUrlError) : ""}
      ${instagram.controls}
      <label class="fld"><span>Post language</span><select name="language" aria-label="Post language">
        <option value="" ${!post.language ? "selected" : ""}>Not set</option>
        <option value="pl" ${post.language === "pl" ? "selected" : ""}>Polski</option>
        <option value="en" ${post.language === "en" ? "selected" : ""}>English</option>
        ${post.language && !["pl", "en"].includes(post.language) ? html`<option value="${post.language}" selected>${post.language}</option>` : ""}
      </select></label>
      <div class="card-edit-actions">
        ${btn({ label: "Save", variant: "primary", size: "sm", attrs: 'type="submit"' })}
        <button class="btn btn-ghost btn-sm" type="button" hx-get="${cancel}" ${hxCard(post.id)}>Cancel</button>
      </div>
    </form>
  </article>`;
}

const contentBadge = (status: string, swap = "") => html`<span id="content-status"${raw(swap)}>${statusBadge(status)}</span>`;

// ── publish panel ──────────────────────────────────────────────────────────────
function rescheduleAll(contentId: string, views: PostView[]): Html | string {
  if (!views.some((v) => v.post.delivery_id && ["scheduled", "held"].includes(v.post.status))) return "";
  // One post of a removed channel makes the whole change be refused.
  if (views.some((v) => v.post.channelRemoved)) return warning("The channel for one of these posts was removed, so they cannot all be rescheduled together.");
  return html`<div class="reschedule-all"><p>Reschedule every channel of this Content:</p>${rescheduleForm(`/content/${contentId}/reschedule`, "#publish-panel")}</div>`;
}

function publishPanel(contentId: string, views: PostView[]): Html {
  const selectableIds = views.filter((v) => v.post.status === "planned" && v.channelLabel).map((v) => v.post.id);
  const idsLiteral = raw(`[${selectableIds.map((id) => `'${id}'`).join(",")}]`);
  const cards = views.map((v) => postCard(contentId, v));
  const canPublish = selectableIds.length > 0;
  return html`<section class="publish-panel" id="publish-panel" x-data="psPublish(${idsLiteral})">
    <div class="publish-bar">
      <div class="when-control" role="group" aria-label="When to publish">
        <div class="seg">
          <button type="button" class="seg-btn" :class="mode==='now' ? 'on' : ''" @click="mode='now'">Now</button>
          <button type="button" class="seg-btn" :class="mode==='schedule' ? 'on' : ''" @click="mode='schedule'">Schedule</button>
        </div>
        <input type="datetime-local" class="when-at" x-show="mode==='schedule'" autocomplete="off" x-model="atLocal" :min="minLocal" aria-label="Schedule time" />
      </div>
      ${canPublish
        ? html`<label class="select-all"><input type="checkbox" :checked="allSelected" @change="toggleAll($event.target.checked)" /> Select all</label>
            <button type="button" class="btn btn-primary btn-sm publish-bulk"
              hx-post="/content/${contentId}/publish-batch" hx-include="#publish-panel" hx-target="#publish-panel" hx-swap="outerHTML"
              :disabled="selected.length===0 || !validFuture || unconfirmed" x-text="bulkLabel()">Publish now</button>
            <p class="notice notice-warn publish-consent" role="status" x-show="unconfirmed" x-cloak>To publish with TikTok, tick its confirmation on the card or unselect that post.</p>`
        : html`<span class="publish-none"><small>Nothing to publish — every platform is already scheduled, sent or unmapped.</small></span>`}
    </div>
    <p class="notice notice-warn" role="status" x-show="scheduleNotice" x-text="scheduleNotice" x-cloak></p>
    <input type="hidden" name="mode" :value="mode" />
    <input type="hidden" name="at" :value="atIso" />
    ${rescheduleAll(contentId, views)}
    <div class="card-grid">${cards}</div>
  </section>`;
}

function publishPanelScript(): Html {
  return html`<script>
    function psPublish(ids) {
      return {
        all: ids || [],
        selected: [...(ids || [])],
        needs: {},
        confirmed: [],
        get unconfirmed() { return this.selected.some((id) => this.needs[id] && !this.confirmed.includes(this.needs[id])); },
        mode: "now",
        atLocal: "",
        get minLocal() {
          const d = new Date(Date.now() + 60000);
          const p = (n) => String(n).padStart(2, "0");
          return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes());
        },
        get allSelected() { return this.all.length > 0 && this.selected.length === this.all.length; },
        get validFuture() { return this.mode === "now" || (!!this.atLocal && new Date(this.atLocal).getTime() > Date.now()); },
        get scheduleNotice() { return this.mode === "schedule" ? window.psScheduleTime(this.atLocal).notice : ""; },
        get atIso() { return this.mode === "schedule" && this.atLocal ? window.psScheduleTime(this.atLocal).iso : ""; },
        toggleAll(v) { this.selected = v ? [...this.all] : []; },
        fmtAt() { try { return new Date(this.atLocal).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }); } catch (e) { return ""; } },
        bulkLabel() {
          const n = this.selected.length;
          const base = this.mode === "now" ? "Publish now" : (this.atLocal ? "Schedule for " + this.fmtAt() : "Schedule");
          return n ? base + " · " + n : base;
        },
        rowLabel() { return this.mode === "now" ? "Publish now" : "Schedule"; },
      };
    }
  </script>`;
}

// ── detail ────────────────────────────────────────────────────────────────────
async function detailPage(c: Context): Promise<Response> {
  const a = await auth(c);
  if (!a) return c.redirect("/login");
  const ws = a.workspaceId;
  const id = c.req.param("id");
  if (!id || !UUID_RE.test(id)) return c.text("not found", 404);
  const content = await getContent(id, ws);
  if (!content) return c.text("not found", 404);
  const failed = Math.min(Number(c.req.query("failed")) || 0, content.posts.length); // set by Compose

  const [brand, views, lic, statusById] = await Promise.all([
    content.profile ? getBrand(ws, content.profile.trim()) : Promise.resolve(undefined),
    resolvePosts(ws, content.profile, content.posts),
    getInstanceLicense(),
    shownStatuses(ws, [id]),
  ]);

  return c.html(
    renderPage({
      title: content.title,
      nav: "content",
      features: lic.features,
      products: lic.products,
      breadcrumb: `Content / ${content.title}`,
      primaryAction: btn({ label: "All content", href: "/content", variant: "ghost" }),
      body: html`${failed >= 1 ? html`<p class="notice notice-warn" role="alert">${failed} ${failed === 1 ? "post was" : "posts were"} not published or scheduled. Select “Publish now” or “Schedule” on a post marked Planned to see why.</p>` : ""}<section class="panel">
          <div class="panel-head"><h3>Content</h3>${brandChip(content.profile, brand)} ${contentBadge(statusById.get(id) ?? content.status)}</div>
          <dl class="meta-list">
            <div class="meta-row"><dt>Type</dt><dd>${content.content_type ? icon(typeIcon(content.content_type), "ico", 14) : ""}<span class="mode-tag">${content.content_type ?? "—"}</span></dd></div>
            ${content.base_description ? html`<div class="meta-row"><dt>Base caption</dt><dd><span style="white-space:pre-wrap">${content.base_description}</span> ${copyBtn(content.base_description, "Copy")}</dd></div>` : ""}
            ${content.base_hashtags ? html`<div class="meta-row"><dt>Base hashtags</dt><dd>${content.base_hashtags} ${copyBtn(content.base_hashtags, "Copy")}</dd></div>` : ""}
          </dl>
          ${content.script ? html`<details class="card-script"><summary>Script</summary><pre class="payload">${content.script}</pre></details>` : ""}
        </section>
        <div class="panel-head"><h3>Publish</h3><span class="panel-count">${content.posts.length}</span></div>
        ${content.posts.length
          ? html`${publishPanel(id, views)}${publishPanelScript()}`
          : emptyState({ title: "No posts", body: "Per-platform posts for this content appear here.", action: content.status === "draft" ? { label: "Continue in Compose", href: `/compose?draft=${id}` } : undefined })}`,
    }),
  );
}

// ── fragment + action routes ─────────────────────────────────────────────────
async function renderPublishPanel(ws: string, contentId: string): Promise<Html | null> {
  const content = await getContent(contentId, ws);
  if (!content) return null;
  const views = await resolvePosts(ws, content.profile, content.posts);
  const status = (await shownStatuses(ws, [contentId])).get(contentId) ?? content.status;
  // The badge sits outside the panel, so it is swapped along with it.
  return html`${publishPanel(contentId, views)}${contentBadge(status, ' hx-swap-oob="true"')}`;
}

async function cardFragment(ws: string, contentId: string, postId: string, edit: false | EditState, notice?: Html): Promise<Html | null> {
  const post = await getPost(postId, ws);
  if (!post) return null;
  const content = post.content_id ? await getContent(post.content_id, ws) : null;
  const [view] = await resolvePosts(ws, content?.profile ?? null, [post]);
  // The card replaces the form that had the keyboard focus.
  if (!edit) return postCard(contentId, view!, notice, true);
  return postCardEdit(contentId, view!.post, content?.content_type, await hasFeature("instagram_collaborators"), edit);
}

/** The signed-in person and the TikTok confirmations they ticked. */
function formConsent(a: AuthContext, form: Record<string, unknown>): BatchConsent {
  return { actor: { type: "user", id: a.userId }, confirmed: [form.tiktokConsent ?? []].flat().map(String) };
}

function whenFromForm(form: Record<string, unknown>): "now" | string {
  const mode = String(form.mode ?? "now");
  const at = String(form.at ?? "").trim();
  return mode === "schedule" && at ? at : "now";
}

export function registerContent(r: Hono, guard: MiddlewareHandler): void {
  r.get("/content", guard, listPage);
  r.get("/content/:id", guard, detailPage);

  r.get("/content/:id/posts/:postId/card", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const frag = await cardFragment(a.workspaceId, c.req.param("id"), c.req.param("postId"), false);
    return frag ? c.html(frag) : c.text("not found", 404);
  });
  r.get("/content/:id/posts/:postId/edit", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const frag = await cardFragment(a.workspaceId, c.req.param("id"), c.req.param("postId"), {});
    return frag ? c.html(frag) : c.text("not found", 404);
  });

  const reschedule = (all: boolean) => async (c: Context) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const id = c.req.param("id")!;
    const postId = c.req.param("postId");
    if (!UUID_RE.test(id) || (!all && (!postId || !UUID_RE.test(postId)))) return c.text("not found", 404);
    const form = await c.req.parseBody();
    const at = String(form.scheduledAt ?? "");
    try {
      if (all) await rescheduleContent(id, a.workspaceId, at);
      else {
        const post = postId ? await getPost(postId, a.workspaceId) : undefined;
        if (!post || post.content_id !== id || !post.delivery_id) return c.text("not found", 404);
        await patchPost(post.id, a.workspaceId, { scheduledDate: at });
      }
    } catch (err) {
      if (err instanceof ApiError) {
        toastHeader(c, "warn", err.message);
        return c.text(err.message, err.status as 400);
      }
      throw err;
    }
    const panel = await renderPublishPanel(a.workspaceId, id);
    if (!panel) return c.text("not found", 404);
    if (!isHtmx(c)) return c.redirect(`/content/${id}`, 303);
    toastHeader(c, "ok", "Schedule updated.");
    return c.html(panel);
  };
  r.post("/content/:id/reschedule", guard, reschedule(true));
  r.post("/content/:id/posts/:postId/reschedule", guard, reschedule(false));

  r.post("/content/:id/posts/:postId/description", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const { id, postId } = c.req.param();
    const form = await c.req.parseBody();
    const seenText = form.seenText?.toString();
    const typed = {
      description: String(form.description ?? ""),
      ...(form.language !== undefined ? { language: String(form.language) } : {}),
    };
    const articleUrl = form.articleUrl === undefined ? undefined : String(form.articleUrl).trim();
    const instagram = instagramPatch(form);
    const parsed = postPatch.safeParse({ ...typed, ...instagram, ...(articleUrl === undefined ? {} : { articleUrl: articleUrl || null }) });
    // What was typed, under the column names the form is filled from.
    const kept: Partial<PostRow> = { ...typed,
      ...("instagramCollaborators" in instagram ? { instagram_collaborators: instagram.instagramCollaborators } : {}),
      ...("instagramAltTexts" in instagram ? { instagram_alt_texts: instagram.instagramAltTexts } : {}),
      ...("instagramTrialReel" in instagram ? { instagram_trial_reel: instagram.instagramTrialReel as PostRow["instagram_trial_reel"] } : {}) };
    const articleUrlFailure = async (articleUrlError: string) => {
      const frag = await cardFragment(a.workspaceId, id, postId, { seenText, typed: { ...kept, article_url: articleUrl }, articleUrlError });
      return frag ? c.html(frag) : c.text("not found", 404);
    };
    if (!parsed.success) {
      if (parsed.error.issues.every((issue) => issue.path[0] === "articleUrl")) return articleUrlFailure(ARTICLE_URL_INVALID);
      const instagramIssue = parsed.error.issues.find((issue) => String(issue.path[0]).startsWith("instagram"));
      const message = instagramIssue?.message ?? `Description must be at most ${LIMITS.text} characters`;
      const frag = await cardFragment(a.workspaceId, id, postId, instagramIssue ? { seenText, typed: kept } : {});
      if (!frag) return c.text("not found", 404);
      toastHeader(c, "warn", message);
      return c.html(html`<div class="notice notice-err" role="alert">${message.replace(/\.$/, "")}.</div>${frag}`);
    }
    let saved: PostRow | undefined;
    try {
      saved = await patchPost(postId, a.workspaceId, parsed.data, undefined, seenText);
    } catch (err) {
      // A pending article delivery cannot lose its URL.
      if (err instanceof ApiError && err.status === 422 && parsed.data.articleUrl === null) return articleUrlFailure(ARTICLE_URL_NEEDED);
      if (!(err instanceof ApiError)) throw err;
      const stale = err.message === TEXT_CHANGED;
      const conflict = err.status === 409;
      const message = conflict && ![TEXT_CHANGED, UPLOAD_STARTED, CHANNEL_REMOVED].includes(err.message) ? NOT_EDITABLE : err.message;
      const explained = conflict ? `${message} Your text is below in case you want to copy it.` : message;
      if (!isHtmx(c)) return c.text(`${explained}\n\n${typed.description}`, err.status as 400);
      const notice = html`<div class="notice notice-err" role="alert">${explained}${conflict
        ? html`<p style="white-space:pre-wrap;overflow-wrap:anywhere">${typed.description}</p>`
        : ""}</div>`;
      const frag = conflict
        ? await cardFragment(a.workspaceId, id, postId, stale ? { notice } : false, notice)
        : await cardFragment(a.workspaceId, id, postId, { seenText, typed: { ...kept, article_url: articleUrl }, notice });
      if (!frag) return c.text("not found", 404);
      toastHeader(c, "warn", message);
      if (stale) c.header("HX-Reswap", "outerHTML");
      return c.html(frag, stale ? 409 : 200);
    }
    const delivery = saved?.delivery_id ? await getDelivery(saved.delivery_id, a.workspaceId) : undefined;
    const unsent = delivery?.status === "failed"
      ? html`<div class="notice notice-warn" role="status">Saved, not sent yet. Use Retry in Queue to send it.</div>` : undefined;
    const frag = await cardFragment(a.workspaceId, id, postId, false, unsent);
    if (!frag) return c.text("not found", 404);
    if (isHtmx(c)) {
      if (!unsent) toastHeader(c, "ok", "Description saved");
      return c.html(frag);
    }
    return c.redirect(`/content/${id}`, 303);
  });

  r.post("/content/:id/posts/:postId/publish", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const { id, postId } = c.req.param();
    const form = await c.req.parseBody({ all: true });
    const when = whenFromForm(form);
    const [res] = await publishPosts([postId], when, a.workspaceId, undefined, formConsent(a, form));
    const panel = await renderPublishPanel(a.workspaceId, id);
    if (!panel) return c.text("not found", 404);
    if (isHtmx(c)) {
      if (res && !res.ok) toastHeader(c, "warn", res.reason);
      else toastHeader(c, "ok", when === "now" ? "Publishing now" : "Scheduled");
      return c.html(panel);
    }
    return c.redirect(`/content/${id}`, 303);
  });

  r.post("/content/:id/publish-batch", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const id = c.req.param("id");
    const form = await c.req.parseBody({ all: true });
    const rawIds = form.postIds;
    const postIds = Array.isArray(rawIds) ? rawIds.map(String) : rawIds ? [String(rawIds)] : [];
    const when = whenFromForm(form);
    const consent = formConsent(a, form);
    const results = await publishPosts(postIds, when, a.workspaceId, undefined, consent);
    const ok = results.filter((res) => res.ok).length;
    const failed = results.length - ok;
    const known = [ARTICLE_URL_NEEDED, POST_CHANGED_WHILE_PUBLISHING, TIKTOK_TICK_CONSENT, TIKTOK_CONSENT_STALE].filter((reason) => results.some((res) => !res.ok && res.reason === reason));
    // A refused post the person confirmed for TikTok always says why.
    const tiktok = results.flatMap((res) => !res.ok && consent.confirmed.some((value) => value.startsWith(`${res.postId}:`)) ? [res.reason] : []);
    const said = [...new Set([...known, ...tiktok])];
    const why = said.length ? `: ${said.join(". ")}` : "";
    const panel = await renderPublishPanel(a.workspaceId, id);
    if (!panel) return c.text("not found", 404);
    if (isHtmx(c)) {
      const verb = when === "now" ? "Published" : "Scheduled";
      toastHeader(c, failed ? "warn" : "ok", `${verb} ${ok}${failed ? ` (${failed} skipped${why})` : ""}`);
      return c.html(panel);
    }
    return c.redirect(`/content/${id}`, 303);
  });
}
