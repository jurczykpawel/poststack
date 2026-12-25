import { html, raw } from "hono/html";

/** "12,345": the list counters read the same in every locale. */
export function fmtCount(n: number): string {
  return n.toLocaleString("en-US");
}

/** "1 post", "2 posts", "1 reply", "0 replies". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Compact signed relative time: "in 5d" / "in 3h" / "12d ago" / "2m ago". */
export function relTime(at: Date): string {
  const ms = at.getTime() - Date.now();
  const abs = Math.abs(ms);
  const day = 86400000;
  let v: string;
  if (abs < 3600000) v = `${Math.max(1, Math.round(abs / 60000))}m`;
  else if (abs < day) v = `${Math.round(abs / 3600000)}h`;
  else v = `${Math.round(abs / day)}d`;
  return ms >= 0 ? `in ${v}` : `${v} ago`;
}

/** Explicit UTC fallback, independent of the server's timezone. */
export function fmtDate(at: Date): string {
  return at.toLocaleString("en-GB", {
    timeZone: "UTC",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }) + " UTC";
}

/** The shell localizes this instant in the browser, including after fragment swaps. */
export function localTime(at: Date, style = "full") {
  return html`<time datetime="${at.toISOString()}" ${style === "full" ? raw("data-local-time") : html`data-local-time="${style}"`}>${fmtDate(at)}</time>`;
}
