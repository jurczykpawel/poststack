import { brandPatch, BRAND_NAME_MAX } from "@/lib/brands/validation";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { html, raw } from "hono/html";
import { and, eq, isNull, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { channels as channelsTbl } from "@/db/schema";
import { ApiError } from "@/lib/api/response";
import { authenticateDashboard, type AuthContext } from "@/lib/auth";
import { getInstanceLicense, LimitExceededError, ProRequiredError } from "@/lib/license/gate";
import { createBrandWithinLimit, listBrands, getBrand, updateBrand, deleteBrand, type BrandRow } from "@/lib/brands/service";
import { BRAND_ACCENT_RE, BRAND_KEY_HTML_PATTERN } from "@/lib/brands/validation";
import { getStoryRenderer, STORY_TEMPLATES } from "@/lib/stories";
import { resolveBrandSlots, EDITORIAL_PLATFORMS } from "@/lib/brands/resolve";
import { lockedBrandKeys } from "@/lib/brands/access";
import { channelMatchesPlatform } from "@/lib/channels/platform-match";
import { env } from "@/lib/env";
import { listChannels } from "@/lib/channels/service";
import { renderPage } from "../layout";
import { currentPageAccount } from "../../middleware/page-account";
import { platformLabel } from "../components/platform";
import { btn } from "../components/button";
import { icon } from "../components/icons";
import { isHtmx, toastHeader } from "../components/toast";

type Html = ReturnType<typeof html>;

async function auth(c: Context): Promise<AuthContext | null> {
  return authenticateDashboard(c.req.raw).catch(() => null);
}

function domSafe(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "-");
}
/** MQA13-B01: a brand key in a URL path is always encoded (pre-validation keys may hold `/`, `'`, spaces). */
const keyPath = (key: string): string => `/brands/${encodeURIComponent(key)}`;

/** Channels (id+label) eligible to publish a post on `platform`, scoped to the workspace. The
 *  editorial platform `x` maps onto the `twitter` channel platform (the enum value); everything else
 *  is the channel platform directly. channelMatchesPlatform re-applies the same alias as a guard. */
async function channelsForPlatform(workspaceId: string, platform: string): Promise<{ id: string; label: string }[]> {
  const p = platform.trim().toLowerCase();
  const channelPlatform = p === "x" ? "twitter" : p;
  const { items } = await listChannels({ workspaceId, limit: 100, platform: channelPlatform });
  return items
    .filter((c) => channelMatchesPlatform(platform, { platform: c.platform, metadata: c.metadata }))
    .map((c) => ({ id: c.id, label: c.display_name ?? c.provider_account_id }));
}

// ── form fields ─────────────────────────────────────────────────────────────────
function accentField(value = "", errorId = ""): Html {
  return html`<div class="brand-fld" x-data>
    <span>Accent colour <small>(optional)</small></span>
    <span class="accent-field">
      <input type="color" aria-label="Accent colour picker" value="${BRAND_ACCENT_RE.test(value) ? value : "#7aa2f7"}"
        @input="$refs.hex.value = $event.target.value" />
      <input name="accent" x-ref="hex" value="${value}" placeholder="#7aa2f7" aria-label="Accent colour hex" aria-describedby="${errorId}" />
    </span>
  </div>`;
}

const ICON_SUGGESTIONS = ["📮", "🚀", "🎬", "📣", "📈", "🗓️", "🟦", "🛰️", "💬", "✏️", "🎯", "🔥"];

function iconField(value = ""): Html {
  const picks = `[${ICON_SUGGESTIONS.map((e) => `'${e}'`).join(",")}]`;
  return html`<div class="brand-fld" x-data="{ picks: ${raw(picks)} }">
    <span>Brand icon <small>(emoji, shown as the brand mark — optional)</small></span>
    <input name="icon" x-ref="icon" value="${value}" placeholder="e.g. 📮" aria-label="Brand icon (emoji)" maxlength="8" />
    <span class="emoji-row" role="group" aria-label="Emoji suggestions">
      <template x-for="e in picks" :key="e">
        <button type="button" class="emoji-pick" @click="$refs.icon.value = e" x-text="e"></button>
      </template>
    </span>
  </div>`;
}

async function platformCandidates(workspaceId: string): Promise<Record<string, { id: string; label: string }[]>> {
  const out: Record<string, { id: string; label: string }[]> = {};
  await Promise.all(
    EDITORIAL_PLATFORMS.map(async (p) => {
      out[p] = await channelsForPlatform(workspaceId, p);
    }),
  );
  return out;
}

function slotRow(
  brandKey: string,
  platform: string,
  candidates: { id: string; label: string }[],
  selectedId: string | null,
  ambiguous: boolean,
): Html {
  const options = candidates.map(
    (ch) => html`<option value="${ch.id}"${selectedId === ch.id ? raw(" selected") : raw("")}>${ch.label}</option>`,
  );
  const noChannels = candidates.length === 0;
  const slotId = `slot-${domSafe(brandKey)}-${domSafe(platform)}`;
  const empty = noChannels ? "None" : ambiguous ? "Pick one — several match" : "—";
  return html`<div class="brand-slot${ambiguous ? " is-amb" : ""}${selectedId ? "" : " is-none"}" id="${slotId}" role="cell">
    <span class="brand-slot-platform">${platformLabel(platform)}</span>
    <select name="channelId" aria-label="${platformLabel(platform)} channel for ${brandKey}"
      hx-put="${keyPath(brandKey)}/slot/${platform}" hx-target="#${slotId}" hx-swap="outerHTML"
      ${noChannels ? raw("disabled") : raw("")}>
      <option value="">${empty}</option>
      ${options}
    </select>
  </div>`;
}

interface SlotsView { rows: Html; connected: number; ambiguous: string[] }
async function brandSlotsView(
  workspaceId: string,
  brand: BrandRow,
  candidates: Record<string, { id: string; label: string }[]>,
): Promise<SlotsView> {
  const slots = await resolveBrandSlots(workspaceId, brand.key);
  const rows = slots.map((s) => slotRow(brand.key, s.platform, candidates[s.platform] ?? [], s.channel?.id ?? null, s.ambiguous));
  return {
    rows: html`${rows}`,
    connected: slots.filter((s) => s.channel).length,
    ambiguous: slots.filter((s) => s.ambiguous).map((s) => `${brand.name} · ${platformLabel(s.platform)}`),
  };
}

const STORY_TEMPLATE_LABELS: Record<string, string> = {
  framed: "Framed (light)", phone: "Phone frame (dark)", fullbleed: "Full-bleed (photo cover)", classic: "Classic",
};
/** Auto-Story template picker for a brand (STORYCFG1). Options come from the live registry so a future
 *  PRO custom template shows up automatically. "" = the renderer default. */
function storyTemplateField(brand: BrandRow): Html {
  const cur = brand.story_template ?? "";
  return html`<div class="brand-fld">
    <span>Auto-Story template <small>(card style when this brand auto-posts a Story about a post)</small></span>
    <select name="story_template" aria-label="Auto-Story template" autocomplete="off" x-model="tpl">
      <option value=""${cur === "" ? raw(" selected") : raw("")}>Default (framed)</option>
      ${Object.keys(STORY_TEMPLATES).map((id) => html`<option value="${id}"${cur === id ? raw(" selected") : raw("")}>${STORY_TEMPLATE_LABELS[id] ?? id}</option>`)}
    </select>
  </div>`;
}
const DISCLOSURE_LABELS: Array<[string, string]> = [
  ["", "Not set — each post decides"],
  ["none", "No AI — nothing to disclose"],
  ["ai_assisted", "AI-assisted — AI used in production"],
  ["ai_generated", "AI-generated — realistic AI content"],
];

/**
 * AIDISC2: the brand's default AI declaration (EU AI Act Art. 50, applicable 2 August 2026).
 *
 * This is the level that matters in practice — one piece of material goes out to every channel of a
 * brand — so it is set here once rather than on each post. A post that declares nothing inherits it;
 * a post that declares its own level (including an explicit "No AI") overrides it.
 *
 * Note field: blank means "use the built-in wording for the level", NOT "publish no line". A form
 * cannot tell an empty input from an unset one, and at brand level the useful reading is the former —
 * suppressing the line for a single post is a per-post decision, available over the API.
 */
function aiDisclosureField(brand: BrandRow): Html {
  const cur = brand.default_ai_disclosure ?? "";
  return html`<div class="brand-fld" x-data>
    <span>AI disclosure <small>(default for posts on this brand that don't set their own)</small></span>
    <select name="default_ai_disclosure" aria-label="Default AI disclosure" autocomplete="off" x-model="disc">
      ${DISCLOSURE_LABELS.map(([v, label]) => html`<option value="${v}"${cur === v ? raw(" selected") : raw("")}>${label}</option>`)}
    </select>
    <input name="default_ai_disclosure_note" value="${brand.default_ai_disclosure_note ?? ""}"
      aria-label="Disclosure line shown in the caption"
      :placeholder="disc === 'ai_generated' ? 'Contains AI-generated content.' : disc === 'ai_assisted' ? 'Created with AI assistance.' : 'Standard wording used when a level is set'"
      placeholder="Standard wording used when a level is set"
      x-show="disc === 'ai_assisted' || disc === 'ai_generated'" x-cloak
      style="margin-top:6px" />
    <span class="muted" style="font-size:.72rem;margin-top:4px"
      x-show="disc === 'ai_assisted' || disc === 'ai_generated'" x-cloak>
      Goes at the start of the caption on every platform, and sets the native AI flag where the platform
      has one (YouTube, Instagram, TikTok, X). Facebook, Threads and LinkedIn have no such flag — there
      this line is the only disclosure the audience sees.
    </span>
  </div>`;
}

/** Live preview thumbnail. The `:src` re-renders the moment the picker changes (Alpine `tpl`), so you
 *  see the chosen template BEFORE saving; the static `src` is the no-JS fallback (saved template). */
function storyPreview(brand: BrandRow): Html {
  const v = brand.updated_at instanceof Date ? brand.updated_at.getTime() : Date.now();
  const template = encodeURIComponent(brand.story_template ?? "");
  const account = encodeURIComponent(currentPageAccount() ?? "");
  return html`<div class="brand-story-preview">
    <span class="muted" style="font-size:.72rem">Auto-Story preview <span x-show="tpl !== '${brand.story_template ?? ""}'" x-cloak class="muted">· unsaved</span></span>
    <img src="${keyPath(brand.key)}/story-preview?template=${template}&v=${v}&ps_account=${account}"
      data-base="${keyPath(brand.key)}/story-preview?v=${v}&ps_account=${account}&template="
      :src="$el.dataset.base + encodeURIComponent(tpl)"
      loading="lazy"
      width="132" height="234" alt="Auto-Story preview"
      style="display:block;border-radius:10px;border:1px solid var(--border);margin-top:4px" />
  </div>`;
}

/** Up-to-two-letter fallback mark when a brand has no icon emoji set. */
function brandInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.slice(0, 2).map((w) => w[0]).join("") || name.slice(0, 2);
  return (letters || "?").toUpperCase();
}

/** Right-hand edit panel (native <dialog>): the fields that used to sit in every card, Delete at the bottom. */
function editPanel(brand: BrandRow, error?: string): Html {
  return html`<dialog class="sheet"${error ? raw(' x-init="$el.showModal()"') : raw("")} x-ref="dlg" @click="if ($event.target === $el) $el.close()" aria-label="Edit ${brand.name}">
    <div class="sheet-h"><h4>Edit ${brand.name}</h4>
      <button type="button" class="btn btn-ghost btn-sm" @click="$refs.dlg.close()" aria-label="Close">${icon("close", "ico", 14)}</button></div>
    <div class="sheet-b">
      <form class="brand-edit-form" id="edit-${domSafe(brand.key)}" method="post" action="${keyPath(brand.key)}/edit"
        hx-post="${keyPath(brand.key)}/edit" hx-target="#edit-error-${domSafe(brand.key)}" hx-swap="innerHTML" hx-disabled-elt="[form=edit-${domSafe(brand.key)}]"
        x-data="{ tpl: '${brand.story_template ?? ""}', disc: '${brand.default_ai_disclosure ?? ""}' }">
        <label class="brand-fld"><span>Brand name</span>
          <input name="name" maxlength="${BRAND_NAME_MAX}" value="${brand.name}" required /></label>
        ${accentField(brand.accent ?? "", `edit-error-${domSafe(brand.key)}`)}
        <div id="edit-error-${domSafe(brand.key)}" aria-live="polite">${error ? html`<div class="notice notice-err" role="alert">${error}</div>` : ""}</div>
        ${iconField(brand.icon ?? "")}
        ${storyTemplateField(brand)}
        ${storyPreview(brand)}
        ${aiDisclosureField(brand)}
      </form>
      <details class="brand-danger">
        <summary>Danger zone</summary>
        <p class="muted">Its channels become unassigned, not deleted.</p>
        <form method="post" action="${keyPath(brand.key)}/delete" hx-post="${keyPath(brand.key)}/delete" hx-swap="none"
          hx-confirm="Delete brand '${brand.name}'? Its channels become unassigned (not deleted).">
          ${btn({ label: "Delete brand", variant: "danger", size: "sm" })}
        </form>
      </details>
    </div>
    <div class="sheet-f"><span class="sp"></span>
      <button type="button" class="btn btn-sm" @click="$refs.dlg.close()">Cancel</button>
      <button type="submit" form="edit-${domSafe(brand.key)}" class="btn btn-primary btn-sm">Save changes</button></div>
  </dialog>`;
}

/** One brand = one table row (desktop) / one collapsible card (phone) — same markup, CSS decides. */
function brandRow(brand: BrandRow, slots: SlotsView, locked = false, open = false, edited = brand, error?: string): Html {
  const mark = brand.icon ? brand.icon : brandInitials(brand.name);
  const avatar = brand.accent && BRAND_ACCENT_RE.test(brand.accent)
    ? html`<span class="brand-glyph brand-avatar" style="background:${brand.accent}">${mark}</span>`
    : html`<span class="brand-glyph brand-avatar">${mark}</span>`;
  // BRANDLIMIT1: brands beyond the free tier's limit stay visible but are flagged locked (PRO upsell)
  // and won't publish — the runtime authority is resolveChannelForBrandPlatform.
  const lockBadge = locked
    ? html`<a class="badge badge-locked" href="${env.LICENSE_UPGRADE_URL}" target="_blank" rel="noopener"
        title="Beyond your plan's brand limit — won't publish. Upgrade to activate.">${icon("lock", "ico", 11)}PRO</a>`
    : "";
  const count = `${slots.connected} channel${slots.connected === 1 ? "" : "s"}`;
  return html`<div class="bm-row${locked ? " brand-locked" : ""}" role="row" id="brand-${domSafe(brand.key)}"
    data-bn="${brand.name.toLowerCase()} ${brand.key.toLowerCase()}" x-data="{ open: ${String(open)} }" :class="{ open }"${open ? raw(` x-init="$el.scrollIntoView({ block: 'center' })"`) : ""}
    x-show="!q || $el.dataset.bn.includes(q.toLowerCase())">
    <div class="bm-id" role="rowheader">
      <button type="button" class="bm-toggle" @click="open = !open" :aria-expanded="open" aria-label="Show channels of ${brand.name}">${icon("chevron", "ico", 14)}</button>
      ${avatar}
      <span class="acct-text">
        <span class="brand-title"><strong>${brand.name}</strong>${lockBadge}</span>
        <span id="brand-count-${domSafe(brand.key)}" class="panel-count" title="${count} connected">${count}</span>
      </span>
      <button type="button" class="btn btn-sm bm-edit" @click="$refs.dlg.showModal()">Edit</button>
    </div>
    <div class="bm-cells">${slots.rows}</div>
    ${editPanel(edited, error)}
  </div>`;
}

async function brandsPage(c: Context, notice?: string, status = 200, failedEdit?: { key: string; form: Record<string, unknown> }): Promise<Response> {
  const a = await auth(c);
  if (!a) return c.redirect("/login");
  const ws = a.workspaceId;
  const [brands, candidates, lic, locked] = await Promise.all([
    listBrands(ws),
    platformCandidates(ws),
    getInstanceLicense(),
    lockedBrandKeys(ws),
  ]);
  const views = await Promise.all(brands.map(async (b) => ({ b, v: await brandSlotsView(ws, b, candidates) })));
  const rows = views.map(({ b, v }) => {
    const f = failedEdit?.key === b.key ? failedEdit.form : undefined;
    const disclosure = String(f?.default_ai_disclosure ?? "");
    const edited: BrandRow = f ? {
      ...b, name: String(f.name ?? ""), accent: String(f.accent ?? ""), icon: String(f.icon ?? ""),
      story_template: Object.hasOwn(STORY_TEMPLATES, String(f.story_template)) ? String(f.story_template) : null,
      default_ai_disclosure: disclosure === "none" || disclosure === "ai_assisted" || disclosure === "ai_generated" ? disclosure : null,
      default_ai_disclosure_note: String(f.default_ai_disclosure_note ?? ""),
    } : b;
    return brandRow(b, v, locked.has(b.key), c.req.query("open") === b.key, edited, f ? notice : undefined);
  });
  const ambiguous = views.flatMap(({ v }) => v.ambiguous);
  const empty = brands.length === 0;
  const composing = c.req.query("compose") === "1";
  const cols = EDITORIAL_PLATFORMS.map((p) => html`<div class="bm-th" role="columnheader">${platformLabel(p)}</div>`);

  return c.html(
    renderPage({
      title: "Brands",
      nav: "brands",
      features: lic.features,
      products: lic.products,
      breadcrumb: `${brands.length} brand${brands.length === 1 ? "" : "s"}`,
      body: html`${notice ? html`<div class="notice notice-err" role="alert">${notice}</div>` : ""}
        <div class="bm-page" x-data="{ q: '', get none() { const s = this.q.toLowerCase(); return !!s && ![...this.$root.querySelectorAll('[data-bn]')].some((el) => el.dataset.bn.includes(s)); } }">
        <div class="bm-tools">
          <p class="section-intro">Which channel posts for each brand. Pick one channel per platform.</p>
          ${composing ? html`<a class="btn btn-primary btn-sm" href="/compose">Back to Compose</a>` : ""}
          <input type="search" autocomplete="off" x-model="q" placeholder="Search ${brands.length} brand${brands.length === 1 ? "" : "s"}…" aria-label="Search brands" />
          <div x-data><button type="button" class="btn btn-primary btn-sm" @click="$refs.newDlg.showModal()">${icon("plus", "ico", 14)}Add brand</button>
          <dialog class="sheet" x-ref="newDlg"${c.req.query("new") === "1" ? raw(` x-init="$el.showModal()"`) : ""} @click="if ($event.target === $el) $el.close()" aria-label="New brand">
            <div class="sheet-h"><h4>New brand</h4>
              <button type="button" class="btn btn-ghost btn-sm" @click="$refs.newDlg.close()" aria-label="Close">${icon("close", "ico", 14)}</button></div>
            <form class="brand-new-form sheet-b" method="post" action="/brands" hx-post="/brands" hx-target="#brand-new-err" hx-swap="innerHTML" hx-disabled-elt="find button[type=submit]">
              <div id="brand-new-err" role="alert"></div>
              ${composing ? html`<input type="hidden" name="compose" value="1" />` : ""}
              <label class="brand-fld"><span>Key <small>(stable id — e.g. techskills.academy)</small></span>
                <input name="key" placeholder="techskills.academy" required pattern="${BRAND_KEY_HTML_PATTERN}" title="Letters, digits, dots, dashes and underscores; start with a letter or digit" /></label>
              <label class="brand-fld"><span>Display name</span>
                <input name="name" maxlength="${BRAND_NAME_MAX}" placeholder="Tech Skills Academy" required /></label>
              ${accentField()}
              ${iconField()}
              <button class="btn btn-primary btn-sm" type="submit">${icon("plus", "ico", 14)}Create brand</button>
            </form>
          </dialog></div>
        </div>
        ${ambiguous.length
          ? html`<div class="notice notice-warn" role="status">${ambiguous.join("; ")}: several channels match. Pick the one to post to.</div>`
          : ""}
        ${empty
          ? html`<div class="empty">
              <span class="empty-ic">${icon("brands", "ico", 20)}</span>
              <p class="empty-title">No brands yet</p>
              <p class="empty-body">A brand groups the channels you publish to. Add your first brand, then map one channel per platform.</p>
            </div>`
          : html`<div class="bm" role="table" aria-label="Brands and their channels">
              <div class="bm-row bm-head" role="row"><div class="bm-th" role="columnheader">Brand</div><div class="bm-cells">${cols}</div></div>
              ${rows}
            </div>
            <p class="empty-body" role="status" x-show="none" x-cloak>No brands match your search.</p>`}
        </div>`,
    }),
    status as 200,
  );
}

/** Designate (or clear) the channel for a brand+platform — keeps exactly one channel per slot. */
async function assignSlot(workspaceId: string, brandKey: string, platform: string, channelId: string | null): Promise<void> {
  const brand = await getBrand(workspaceId, brandKey);
  if (!brand) throw new ApiError("not_found", "Brand not found", 404);
  if (!(EDITORIAL_PLATFORMS as readonly string[]).includes(platform)) {
    throw new ApiError("invalid_request", `Unknown platform '${platform}'`, 400);
  }
  await db.transaction(async (tx) => {
    const owned = await tx.query.channels.findMany({
      where: and(
        eq(channelsTbl.workspace_id, workspaceId),
        eq(channelsTbl.brand_key, brandKey),
        ne(channelsTbl.status, "disabled"),
        isNull(channelsTbl.deleted_at),
      ),
    });
    for (const ch of owned) {
      if (channelMatchesPlatform(platform, ch) && ch.id !== channelId) {
        await tx.update(channelsTbl).set({ brand_key: null, updated_at: new Date() })
          .where(and(eq(channelsTbl.id, ch.id), eq(channelsTbl.workspace_id, workspaceId)));
      }
    }
    if (channelId) {
      const picked = await tx.query.channels.findFirst({
        where: and(eq(channelsTbl.id, channelId), eq(channelsTbl.workspace_id, workspaceId), isNull(channelsTbl.deleted_at)),
      });
      if (!picked) throw new ApiError("not_found", "Channel not found", 404);
      if (!channelMatchesPlatform(platform, picked)) {
        throw new ApiError("invalid_request", "Channel does not match this platform", 400);
      }
      await tx.update(channelsTbl).set({ brand_key: brandKey, updated_at: new Date() })
        .where(and(eq(channelsTbl.id, channelId), eq(channelsTbl.workspace_id, workspaceId)));
    }
  });
}

const PREVIEW_CAPTION = "Nowy post na profilu — zobacz zanim zniknie.";
/** A placeholder 9:16 reel cover for the auto-Story preview (real publishes use the post's media). */
async function samplePreviewCover(accent: string): Promise<Uint8Array> {
  const safe = /^#[0-9a-fA-F]{3,8}$/.test(accent) ? accent : "#2f6df6";
  const sharp = (await import("sharp")).default;
  const w = 540, h = 960;
  const svg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${safe}"/><stop offset="1" stop-color="#0b1020"/></linearGradient></defs>
    <rect width="${w}" height="${h}" fill="url(#g)"/>
    <circle cx="${w / 2}" cy="${h / 2}" r="72" fill="rgba(0,0,0,0.4)"/>
    <path d="M ${w / 2 - 22} ${h / 2 - 34} L ${w / 2 + 40} ${h / 2} L ${w / 2 - 22} ${h / 2 + 34} Z" fill="#fff"/>
    <text x="${w / 2}" y="${h - 80}" text-anchor="middle" font-family="Helvetica,Arial,sans-serif" font-size="40" font-weight="800" fill="#fff" opacity="0.9">REEL</text></svg>`;
  return new Uint8Array(await sharp(Buffer.from(svg)).jpeg().toBuffer());
}

export function registerBrands(r: Hono, guard: MiddlewareHandler): void {
  r.get("/brands", guard, (c) => brandsPage(c));

  // STORYCFG1: live preview of a brand's auto-Story card (rendered with its template + accent + name).
  r.get("/brands/:key/story-preview", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401);
    // An image request cannot send the account header, so the address names the page's account.
    const pageAccount = c.req.query("ps_account");
    if (pageAccount && pageAccount !== currentPageAccount()) return c.body(null, 409);
    const brand = await getBrand(a.workspaceId, c.req.param("key"));
    if (!brand) return c.notFound();
    // ?template= lets the picker preview an unsaved choice live. Present (incl. empty → default) wins;
    // absent → the saved template. Unknown id falls back to the renderer default (never throws).
    const q = c.req.query("template");
    const picked = q !== undefined ? (q || undefined) : (brand.story_template ?? undefined);
    const template = picked && STORY_TEMPLATES[picked] ? picked : undefined;
    const cover = await samplePreviewCover(brand.accent ?? "#2f6df6");
    const bytes = await getStoryRenderer().render(
      { caption: PREVIEW_CAPTION, accountName: brand.name, thumbnail: cover },
      { template, accent: brand.accent ?? undefined, brandName: brand.name },
    );
    c.header("Content-Type", "image/jpeg");
    c.header("Cache-Control", "private, max-age=60");
    return c.body(bytes as unknown as ArrayBuffer);
  });

  r.post("/brands", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const ws = a.workspaceId;
    const form = await c.req.parseBody();
    const key = String(form.key ?? "");
    try {
      await createBrandWithinLimit(
        { key, name: String(form.name ?? ""), accent: form.accent ? String(form.accent) : null, icon: form.icon ? String(form.icon) : null },
        ws,
      );
    } catch (err) {
      // Limit hit (free already has its 1 brand) or area not entitled → re-render the page with a
      // friendly notice, NOT a 500/raw text. A plain full-page form POST, so we return the HTML page.
      // htmx (the Add brand sheet): 422 fragment into the sheet — it stays open and keeps what was typed.
      const inline = c.req.header("hx-request") === "true";
      if (err instanceof LimitExceededError || err instanceof ProRequiredError) {
        return inline
          ? c.html(html`<div class="notice notice-err">${err.message} <a href="${env.LICENSE_UPGRADE_URL}" target="_blank" rel="noopener">See plans</a></div>`, 422)
          : brandsPage(c, err.message, 402);
      }
      if (err instanceof ApiError) return inline ? c.html(html`<div class="notice notice-err">${err.message}</div>`, 422) : brandsPage(c, err.message, err.status);
      throw err;
    }
    const to = form.compose === "1" ? `/brands?compose=1&open=${encodeURIComponent(key.trim())}` : "/brands";
    if (c.req.header("hx-request") === "true") { c.header("HX-Redirect", to); return c.body(null, 200); }
    return c.redirect(to, 303);
  });

  r.post("/brands/:key/edit", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const ws = a.workspaceId;
    const key = c.req.param("key");
    const form = await c.req.parseBody();
    try {
      const parsed = brandPatch.safeParse({
        name: String(form.name ?? ""),
        icon: form.icon ? String(form.icon) : null,
        story_template: form.story_template ? String(form.story_template) : null,
        // AIDISC2: "" from the select = not set (this brand declares nothing). A blank note falls back
        // to the built-in wording for the level rather than suppressing the line — see aiDisclosureField.
        default_ai_disclosure: form.default_ai_disclosure || null,
        default_ai_disclosure_note: form.default_ai_disclosure_note
          ? String(form.default_ai_disclosure_note).trim() || null
          : null,
      });
      if (!parsed.success) throw new ApiError("invalid_request", parsed.error.issues[0]!.message, 422);
      await updateBrand(ws, key, { ...parsed.data, accent: form.accent ? String(form.accent) : null });
    } catch (err) {
      if (err instanceof ApiError) {
        if (!isHtmx(c)) return brandsPage(c, err.message, err.status, { key, form });
        c.header("HX-Retarget", `#edit-error-${domSafe(key)}`);
        c.header("HX-Reswap", "innerHTML");
        return c.html(html`<div class="notice notice-err" role="alert">${err.message}</div>`, 422);
      }
      throw err;
    }
    if (isHtmx(c)) return c.body(null, 200, { "HX-Redirect": "/brands" });
    return c.redirect("/brands", 303);
  });

  r.post("/brands/:key/delete", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const ws = a.workspaceId;
    const key = c.req.param("key");
    try {
      await deleteBrand(ws, key);
    } catch (err) {
      if (err instanceof ApiError) return c.text(err.message, err.status as 400);
      throw err;
    }
    if (!isHtmx(c)) return c.redirect("/brands", 303);
    toastHeader(c, "ok", "Brand deleted");
    c.header("HX-Redirect", "/brands");
    return c.body(null, 200);
  });

  r.put("/brands/:key/slot/:platform", guard, async (c) => {
    const a = await auth(c);
    if (!a) return c.body(null, 401, { "HX-Redirect": "/login" });
    const ws = a.workspaceId;
    const key = c.req.param("key");
    const platform = c.req.param("platform");
    const form = await c.req.parseBody();
    const channelId = String(form.channelId ?? "").trim() || null;
    try {
      await assignSlot(ws, key, platform, channelId);
    } catch (err) {
      if (err instanceof ApiError) return c.text(err.message, err.status as 400);
      throw err;
    }
    const slots = await resolveBrandSlots(ws, key);
    const slot = slots.find((s) => s.platform === platform)!;
    const candidates = await channelsForPlatform(ws, platform);
    if (isHtmx(c)) toastHeader(c, "ok", `${platformLabel(platform)} channel updated`);
    const connected = slots.filter(s => s.channel).length;
    const count = `${connected} channel${connected === 1 ? "" : "s"}`;
    return c.html(html`${slotRow(key, platform, candidates, slot.channel?.id ?? null, slot.ambiguous)}<span id="brand-count-${domSafe(key)}" hx-swap-oob="outerHTML" class="panel-count" title="${count} connected">${count}</span>`);
  });
}
