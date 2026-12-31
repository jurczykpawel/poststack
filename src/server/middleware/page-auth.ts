import { panelErrorPage } from "../ui/error-page";
import type { MiddlewareHandler } from "hono";
import { withPageAccount } from "./page-account";
import { safeReturnPath } from "./return-path";
import { authenticateDashboard, hasBearerCredential, sessionCookie } from "@/lib/auth";

export const requireSession: MiddlewareHandler = async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  const auth = await authenticateDashboard(c.req.raw).catch(() => null);
  if (!auth) {
    if (!hasBearerCredential(c.req.raw)) c.header("set-cookie", sessionCookie("", 0));
    if (c.req.header("HX-Request") === "true") return c.body("", 200, { "HX-Redirect": "/login" });
    const { pathname, search } = new URL(c.req.url);
    const back = c.req.method === "GET" ? safeReturnPath(pathname + search) : null;
    return c.redirect(back ? `/login?next=${encodeURIComponent(back)}` : "/login");
  }
  await withPageAccount(auth, next);
  const status = c.res.status;
  if (c.req.method === "GET" && c.req.header("HX-Request") !== "true" &&
      (status === 403 || status === 404) && !c.res.headers.get("Content-Type")?.startsWith("text/html")) {
    const message = status === 403 && c.res.headers.get("Content-Type")?.startsWith("text/plain")
      ? await c.res.text() : undefined;
    c.res = await c.html(await withPageAccount(auth, () => panelErrorPage(status, message)), status);
  }
  // A proxy that rewrites HTML, e.g. to mask addresses, relies on a script that runs on page load only.
  const noTransform = c.req.header("HX-Request") === "true" || c.res.headers.get("Cache-Control")?.includes("no-transform");
  c.res.headers.set("Cache-Control", `private, no-store${noTransform ? ", no-transform" : ""}`);
};
