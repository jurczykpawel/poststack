import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewareHandler } from "hono";
import { html } from "hono/html";
import { authenticateSession, hasBearerCredential, type AuthContext } from "@/lib/auth";
import { err } from "@/lib/api/response";
import { getInstanceBrand, withBrand } from "@/lib/brand";

// A dashboard page states which user and workspace it was rendered for; cookies are shared by all tabs.
// A write, or a read by the page's script, sent with that value goes through only while the session
// still belongs to the same pair, so one account's content is never put into another's page.
// A write sent by the page's script also says when the session has ended, so the page can stay as it is.
const MESSAGE = "A different account is now signed in in this browser. Nothing was saved.";
const store = new AsyncLocalStorage<string>();
const accountOf = (auth: AuthContext) => `${auth.userId}.${auth.workspaceId}`;

export const currentPageAccount = () => store.getStore();
export const withPageAccount = <T>(auth: AuthContext, action: () => T) => store.run(accountOf(auth), action);

export const refuseOtherAccount: MiddlewareHandler = async (c, next) => {
  const header = c.req.header("X-PS-Account");
  const sent = header ?? c.req.query("ps_account");
  // Starting a channel connection is a GET that ends in a write; signing out is always allowed.
  const writes = !["GET", "HEAD", "OPTIONS"].includes(c.req.method) || c.req.path.startsWith("/api/oauth/");
  // A navigation is a fresh page of its own; only the page's script reads with the header.
  if (sent === undefined || (!writes && header === undefined) || c.req.path.endsWith("/logout") || hasBearerCredential(c.req.raw)) return next();
  const auth = await authenticateSession(c.req.raw);
  if (!auth && writes && header !== undefined) {
    const response = err("unauthorized", "Your session has expired. Nothing was saved.", 401);
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-PS-Session-Expired", "1");
    return response;
  }
  if (!auth || accountOf(auth) === sent) return next();
  const headers = { "Cache-Control": "private, no-store", "X-PS-Account-Changed": "1" };
  if (header !== undefined) {
    const response = err("account_changed", writes ? MESSAGE : MESSAGE.replace(" Nothing was saved.", ""), 409);
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  }
  // A plain navigation that skipped the in-page check.
  const { doc } = await import("../ui/layout");
  return withBrand(await getInstanceBrand(), () => c.html(doc("Different account signed in", html`<div class="auth-wrap"><div class="auth-card">
    <p class="auth-error" role="alert">${MESSAGE}</p><a class="btn btn-primary" href="/overview">Reload page</a></div></div>`), 409, headers));
};
