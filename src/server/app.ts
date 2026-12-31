import { withRequestOrigin } from "@/lib/public-origin";
import { getInstanceBrand, withBrand } from "@/lib/brand";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { refuseOtherAccount, withPageAccount } from "./middleware/page-account";
import { securityHeaders } from "./middleware/security-headers";
import { requireSameOriginForSessionWrites } from "./middleware/same-origin";
import { publicRoutes } from "./routes/public";
import { landingRoutes } from "./routes/landing";
import { special } from "./routes/special";
import { v1 } from "./routes/v1";
import { pages } from "./routes/pages";
import { integrationsRoutes } from "./routes/integrations";
import { mcpRoutes } from "./routes/mcp";
import { oauthRoutes } from "./routes/oauth";
import { ApiErrors, ApiError, apiErrorResponse, err } from "@/lib/api/response";
import { toastHeader } from "./ui/components/toast";
import { errorPage, panelErrorPage } from "./ui/error-page";
import { sanitizeForLog } from "@/lib/api/safe-log";
import { ProRequiredError, LimitExceededError } from "@/lib/license/gate";
import { authenticateDashboard } from "@/lib/auth";
import { env } from "@/lib/env";
import { isNulInputError, NUL_INPUT_MESSAGE } from "@/lib/db";
import { errorText } from "@/lib/redact";

const corsMiddleware = cors({
  origin: "*",
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  // Idempotency-Key lets a client safely retry a manual reply without double-sending.
  allowHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
});

export function buildApp(): Hono {
  const app = new Hono();

  app.use("*", securityHeaders());
  app.use("*", (c, next) => withRequestOrigin(c.req.header("host"), next));
  app.use("*", async (c, next) => {
    const path = c.req.path;
    const asset = path.startsWith("/static/") || path.startsWith("/_astro/");
    const operationalApi = (path.startsWith("/api/") && !["/api/docs", "/api/v1"].includes(path)) || path === "/mcp"
      || path.startsWith("/.well-known/") || ["/oauth/token", "/oauth/register", "/oauth/revoke"].includes(path);
    const instanceWrite = c.req.method !== "GET" && ["/settings/branding", "/settings/license", "/settings/license/clear", "/settings/credentials"].includes(path);
    if (asset || operationalApi || instanceWrite) return next();
    return withBrand(await getInstanceBrand(), next);
  });
  app.use("*", refuseOtherAccount);
  // Lets a page ask before it navigates; the answer comes from refuseOtherAccount.
  app.post("/session/check", (c) => c.body(null, 204));
  app.use("/api/v1", corsMiddleware);
  app.use("/api/v1/*", corsMiddleware);
  app.use("/api/v1/*", requireSameOriginForSessionWrites);

  // Any uncaught error from an API handler (DB/queue/runtime) must still honour the
  // { data, error } contract — not leak Hono's plain-text 500 — and never expose internals
  //. HTML page routes keep the framework default.
  app.onError((e, c) => {
    // A NUL character in any text field: Postgres rejects it (22021 text, 22P05 jsonb). One mapping
    // here instead of per-route validation — the input is the caller's mistake, not a server fault.
    if (isNulInputError(e)) {
      if (c.req.path.startsWith("/api/")) return err("validation_error", NUL_INPUT_MESSAGE, 422);
      toastHeader(c, "bad", NUL_INPUT_MESSAGE);
      return c.text(NUL_INPUT_MESSAGE, 422);
    }
    if (c.req.path.startsWith("/api/")) {
      // A feature gated behind a PRO license surfaces as 402, not a 500.
      if (e instanceof ProRequiredError) {
        return ApiErrors.proRequired(e.feature, env.LICENSE_UPGRADE_URL, e.message);
      }
      // A tier count-limit (e.g. too many API keys on free) is also a 402.
      if (e instanceof LimitExceededError) {
        return ApiErrors.proRequired(e.kind, env.LICENSE_UPGRADE_URL, e.message);
      }
      // A service-layer ApiError (ported publishing code) carries its own code/status/details.
      if (e instanceof ApiError) {
        return apiErrorResponse(e);
      }
      console.error(`Unhandled API error on ${c.req.method} ${sanitizeForLog(c.req.path)}: ${sanitizeForLog(errorText(e))}`);
      return ApiErrors.internal();
    }
    if (e instanceof ApiError && (e.status === 404 || e.status === 422)) return c.text(e.message, e.status);
    console.error(`Unhandled error: ${sanitizeForLog(errorText(e))}`);
    return c.html(errorPage(500), 500);
  });

  // Unmatched routes: branded HTML 404 for pages; JSON contract for the API.
  app.notFound(async (c) => {
    if (c.req.path.startsWith("/api/")) return ApiErrors.notFound();
    const auth = c.req.method === "GET" && c.req.header("HX-Request") !== "true" &&
      await authenticateDashboard(c.req.raw).catch(() => null);
    if (auth) {
      c.header("Cache-Control", "private, no-store");
      return c.html(await withPageAccount(auth, () => panelErrorPage(404)), 404);
    }
    return c.html(errorPage(404), 404);
  });

  app.route("/", publicRoutes);
  // LANDING1: marketing homepage at `/` (+ its assets). Mounted before `pages` so it owns `/`
  // (which `pages` previously redirected to /overview). Logged-in visitors are redirected onward.
  app.route("/", landingRoutes);
  app.route("/", special);
  // Inbound integration webhooks (HMAC-authenticated, NOT Bearer-auth) — mounted outside /api/v1 so
  // the API-key middleware does NOT apply. Off by default (requires REELSTACK_WEBHOOK_SECRET +
  // REELSTACK_WEBHOOK_WORKSPACE_ID). Has its own onError (app-level onError only covers /api/).
  app.route("/", integrationsRoutes());
  app.route("/api/v1", v1);
  // MCP: thin client over the v1 OpenAPI spec; calls go back through this app with the caller's key.
  app.route("/", mcpRoutes(app));
  // OAuth for MCP clients: discovery, registration, consent, tokens (tokens are API keys of a grant).
  app.route("/", oauthRoutes);
  app.route("/", pages);

  return app;
}
