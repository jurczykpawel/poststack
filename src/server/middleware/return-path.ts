const BASE = "http://instance.invalid";

/**
 * The page of this instance to return to after signing in (path + query), or null.
 * Auth endpoints and the API are refused, so sign-in always ends on a page.
 */
export function safeReturnPath(next: string | undefined): string | null {
  if (!next || next.length > 2048 || !next.startsWith("/") || /^\/\/|[\\\x00-\x1f\x7f]/.test(next)) return null;
  const url = new URL(next, BASE);
  if (url.origin !== BASE || url.pathname.startsWith("//")) return null;
  let route: string;
  try {
    route = decodeURI(url.pathname); // the router matches decoded paths
  } catch {
    return null;
  }
  return /^\/(login|register|logout|api)(\/|$)/.test(route) ? null : url.pathname + url.search;
}
