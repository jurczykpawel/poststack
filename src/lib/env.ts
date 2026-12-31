import { PUBLISHING_OAUTH } from "@/lib/settings/publishing-oauth";
import { z } from "zod";
import { isSafeAlertWebhookUrl } from "@/lib/notifications/webhook-url";

// RETAIN1: compaction window. 0 = disabled. If > 0 it must be >= 30 so the only windowed UI read
// (webhook "last 24h") always stays inside the window and never needs the aggregate.
export const historyRetentionField = z.coerce
  .number()
  .int()
  .min(0)
  .default(60)
  .refine((n) => n === 0 || n >= 30, "HISTORY_RETENTION_DAYS must be 0 (off) or >= 30");

export const operatorEmailField = z.union([z.literal(""), z.email().max(254)]).default("");

const callbackProviders = new Set(["*", "facebook", "instagram", "instagram-login", "gmail", ...Object.keys(PUBLISHING_OAUTH)]);

const originPattern = /^https?:\/\/[^/?#@\\\s]+\/?$/;

function additionalOrigins(value: string) {
  const origins = new Map<string, string>();
  if (!value.trim()) return origins;
  for (const entry of value.split(",")) {
    const address = entry.trim();
    const url = URL.parse(address);
    if (!url || !originPattern.test(address) || address.replace(/\/$/, "").endsWith(":") || origins.has(url.host)) {
      throw new Error("Invalid ADDITIONAL_APP_ORIGINS: expected comma-separated HTTP(S) origins with distinct hosts");
    }
    origins.set(url.host, url.origin);
  }
  return origins;
}

function callbackOrigins(value: string) {
  const origins = new Map<string, string>();
  if (!value.trim()) return origins;
  for (const entry of value.split(",")) {
    const [key, address, extra] = entry.trim().split("=");
    const url = address && URL.parse(address);
    if (!key || !callbackProviders.has(key) || origins.has(key) || extra !== undefined ||
        !url || !originPattern.test(address)) {
      throw new Error("Invalid OAUTH_CALLBACK_ORIGINS: expected provider=https://host or *=https://host");
    }
    origins.set(key, url.origin);
  }
  return origins;
}

const envSchema = z.object({
  // Database
  DATABASE_URL: z.string().min(1),

  // Auth
  JWT_SECRET: z.string().min(32),
  JWT_EXPIRY: z.string().default("7d"),
  // Open self-registration. Default closed: the first user (empty instance) can
  // always register to bootstrap; after that, set "true" to allow more.
  REGISTRATION_ENABLED: z.string().default("false"),
  INSTANCE_ADMIN_EMAILS: z.string().default(""),

  // At-rest encryption secret. Any passphrase >= 32 chars; sha256-derived to a 32-byte AES key
  // (see crypto.ts requireEncryptionKey — the single runtime guard). Validated here too so a
  // missing/short key fails at boot, not on the first encrypt (e.g. a channel connect).
  ENCRYPTION_KEY: z
    .string()
    .min(32, "ENCRYPTION_KEY must be at least 32 characters. Generate: openssl rand -base64 32"),

  // App
  APP_URL: z.string().url(),
  ADDITIONAL_APP_ORIGINS: z.string().default("").transform(additionalOrigins),
  OAUTH_CALLBACK_ORIGINS: z.string().default("").transform(callbackOrigins),
  OPERATOR_EMAIL: operatorEmailField,

  // Reverse-proxy trust. "" (default) = only trust X-Real-IP / the rightmost
  // X-Forwarded-For hop (the proxy's own value). Set "cloudflare" ONLY when
  // actually behind Cloudflare, to trust CF-Connecting-IP.
  TRUSTED_PROXY: z.string().default(""),

  // Object storage (S3-compatible: Backblaze B2 / R2 / MinIO). With STORAGE_ENDPOINT unset, media
  // falls back to an in-memory store (dev/tests). STORAGE_PUBLIC_BASE_URL must serve the bucket
  // publicly so platforms (Meta `url=` publish) can pull the asset. STORAGE_PUBLIC_BUCKET names the
  // shared content-addressed bucket (e.g. `tsa-media-public`) — same naming as ReelStack so a reel
  // it rendered can be linked here by reference without re-upload.
  STORAGE_ENDPOINT: z.string().default(""),
  STORAGE_REGION: z.string().default("auto"),
  STORAGE_PUBLIC_BUCKET: z.string().default(""),
  STORAGE_ACCESS_KEY_ID: z.string().default(""),
  STORAGE_SECRET_ACCESS_KEY: z.string().default(""),
  STORAGE_PUBLIC_BASE_URL: z.string().default(""),

  // ReelStack reel.completed inbound webhook (optional, OFF by default). BOTH must be set to enable
  // POST /integrations/reelstack/webhook: the HMAC shared secret (must equal ReelStack's
  // WEBHOOK_CALLBACK_SECRET) and the workspace a completed reel is auto-registered into (this app is
  // multi-tenant, so a global integration must name its target tenant). Either unset ⇒ endpoint 404s.
  REELSTACK_WEBHOOK_SECRET: z.string().default(""),
  REELSTACK_WEBHOOK_WORKSPACE_ID: z.string().default(""),

  // Altcha CAPTCHA (optional -- login/register skip verification without key)
  ALTCHA_HMAC_KEY: z.string().default(""),

  // AI rephrase (optional -- rule type "ai_rephrase" falls back to original text without key).
  // ANY OpenAI-compatible chat-completions endpoint (OpenAI, OpenRouter, Groq, Together, Ollama, …).
  // Declared here (not read ad-hoc from process.env) so the model + endpoint are a single typed
  // source with defaults, and a malformed base URL fails at boot instead of silently.
  // Provider-neutral names; the legacy OPENAI_* / AI_REPHRASE_MODEL names below remain valid as
  // aliases (resolved by settings/config.ts) so existing deployments keep working unchanged.
  AI_API_KEY: z.string().default(""),
  AI_MODEL: z.string().default("gpt-4o-mini"),
  AI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  // Optional JSON array of backup providers ([{ apiKey, model, baseUrl? }]) tried in order when the
  // primary fails for any reason. Free-form JSON string (parsed + validated in ai/client.ts, which
  // ignores malformed entries) — not a URL, so kept as a plain string here.
  AI_FALLBACKS: z.string().default(""),
  // Legacy aliases (deprecated — kept so env-based configs still validate at boot).
  OPENAI_API_KEY: z.string().default(""),
  AI_REPHRASE_MODEL: z.string().default("gpt-4o-mini"),
  OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  // Per-workspace LLM-call budget over a rolling 24h window. An ai_rephrase rule on a broad trigger
  // (welcome/default) fires one paid LLM call per inbound across ALL contacts, so an inbound flood
  // would otherwise run up an unbounded OpenAI bill; over this cap rephrase fails soft to the
  // operator's base text. Generous default for normal use; tune down for a tight budget.
  AI_REPHRASE_DAILY_LIMIT: z.coerce.number().int().positive().default(1000),
  // AIDRAFT1: per-workspace daily budget for AI auto-reply DRAFT generation (a separate clock from
  // the rephrase cap). 0 = unlimited (the default — intended for BYOK / self-hosted; Task 9 owns the
  // docs + operator gate around this). When > 0, the ai-draft worker skips generation once the
  // rolling-24h count is exhausted (no draft, no approval row).
  AI_DRAFT_DAILY_LIMIT: z.coerce.number().int().min(0).default(0),

  // Meta (optional — app starts without them, OAuth won't work until configured)
  META_APP_ID: z.string().default(""),
  META_APP_SECRET: z.string().default(""),
  META_WEBHOOK_VERIFY_TOKEN: z.string().default(""),
  INSTAGRAM_APP_ID: z.string().default(""),
  INSTAGRAM_APP_SECRET: z.string().default(""),

  // Google / YouTube (optional — needed only to connect a YouTube channel for comment automation)
  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),

  // Optional outbound webhook fired when a channel needs re-auth. Validated up front so a
  // private/link-local target (e.g. the cloud metadata endpoint) is rejected at boot rather
  // than fetched at runtime. https anywhere, or http to a hostname / loopback; a
  // private-IP *literal* is refused.
  CHANNEL_ALERT_WEBHOOK_URL: z
    .string()
    .refine(isSafeAlertWebhookUrl, "must be an http(s) URL to a public or loopback host (no private/link-local IP literals)")
    .optional(),

  // License gating (all optional — no license = free tier, full free features).
  // The operator's Sellf license token. Bootstrap/headless default; the panel can
  // override it (DB takes precedence over this env var).
  LICENSE_KEY: z.string().default(""),
  // Product slug(s) the token must match (claims.product) — guards against another
  // product's token from the same seller unlocking PostStack. Comma-separated allowlist:
  // a single install can accept several products (e.g. annual + lifetime PRO variants and
  // the business tier), each a distinct Sellf product, all valid here.
  // Default accepts the whole PostStack product family so a self-hosted install validates a license
  // from any of them out of the box: the annual (poststack-pro) and lifetime (poststack-lifetime)
  // PRO variants, the legacy `poststack` product, and the pre-rebrand `replystack-*` slugs that earlier
  // customers' tokens still carry. An operator can override to narrow/extend this.
  LICENSE_PRODUCT_SLUG: z
    .string()
    .default("poststack,poststack-pro,poststack-lifetime,replystack-pro,replystack-pro-lifetime,replystack-business"),
  // Where the "requires PRO" UI sends operators to buy a license.
  LICENSE_UPGRADE_URL: z.string().url().default("https://sellf.techskills.academy/v/poststack-plans"),
  // Optional. The instance's public domain for per-domain license binding. A license token may
  // carry a `domain` claim binding it to one buyer's domain (and its subdomains); it is honoured
  // only when THIS host falls under that domain. Empty → derived from APP_URL's host. Set this
  // explicitly when APP_URL is an internal/proxy URL that differs from the public domain the
  // license was issued for. Unbound (no domain claim) tokens ignore this entirely.
  LICENSE_DOMAIN: z.string().default(""),

  // History compaction (RETAIN1). 0 = off; positive values must be >= 30.
  HISTORY_RETENTION_DAYS: historyRetentionField,

  // In-process TTL for the dashboard stats memo (STATSCACHE1). Repeated dashboard loads reuse the
  // last aggregate over the hot raw tables (webhook_events / post_reactions) instead of re-scanning
  // on every request. 0 = off (always compute fresh); positive = max staleness in milliseconds.
  // Default 30s: stats tiles tolerate brief staleness, and it bounds DB work under a refresh storm.
  STATS_CACHE_TTL_MS: z.coerce.number().int().min(0).default(30_000),

  // Anonymous usage telemetry (TELEMETRY1). ON by default (opt-out, n8n-style): either
  // POSTSTACK_TELEMETRY_DISABLED=true or POSTSTACK_TELEMETRY_ENABLED=false turns it off. Both raw
  // flags are parsed here; loadEnv() folds them into the single resolved TELEMETRY_ENABLED boolean
  // the app reads. TELEMETRY_URL is where reports are POSTed.
  POSTSTACK_TELEMETRY_DISABLED: z.string().default("false"),
  POSTSTACK_TELEMETRY_ENABLED: z.string().default("true"),
  TELEMETRY_URL: z.string().url().default("https://telemetry.techskills.academy/v1/ingest"),

  // Webhook safe-target policy (SSRF). Secure-by-default: OFF. When "false" (default), outbound
  // webhook delivery refuses private/loopback/link-local/LAN targets. Set "true" ONLY for a
  // deliberately internal deployment that must POST to a private host. Raw string here; loadEnv()
  // folds it into the resolved WEBHOOK_ALLOW_PRIVATE_TARGETS boolean the policy reads.
  WEBHOOK_ALLOW_PRIVATE_TARGETS: z.string().default("false"),
  // Operator setting: Meta approved the "Human Agent" permission for this app. Off (default), a manual
  // DM reply past the 24h window is refused; on, it is sent with the HUMAN_AGENT tag up to 7 days.
  META_HUMAN_AGENT_APPROVED: z.string().default("false"),

  // Cron
  CRON_SECRET: z.string().min(32),

  // Runtime
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
});

function loadEnv() {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error(
      "Invalid environment variables:\n",
      parsed.error
    );
    throw new Error("Invalid environment variables. Check your .env file.");
  }

  // Surface a clear startup signal for security-relevant settings that are silently lax in
  // production: an unset ALTCHA_HMAC_KEY skips CAPTCHA on auth endpoints, and an unset
  // TRUSTED_PROXY collapses per-IP rate limiting to a single bucket. Documented in the README,
  // but a warning means a misconfigured deploy isn't quietly unprotected.
  if (parsed.data.NODE_ENV === "production") {
    if (!parsed.data.ALTCHA_HMAC_KEY) {
      console.warn("[env] ALTCHA_HMAC_KEY is unset in production — CAPTCHA verification on login/register is SKIPPED.");
    }
    if (!parsed.data.TRUSTED_PROXY) {
      console.warn("[env] TRUSTED_PROXY is unset in production — per-IP rate limiting may collapse to one bucket if behind a proxy.");
    }
  }

  // Fold the two opt-out flags into one resolved boolean. Telemetry is ON unless EITHER flag says
  // off (DISABLED=true OR ENABLED=false). "true"/"1"/"yes" are truthy, anything else falsy.
  const truthy = (v: string) => ["true", "1", "yes", "on"].includes(v.trim().toLowerCase());
  const TELEMETRY_ENABLED =
    !truthy(parsed.data.POSTSTACK_TELEMETRY_DISABLED) && truthy(parsed.data.POSTSTACK_TELEMETRY_ENABLED);

  // Secure-by-default: webhook delivery may target private/loopback/LAN addresses only when this
  // raw flag is explicitly truthy. Folded to a boolean here so the policy (Task 6) reads one type.
  const WEBHOOK_ALLOW_PRIVATE_TARGETS = truthy(parsed.data.WEBHOOK_ALLOW_PRIVATE_TARGETS);

  const META_HUMAN_AGENT_APPROVED = truthy(parsed.data.META_HUMAN_AGENT_APPROVED);

  return { ...parsed.data, TELEMETRY_ENABLED, WEBHOOK_ALLOW_PRIVATE_TARGETS, META_HUMAN_AGENT_APPROVED };
}

export const env = loadEnv();
