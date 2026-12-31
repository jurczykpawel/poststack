import { BRAND, currentBrand } from "@/lib/brand";
import { html } from "hono/html";
import { Hono } from "hono";
import { sql } from "drizzle-orm";
import { createChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { randomInt } from "node:crypto";
import { db } from "@/lib/db";
import { openApiSpec } from "@/lib/api/openapi";
import { getConfig } from "@/lib/settings/config";
import { t } from "@/lib/i18n";
import { brandingHead } from "../ui/branding";
import { assetUrl, serveAsset } from "../ui/assets";
import { loggable } from "@/lib/redact";

const docsHtml = () => html`<!doctype html>
<html>
  <head>
    <title>${t("apiDocs.title")}</title>
    <meta charset="utf-8" />
    ${brandingHead()}
    <style>@media (prefers-reduced-motion: no-preference) { @view-transition { navigation: auto; } }</style>
    <script src="${assetUrl("view-transitions.js")}"></script>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script
      id="api-reference"
      data-url="/api/v1"
      data-configuration='{"theme":"purple","layout":"modern"}'
    ></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`;

export const publicRoutes = new Hono();

// Vendored, buildless static assets (Tokyo Night admin shell: tokens.css, admin.css, htmx, Alpine,
// ps-select). Public + pre-auth so the login/register pages style correctly too. Path traversal is
// guarded in serveAsset; vendor/* is cached immutable, the rest must-revalidate.
publicRoutes.get("/instance-favicon.svg", (c) => {
  const brand = currentBrand();
  c.header("Cache-Control", "no-store");
  c.header("Content-Type", "image/svg+xml");
  return c.body(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${brand.accent}"/><circle cx="32" cy="32" r="15" fill="white"/></svg>`);
});

publicRoutes.get("/static/*", (c) => serveAsset(c, c.req.path.replace(/^\/static\//, "")));

publicRoutes.get("/api/health", async (c) => {
  try {
    // Resolve both queue objects without scanning jobs or enqueueing a probe.
    await db.execute(sql`SELECT 'graphile_worker.jobs'::regclass, 'graphile_worker.add_job'::regproc`);
    return c.json({ status: "ok", timestamp: new Date().toISOString() });
  } catch {
    return c.json({ status: "error", message: "Database or job queue unavailable" }, 503);
  }
});

publicRoutes.get("/api/docs", (c) =>
  c.html(docsHtml()),
);

publicRoutes.get("/api/v1", (c) => c.json({ ...openApiSpec, info: { ...openApiSpec.info, title: `${BRAND.name} API` } }));

publicRoutes.get("/api/captcha/challenge", async (c) => {
  const hmacKey = await getConfig("ALTCHA_HMAC_KEY");
  if (!hmacKey) {
    return c.json({ error: "Captcha not configured" }, 503);
  }
  try {
    const challenge = await createChallenge({
      algorithm: "PBKDF2/SHA-256", cost: 5000, counter: randomInt(50, 101),
      deriveKey, hmacSignatureSecret: hmacKey, expiresAt: new Date(Date.now() + 10 * 60_000),
    });
    c.header("Cache-Control", "no-store");
    return c.json(challenge);
  } catch (err) {
    console.error("[captcha/challenge] Failed:", loggable(err));
    return c.json({ error: "Failed to generate challenge" }, 500);
  }
});
