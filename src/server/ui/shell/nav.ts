import type { IconName } from "../components/icons";
import type { Area } from "@/lib/license/areas";
import type { Feature } from "@/lib/license/features";

// One unified navigation across the publishing wing and the replies wing.
// Each item lives in a section and carries:
//   - `area`:    the functional product it belongs to (publishing / replies / core). When the instance
//                license does not entitle that area, the item is hidden (a replies-only license hides
//                publishing items and vice-versa). `core` items are always shown.
//   - `feature`: an optional finer PRO-gate. When set and the license lacks it, the item renders
//                LOCKED (a 🔒 link to the upgrade page) instead of its real href.
// The shell consumes this to render the sidebar, mobile nav and command palette (DRY: one source).
export interface NavItem {
  key: string;
  label: string;
  href: string;
  icon: IconName;
  area: Area;
  feature?: Feature;
  soon?: boolean;
}
export interface NavSection { section: string; items: NavItem[]; }

// Grouped by the job being done (UXFLOW1 stage 1). The first section has no heading (Overview stands alone);
// "New post" is a button above the groups, not a list item. Counter badges are keyed by item key
// (see nav-counts.ts): inbox, approvals, channels.
export const NAV_SECTIONS: NavSection[] = [
  { section: "", items: [
    { key: "overview", label: "Overview", href: "/overview", icon: "dashboard", area: "core" },
  ]},
  { section: "Publishing", items: [
    { key: "queue", label: "Queue", href: "/queue", icon: "queue", area: "publishing" },
    { key: "content", label: "Content", href: "/content", icon: "compose", area: "publishing" },
    { key: "insights", label: "Insights", href: "/insights", icon: "chart", area: "publishing", feature: "insights" },
  ]},
  { section: "Conversations", items: [
    // Inbox READING is free (the human-reply box is PRO, gated in the thread + send endpoint): ungated.
    { key: "inbox", label: "Inbox", href: "/inbox", icon: "mail", area: "replies" },
    { key: "approvals", label: "Approvals", href: "/approvals", icon: "checks", area: "replies" },
    { key: "contacts", label: "Contacts", href: "/contacts", icon: "comment", area: "replies", feature: "contacts_crm" },
    { key: "engagement", label: "Engagement", href: "/engagement", icon: "sparkles", area: "replies", feature: "contacts_crm" },
  ]},
  { section: "Automation", items: [
    { key: "rules", label: "Rules", href: "/rules", icon: "command", area: "replies" },
    { key: "sequences", label: "Sequences", href: "/sequences", icon: "clock", area: "replies", feature: "sequences" },
  ]},
  { section: "Setup", items: [
    { key: "channels", label: "Channels", href: "/channels", icon: "channels", area: "core" },
    // Brands is open-core: free gets ONE brand (LIMITS.free.brands=1); `multi_brand` gates the SECOND+
    // brand, NOT the page — so the nav item is ungated.
    { key: "brands", label: "Brands", href: "/brands", icon: "brands", area: "core" },
    { key: "webhooks", label: "Webhooks", href: "/webhooks", icon: "webhooks", area: "core" },
    { key: "activity", label: "Activity", href: "/activity", icon: "events", area: "core" },
  ]},
];

/** The primary "New post" action (sidebar button, phone bar, palette). Publishing wing only. */
export const NEW_POST_ITEM: NavItem = { key: "compose", label: "New post", href: "/compose", icon: "plus", area: "publishing" };

/** Keys that show a live counter badge (values from nav-counts.ts). */
export const COUNT_KEYS = ["inbox", "approvals", "channels"] as const;

/** The settings foot link (always shown, never gated). */
export const SETTINGS_ITEM: NavItem = { key: "settings", label: "Settings", href: "/settings", icon: "settings", area: "core" };

/** Settings pages: the tabs on the Settings screen and entries in the palette. The `operator` ones
 *  belong to the whole installation, so their tabs are shown only to the instance operator. */
export const SETTINGS_TABS = [
  { path: "/settings/account", label: "Account", operator: false },
  { path: "/settings/api-keys", label: "API keys", operator: false },
  { path: "/settings/ai", label: "AI", operator: false },
  { path: "/settings/data", label: "Data", operator: false },
  { path: "/settings/integrations", label: "Integrations", operator: true },
  { path: "/settings/license", label: "License", operator: true },
] as const;

/** All nav items flattened (sections + settings foot). */
export function allNavItems(): NavItem[] {
  return [...NAV_SECTIONS.flatMap((s) => s.items), NEW_POST_ITEM, SETTINGS_ITEM];
}

/** Whether nav `key` is active for the given request path. */
export function isActive(key: string, path: string): boolean {
  if (key === "overview") return path === "/overview" || path === "/" || path === "/overview/";
  const item = allNavItems().find((i) => i.key === key);
  return !!item && item.href !== "#" && (path === item.href || path.startsWith(item.href + "/"));
}

/**
 * Whether an item is visible given the entitled areas. `core` is always visible. A wing item
 * (publishing / replies) is visible when its OWN area is entitled, OR when NO wing is entitled at
 * all (a free / unlicensed instance) — in which case both wings show, gated to LOCKED by feature,
 * so the upgrade funnel still surfaces every product. A license that entitles exactly one wing
 * hides the other (a replies-only license hides publishing, and vice-versa).
 */
export function navItemVisible(item: NavItem, products: Set<Area>): boolean {
  if (item.area === "core") return true;
  const anyWing = products.has("publishing") || products.has("replies");
  if (!anyWing) return true; // free / unlicensed → show both wings (locked by feature)
  return products.has(item.area);
}
