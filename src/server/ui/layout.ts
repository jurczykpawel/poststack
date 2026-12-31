import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import { env } from "@/lib/env";
import { t } from "@/lib/i18n";
import { brandLogo, brandingHead, brandingFooter } from "./branding";
import { BRAND, currentBrand } from "@/lib/brand";
import type { Feature } from "@/lib/license/features";
import type { Area } from "@/lib/license/areas";
import { AREAS } from "@/lib/license/areas";
import { resolveTheme, themeBootScript } from "./shell/theme";
import { NAV_SECTIONS, NEW_POST_ITEM, SETTINGS_ITEM, COUNT_KEYS, isActive, navItemVisible, allNavItems } from "./shell/nav";
import { navBadge, navCountsLoader } from "./shell/nav-counts";
import { iconSprite, icon } from "./components/icons";
import { toastRegion, confirmDialog, uiBehaviorScript } from "./components/toast";
import { commandPalette, paletteTrigger, paletteScript } from "./shell/command-palette";
import { assetUrl } from "./assets";
import { currentPageAccount } from "../middleware/page-account";

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

const ALPINE = assetUrl("vendor/alpine-3.14.9.min.js");
const HTMX = assetUrl("vendor/htmx-2.0.4.min.js");
const HTMX_SSE = assetUrl("vendor/htmx-ext-sse-2.2.2.js");
// json-enc: forms across the app (auth, channels, sources, dashboard) use hx-ext="json-enc" to POST
// JSON; without this extension htmx falls back to form-encoding and the JSON-only handlers reject it.
const HTMX_JSON_ENC = assetUrl("vendor/htmx-ext-json-enc-2.0.3.js");

export interface PageOpts {
  title: string;
  /** Browser tab title when it differs from the header. Defaults to `title`. */
  documentTitle?: string;
  /** Active nav key OR the active item's href (reply routes pass a path like "/inbox"). */
  nav: string;
  body: Html;
  primaryAction?: Html;
  breadcrumb?: string;
  themeCookie?: string;
  /** Entitled features (lock-gating). Defaults to empty = fail-closed (gated items locked). */
  features?: Set<Feature>;
  /** Entitled areas (visibility-gating). Defaults to all areas = every wing visible. */
  products?: Set<Area>;
}

/** Resolve the active nav KEY from either a key or an href path. */
function resolveActiveKey(nav: string): string {
  if (allNavItems().some((i) => i.key === nav)) return nav;
  const byHref = allNavItems().find((i) => isActive(i.key, nav));
  return byHref?.key ?? nav;
}

function sidebar(activeKey: string, features: Set<Feature>, products: Set<Area>): Html {
  const sections = NAV_SECTIONS.map((sec) => {
    const visible = sec.items.filter((it) => navItemVisible(it, products));
    if (visible.length === 0) return html``;
    return html`${sec.section ? html`<div class="nav-sec">${sec.section}</div>` : ""}
      ${visible.map((it) => {
        const locked = it.feature && !features.has(it.feature);
        if (locked) {
          return html`<a class="nav-item nav-locked" href="${env.LICENSE_UPGRADE_URL}" target="_blank" rel="noopener" title="Requires a PRO license">${icon(it.icon, "ico", 16)}<span>${it.label}</span><span class="nav-soon">PRO</span></a>`;
        }
        const active = it.key === activeKey;
        const cls = active ? "nav-item is-active" : "nav-item";
        const aria = active ? raw(' aria-current="page"') : raw("");
        return html`<a class="${cls}" href="${it.href}"${aria}>${icon(it.icon, "ico", 16)}<span>${it.label}</span>${(COUNT_KEYS as readonly string[]).includes(it.key) ? navBadge(it.key) : ""}</a>`;
      })}`;
  });
  const footActive = activeKey === "settings";
  const footCls = footActive ? "sidebar-foot is-active" : "sidebar-foot";
  const footAria = footActive ? raw(' aria-current="page"') : raw("");
  return html`<aside class="sidebar">
    <div class="brand">${brandLogo()}${BRAND.name}</div>
    ${navItemVisible(NEW_POST_ITEM, products) ? html`<a class="side-new" href="${NEW_POST_ITEM.href}">${icon("plus", "ico", 16)}<span>${NEW_POST_ITEM.label}</span></a>` : ""}
    <nav aria-label="Primary">${sections}</nav>
    <a class="${footCls}" href="${SETTINGS_ITEM.href}"${footAria}>${icon("settings", "ico", 16)}<span>Settings</span></a>
  </aside>`;
}

function mobileNav(activeKey: string, features: Set<Feature>, products: Set<Area>): Html {
  // Fixed phone bar: Overview, Queue, New post, Inbox, then "More" (a sheet with every visible item).
  const bar = ["overview", "queue", "compose", "inbox"]
    .map((k) => allNavItems().find((i) => i.key === k))
    .filter((i): i is NonNullable<typeof i> => !!i && navItemVisible(i, products));
  const more = NAV_SECTIONS.flatMap((sec) => sec.items.filter((it) => navItemVisible(it, products) && !(it.feature && !features.has(it.feature))));
  return html`<nav class="mobile-nav" aria-label="Primary mobile" x-data="{ more: false }" @keydown.escape.window="more = false">
    ${bar.map((it) => {
      const active = it.key === activeKey;
      const cls = (active ? "is-active " : "") + (it.key === "compose" ? "mnav-new" : "");
      return html`<a href="${it.href}" class="${cls}"${active ? raw(' aria-current="page"') : raw("")}>${icon(it.icon, "ico", 20)}<span>${it.label}</span>${(COUNT_KEYS as readonly string[]).includes(it.key) ? navBadge(it.key, true) : ""}</a>`;
    })}
    <button type="button" :aria-expanded="more" aria-controls="mnav-more" @click="more = !more">${icon("more", "ico", 20)}<span>More</span></button>
    <div id="mnav-more" class="mnav-more" x-show="more" x-cloak @click.outside="more = false">
      ${more.concat(SETTINGS_ITEM).map((it) => html`<a href="${it.href}"${it.key === activeKey ? raw(' class="is-active" aria-current="page"') : ""}>${icon(it.icon, "ico", 18)}<span>${it.label}</span>${(COUNT_KEYS as readonly string[]).includes(it.key) && !bar.some((b) => b.key === it.key) ? navBadge(it.key, true) : ""}</a>`)}
    </div>
  </nav>`;
}

/** The single Tokyo-Night page shell used by every dashboard page (publish + reply wings). */
export function renderPage(o: PageOpts): Html {
  const theme = resolveTheme(o.themeCookie);
  const features = o.features ?? new Set<Feature>();
  const products = o.products ?? new Set<Area>(AREAS);
  const activeKey = resolveActiveKey(o.nav);
  return html`<!doctype html>
<html lang="en" data-theme="${theme}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <!-- CSS handles document navigation; fragment swaps must not overlap its transition. -->
    <meta name="htmx-config" content='{"globalViewTransitions":false,"historyCacheSize":0,"refreshOnHistoryMiss":true,"responseHandling":[{"code":"204","swap":false},{"code":"[23]..","swap":true},{"code":"422","swap":true,"error":true},{"code":"[45]..","swap":false,"error":true},{"code":"...","swap":false}]}' />
    <title>${o.documentTitle ?? o.title}</title>
    <meta name="ps-account" content="${currentPageAccount() ?? ""}" />
    <script src="${assetUrl("view-transitions.js")}"></script>
    <script src="${assetUrl("dashboard-session.js")}"></script>
    ${themeBootScript()}
    <link rel="stylesheet" href="${assetUrl("tokens.css")}" />
    <link rel="stylesheet" href="${assetUrl("admin.css")}" />
    ${brandingHead()}
    <script src="${assetUrl("schedule-time.js")}"></script>
    ${uiBehaviorScript()}
    ${paletteScript()}
    <script defer src="${ALPINE}"></script>
    <script defer src="${HTMX}"></script>
    <script defer src="${HTMX_SSE}"></script>
    <script defer src="${HTMX_JSON_ENC}"></script>
    <script defer src="${assetUrl("ps-select.js")}"></script>
    <script defer src="${assetUrl("filter-bar.js")}"></script>
    <script defer src="${assetUrl("data-list.js")}"></script>
  </head>
  <body data-brand-name="${BRAND.name}" x-data hx-history="false">
    ${iconSprite()}
    <a class="skip-link" href="#main">Skip to content</a>
    <!-- REALTIME1 · R4: one SSE connection for the whole shell; sections declare live regions with
         hx-trigger="sse:<kind>" + hx-get to re-render through the SAME server fragment renderer (DRY). -->
    <div class="app" hx-ext="sse" sse-connect="/events/stream">
      ${sidebar(activeKey, features, products)}
      <div class="main">
        <header class="topbar">
          <div class="title-wrap"><h1 title="${o.title}">${o.title}</h1>${o.breadcrumb ? html`<div class="crumb" title="${o.breadcrumb}">${o.breadcrumb}</div>` : ""}</div>
          <div class="topbar-actions">${paletteTrigger()}${o.primaryAction ?? ""}<button type="button" x-data class="btn-ic theme-toggle" aria-label="Toggle light or dark theme" title="Toggle theme" @click="const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light'; document.documentElement.setAttribute('data-theme', next); document.cookie = 'ps_theme=' + next + '; path=/; max-age=31536000; samesite=lax';">${icon("sun", "ico ico-sun")}${icon("moon", "ico ico-moon")}</button><button class="btn-ic" type="button" hx-post="/logout" title="Sign out" aria-label="Sign out">${icon("logout", "ico")}</button></div>
        </header>
        <main class="content" id="main" tabindex="-1">${o.body}</main>
      </div>
    </div>
    ${brandingFooter()}
    ${mobileNav(activeKey, features, products)}
    ${navCountsLoader}
    ${commandPalette(products)}
    ${toastRegion()}
    ${confirmDialog()}
  </body>
</html>`;
}

// ── Auth / minimal doc (login + register) — Tokyo Night, no shell chrome ─────────────────────────
const HEAD = html`
  <script defer src="${ALPINE}"></script>
  <script defer src="${HTMX}"></script>
  <script defer src="${HTMX_JSON_ENC}"></script>
`;

export function doc(title: string, body: Html): Html {
  return html`<!doctype html>
<html lang="en" data-theme="${currentBrand().theme}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<script src="${assetUrl("view-transitions.js")}"></script>
${themeBootScript()}
<link rel="stylesheet" href="${assetUrl("tokens.css")}" />
<link rel="stylesheet" href="${assetUrl("admin.css")}" />
${brandingHead()}
${HEAD}
</head>
<body>${body}${brandingFooter()}</body>
</html>`;
}

/**
 * Back-compat-shaped wrapper the re-mounted reply sections render through: same call surface as the
 * pre-unify dashboard (`section name, active path, content, features`) but now drawn on the unified Tokyo
 * Night shell. `products` (entitled areas) hides the other wing's nav; default = all areas shown.
 */
export function dashboardDoc(
  title: string,
  active: string,
  content: Html,
  features: Set<Feature> = new Set(),
  products?: Set<Area>,
): Html {
  return renderPage({ title, documentTitle: t("title.suffix", { section: title }), nav: active, body: content, features, products });
}
