# Deploying & Updating PostStack

Canonical, step-by-step runbook for **standing up a new instance** and **updating an existing
one**. Written to be followed equally well by a human operator or an AI agent: every step has an
exact command and an expected result. For local development see the [README Quick Start](../README.md#quick-start).

> **Self-host model.** A production instance is a single Docker Compose stack — `nginx` →
> `web` (Hono) + `worker` (graphile-worker) + `postgres`. All state lives in Postgres
> (the `postgres_data` volume); there is no other store. Images are pulled from GHCR
> (`ghcr.io/jurczykpawel/poststack` and `ghcr.io/jurczykpawel/poststack-worker`), built and published
> by the `release.yml` GitHub Actions workflow on every `v*` tag.

---

## 0. Easiest path: StackPilot (managed, one command)

If you'd rather not hand-edit `.env`, generate secrets, or stand up a TLS proxy yourself, use
**[StackPilot](https://github.com/jurczykpawel/stackpilot)** — a self-host toolbox that does the
whole §1 below for you in one command, **including the HTTPS front (Cloudflare/Caddy + TLS)** that
Meta requires.

```bash
# Fully managed: installs the stack AND configures a Cloudflare/Caddy domain with TLS.
./local/deploy.sh poststack --domain-type=cloudflare --domain=inbox.example.com

# Or run on the target server (installs the stack with auto-generated secrets; you then
# put your own reverse proxy / Cloudflare in front for HTTPS):
curl -fsSL https://stackpilot.techskills.academy/poststack | bash
```

What it does for you, with no questions asked:

- Generates and stores all secrets in `/opt/stacks/poststack/.env` (`chmod 600`):
  `POSTGRES_PASSWORD`, `ENCRYPTION_KEY`, `JWT_SECRET`, `CRON_SECRET`, `ALTCHA_HMAC_KEY`.
- Sets `APP_URL` from `--domain`, `NODE_ENV=production`, and `TRUSTED_PROXY`
  (`cloudflare` for `--domain-type=cloudflare`, otherwise `proxy`).
- Brings up the full `nginx + web + worker + postgres` stack from the public GHCR images and
  runs migrations on cold start.

After it finishes, open `APP_URL/register` to create the owner account (§1.5), then connect Meta
(§1.6). Re-running the installer **preserves the existing `.env`** (so `ENCRYPTION_KEY` stays stable
and stored tokens keep decrypting). Update later with `./local/deploy.sh poststack --update`. What
StackPilot does **not** decide for you — Meta/Google app credentials and a PRO license — are set in
the dashboard afterward.

Everything below (§1–§5) is the **manual equivalent**: do it by hand when you want full control over
the proxy, the registry, or the host, or when you're not using StackPilot.

---

## 1. New instance

### 1.1 Prerequisites

- Docker + Docker Compose v2 on the target host.
- Network access to GHCR. The images are **public** — no login needed. (Private forks only:
  `docker login ghcr.io` with a PAT that has `read:packages`.)
- **A public HTTPS endpoint in front of the stack.** The bundled `nginx` serves plain **HTTP on
  port 80** (another host port: `HTTP_PORT=8080` in `.env`; the app itself always stays on 3000 inside the stack); Meta OAuth **and** webhooks only work over HTTPS, so you must terminate TLS in front:
  - **Cloudflare** (simplest): a proxied DNS record at your host → free edge TLS forwarding to `:80`.
    Set `TRUSTED_PROXY=cloudflare` in `.env` so per-IP rate limiting reads the real client IP.
  - **or a TLS reverse proxy** (Caddy / Traefik / nginx-with-certs) forwarding `https://your-domain`
    → `http://host:80`.
  `APP_URL` (below) must be that public `https://` URL.

### 1.2 Get the code and configure

```bash
git clone https://github.com/jurczykpawel/poststack.git
cd poststack
cp .env.example .env
```

Edit `.env`. **Required** (the app validates env with zod at boot — a missing/invalid value means
`web` refuses to start, by design):

| Var | How to generate / what to set |
|-----|-------------------------------|
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Any values; the bundled Postgres is initialized with them. |
| `ENCRYPTION_KEY` | Passphrase ≥ 32 chars — `openssl rand -base64 32`. **Encrypts OAuth tokens. Never change it after channels are connected** (existing tokens become undecryptable). |
| `ENCRYPTION_KEY_PREVIOUS` | Optional. JSON array of up to 16 previous `ENCRYPTION_KEY` passphrases, used only to read secrets stored in the newer `ps2` format after a key rotation. Unset = none. |
| `ENCRYPTION_READ_MODE` | Optional. `legacy-readable` (default) reads both the original and the `ps2` secret format. `v2-only` rejects the original format; set it only after a completed migration, and keep it when rolling back. Any other value fails startup. |
| `JWT_SECRET` | `openssl rand -hex 32` |
| `CRON_SECRET` | `openssl rand -hex 32` |
| `META_REQUEST_ADS_SCOPE` | **Optional**, default `false`. Set `true` to request `pages_manage_ads` in Facebook OAuth after Meta business verification/App Review grants ads access. Reconnect existing channels. Video in Facebook carousels also requires the Page task `ADVERTISE` and a matching granular grant, checked on connect/reconnect/managed sync. A pasted Page token cannot verify Page tasks; connect via OAuth or a User/System User token. Ordinary video posts and photo carousels do not need this scope. |
| `META_APP_ID`, `META_APP_SECRET` | From [Meta for Developers](https://developers.facebook.com). |
| `META_WEBHOOK_VERIFY_TOKEN` | Any random string you choose; you re-enter it in the Meta App Dashboard. |
| `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET` | **Optional.** Only needed to connect an Instagram account via **Instagram Business Login** (DMs + comments + follow-gate + publishing on one account, no Facebook page, at Standard Access). These are the **Instagram** app's id/secret (Meta app → Instagram product → "API setup with Instagram login") — **distinct** from `META_APP_ID`/`META_APP_SECRET`. |
| `APP_URL` | The public HTTPS URL, e.g. `https://inbox.example.com`. Used for OAuth redirects, webhook URL display and the same-origin check on sign-in and dashboard writes, so it must match the address in the browser exactly (scheme, host and port). |
| `ADDITIONAL_APP_ORIGINS` | Optional. Serve API and MCP on additional addresses, e.g. `https://old.example.com,https://api.example.com:8443`. Use comma-separated HTTP(S) origins without paths and a distinct host and port combination for each. Forward requests to the same instance and preserve the original `Host` header including any nonstandard port. Restart the app. Existing MCP clients can keep using the old address for discovery and token refresh. Unlisted hosts and an empty setting use `APP_URL`. |
| `OAUTH_CALLBACK_ORIGINS` | Optional. Keep a provider's registered callback address when the instance moves. For example, `tiktok=https://new.example.com,*=https://old.example.com` moves TikTok first. Keys are `facebook`, `instagram`, `instagram-login`, `youtube` (both flows), `gmail`, `tiktok`, `linkedin`, `threads`, and `x`. Use each key once with an HTTP(S) origin without a path. Unlisted providers use `*` or, if absent, `APP_URL`. Keep the old host redirecting callback GET requests to the same path and query on `APP_URL` so the browser sends its session cookie. Restart after changes and check Settings → Integrations. Clear this setting once all providers use `APP_URL`. |
| `WEBHOOK_ALLOW_PRIVATE_TARGETS` | **Optional**, default `false`. Webhook delivery (channel-alert hook + outbound webhooks) is secure-by-default and blocks private/loopback/LAN targets. Set `true` to allow an **internal** receiver (n8n/ntfy on the same Docker network or LAN). Cloud-metadata + link-local are **always** blocked. |
| `META_HUMAN_AGENT_APPROVED` | **Optional**, default `false`. Set `true` only once Meta has approved the "Human Agent" permission for your app. Off: a manual Facebook/Instagram DM reply after the 24h window is refused (API `422 messaging_window_closed`, Inbox reply box disabled). On: it is sent with the `HUMAN_AGENT` tag up to 7 days after the customer's last message. |
| `AI_ALLOWED_PRIVATE_TARGETS` | **Optional**, default empty. AI provider calls (model list, connection test, drafts, rephrasing) are public-internet only. A **custom Base URL on loopback/private/CGNAT** (Ollama, LM Studio) must be listed here: comma-separated hosts, IPs or IPv4 CIDRs, each with an optional `:port`, e.g. `ollama:11434,10.0.0.0/8`. Cloud metadata / link-local (`169.254.0.0/16`) is always blocked, even when listed. **Upgrading an install that uses a local model:** add its address here, otherwise AI replies stop with a `refused … address` entry in the generation log. |
| `MEDIA_DECODE_MAX_BYTES` | **Optional**, default `536870912` (512 MiB). Memory budget for checking one image on upload and URL ingestion, estimated from its header: 128 MiB reserve + file size + width × height × channels × bytes per channel, doubled for progressive JPEG, interlaced PNG and GIF (WebP and GIF count four channels). A 108 MP baseline JPEG fits. Each web/worker process decodes one image at a time, so raise it only when the containers have the memory. |
| `AI_DRAFT_DAILY_LIMIT` | **Optional**, default `0`. Caps AI-drafted reply generations per workspace over a rolling 24h window; `0` = unlimited (intended for BYOK / self-hosted). The `ai_draft` feature is **PRO** and reuses the existing `AI_API_KEY` / `AI_BASE_URL` / `AI_MODEL` config (**BYOK**) — see §2.4 for automatic schema reconciliation. |

### AI provider list

Settings → Integrations → AI provider manages one ordered instance list. The first provider is Main; later entries replace it on outages, timeouts, rate limits, no credits, invalid key/model or empty answers. Request validation errors (400/413/422), blocked targets and unreadable stored keys stop the chain. Claude uses its native Messages API, including as a replacement. The draft daily limit stays per workspace.

The release migration and `drizzle/reconcile/0025_ai_providers.sql` create `ai_providers`. On first access the app imports existing encrypted AI settings and `AI_FALLBACKS` atomically, preserving order and legacy aliases. Keys use the existing `ENCRYPTION_KEY` format. Web and worker must upgrade together. When the saved list is empty, environment defaults still apply.

`/api/v1/settings/ai/providers` supports list/connect/atomic JSON replacement, with `/reorder`, `/models`, `/test` and per-provider edit/remove/test operations. Access uses the existing `instance_ai:read` and `instance_ai:write` permissions and instance operator rules. Keys are write-only; responses contain a hint. Every save tests the connection first. The older `/settings/ai` API edits Main while preserving backups; DELETE removes Main and promotes the next entry. `verify:false` is rejected.

`latest` always points at the newest **stable** release (`vX.Y.Z`); pre-release tags such as
`v0.14.0-rc.1` are published only under their own tag and never move `latest`.

**Recommended for production:** pin the image instead of tracking `latest`, so each release is an
intentional bump:

```bash
echo "IMAGE_TAG=v0.7.1" >> .env   # the version you intend to run (latest release)
```

> **Forks / private registry:** set `IMAGE_REPO` in `.env` to your own registry path.

### 1.3 Start the stack

```bash
docker compose -f docker-compose.prod.yml up -d
```

On the first start the `web` container runs database migrations in its entrypoint **before** it
serves (the compose healthcheck has a 60s `start_period` to cover this), then the `worker` starts
once `web` is healthy. First pull/cold-start takes a minute or two.

### 1.4 Verify it is healthy

```bash
docker compose -f docker-compose.prod.yml ps          # web + worker + postgres → "Up (healthy)"
curl -fsS http://localhost/api/health                 # → {"status":"ok"} (HTTP 200)
docker compose -f docker-compose.prod.yml logs web --tail 30
# expect: migrations applied / "database up to date" → server listening
```

### 1.5 Bootstrap the admin account

Registration is **closed by default** (`REGISTRATION_ENABLED` unset/`false`), but the **first**
account on an empty instance can always register, to create the owner.

1. Open `APP_URL/register` and create your account **immediately** after deploy (or keep the
   instance network-restricted until you have).
2. Leave `REGISTRATION_ENABLED` off so no further self-signups are possible.
3. Set `INSTANCE_ADMIN_EMAILS=owner@example.com,admin@example.com` to identify the accounts
   that administer this instance, then restart the app. Matching trims spaces and ignores case.
   A nonempty list replaces the default operator selection; the listed accounts must exist.
   With the variable empty/unset, the earliest existing user (`created_at`, then `id`) is the
   operator. Use an explicit list to keep operator selection independent of account deletion.

Only operator **sessions** can save/clear shared integration credentials and activate/remove
licenses, including `POST`/`DELETE /api/v1/license`. Workspace API keys cannot perform these
operations; `GET /api/v1/license` remains available with `settings:read`. Other users see
“Managed by the instance operator” in Settings. Message retention remains a workspace setting;
`HISTORY_RETENTION_DAYS` and telemetry configuration remain operator environment settings.
This also applies when `REGISTRATION_ENABLED=true`: owning a workspace does not make a user
an instance operator. Review the operator email list before opening registration.

YouTube comments are kept for 30 days; a shorter workspace message retention still applies.

### 1.6 Connect Meta + verify the webhook

1. In the Meta App Dashboard set the webhook callback URL to `APP_URL/api/webhooks/meta` and the
   verify token to your `META_WEBHOOK_VERIFY_TOKEN`. Confirm the handshake from the host:
   ```bash
   curl -s "http://localhost/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=$META_WEBHOOK_VERIFY_TOKEN&hub.challenge=ping123"
   # → must echo back: ping123
   ```
2. In the dashboard go to **Channels** and connect your first Facebook Page / Instagram account.
   PostStack auto-subscribes the page to the required webhook fields (see **Webhooks → Subscriptions**
   in the dashboard for active-vs-expected status).
3. **(Optional) Instagram Business Login.** To connect a single Instagram account directly — for
   DMs + comments + follow-gate + publishing, **without** a Facebook page — set `INSTAGRAM_APP_ID` /
   `INSTAGRAM_APP_SECRET` (§1.2) and, in the Meta app's **Instagram → "API setup with Instagram login"**
   screen, enter `APP_URL/api/oauth/instagram-login/callback` under **Set up Instagram business login**.
   The webhook callback there is the **same** `APP_URL/api/webhooks/meta` (fields: `messages`,
   `messaging_postbacks`, `message_reactions`, `messaging_seen`, `comments`, `live_comments`). Give the
   Instagram account the **Instagram Tester** role and accept the invite on Instagram — required at
   Standard Access even in Live mode. Then use **+ Connect channel → Instagram** on the Channels page. Full
   steps: [README → Instagram Business Login](../README.md#instagram-business-login-required-for-instagram-dms).

> **Two paths for Instagram.** A **Facebook / System User** connection (see
> [META_SYSTEM_USER_SETUP.md](META_SYSTEM_USER_SETUP.md)) bulk-connects **all** linked Instagram
> accounts but only for **publishing and comments** — Instagram DMs are **not** delivered that way at
> Standard Access. **Instagram Business Login** connects one account at a time, including **DMs**. Both
> run at Meta **Standard Access** (no App Review for your own accounts).

> **Webhook delivery is secure-by-default.** Outbound webhook delivery (the channel-alert hook and
> the per-workspace outbound webhooks) resolves the target's DNS and connects pinned to the validated
> IP, blocking private/loopback/LAN addresses by default (cloud-metadata + link-local are blocked
> always). If your alert or outbound webhook points at an **internal** receiver — e.g. an n8n/ntfy on
> the same Docker network or LAN — set `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` (§1.2) to allow it.

---

## 2. Updating an existing instance

Migrations are **forward-only**. Within a release line the schema is backward-compatible, so the
running old container keeps working until the moment it is swapped.

### 2.1 Simple update (brief blip)

Bump the tag, pull, recreate:

```bash
sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=v0.5.0/" .env   # or: echo "IMAGE_TAG=v0.5.0" >> .env
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
```

The new `web` container migrates on cold start before serving. There is a short downtime window
while `web` is being recreated (cold start + migration). Fine for most self-hosters.

### 2.2 Zero-blip update (recommended — mirrors CI)

Run migrations as a **separate one-shot** while the old `web` keeps serving, then recreate only
`web` + `worker` and let Compose wait for the healthcheck before returning:

```bash
docker compose -f docker-compose.prod.yml pull

# Migrate via a throwaway container. NOTE: the image entrypoint runs migrate AND then serves
# (never exits), so override it with `--entrypoint bun` to run only the migration and exit.
docker compose -f docker-compose.prod.yml run --rm --no-deps \
  --entrypoint bun web scripts/migrate.ts

docker compose -f docker-compose.prod.yml up -d --no-deps --wait --wait-timeout 180 web worker
docker image prune -f
```

Benefits: a bad migration aborts the deploy **before** it touches the live `web`; the new web's
boot-migrate becomes a fast no-op; `--wait` makes the command fail honestly if the new container
never becomes healthy. This is exactly what the CI `release.yml` does on every deploy.

### 2.3 Verify

```bash
docker compose -f docker-compose.prod.yml ps          # all "Up (healthy)"
curl -fsS http://localhost/api/health                 # 200
```

### 2.4 Automatic schema reconciliation

Some schema changes were folded into migration `0004` before release. Drizzle does not replay an
already applied migration, so existing databases also need the corresponding schema deltas.

The startup runner (`scripts/migrate.ts`, also available as `npm run db:migrate:deploy`) applies all
`drizzle/reconcile/*.sql` files in filename order **after** the regular Drizzle migrations, under the
same advisory lock. Each file runs in its own transaction on every invocation and must be idempotent.
The runner then migrates the Graphile Worker queue under the same lock before web starts serving.
`/api/health` returns 503 if the queue view or enqueue function is missing. A healthy web process
can accept messages while the worker is offline. Delivery starts when the worker runs.

This works identically on TEST, PROD and self-hosted instances, including fresh databases. The SQL
files ship in the app image; no private scripts or manual SQL step are required.

Deploy normally (§2.1 / §2.2). Successful files log `[migrate] reconcile <file> ok`. A failure rolls back
that file and exits nonzero before the app starts; previously committed files remain safe to rerun.
For a one-shot migration before replacing the live app, use the command in §2.2.

When appending a schema change to a migration that may already have been applied, **also add an
idempotent `NNNN_<slug>.sql` file under `drizzle/reconcile/`**. Keep files ordered by dependency and
ensure repeat runs preserve existing data and the final schema, including renamed columns.
`drizzle-kit migrate` alone does not execute reconciliation files.

AI-drafted replies remain **PRO**, use the existing `AI_*` provider config (**BYOK**) and respect
`AI_DRAFT_DAILY_LIMIT` (default `0` = unlimited).

### 2.5 Bundled nginx config and upload limits

`docker/nginx.conf` comes from your checkout, not from the app image, so pulling a new image does not
update it. When a release changes it, update the checkout and recreate only nginx:

```bash
git pull
docker compose -f docker-compose.prod.yml up -d --no-deps --force-recreate nginx
docker compose -f docker-compose.prod.yml exec nginx nginx -t
```

StackPilot installs keep their own `nginx.conf` in the stack directory. A proxy in front of nginx can
have its own request size limit (Cloudflare: [100 MB on Free and Pro](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/)).
If you raise `MEDIA_MAX_BYTES` above 4 GiB, raise `client_max_body_size` for `/api/v1/media` too.

---

## 3. Rollback

A deploy that turns out bad is rolled back by pinning the previous good tag and bringing the stack
back up (the schema is compatible within a release line):

```bash
sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=v0.4.17/" .env      # the last good tag
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d --no-deps --wait web worker
```

Pinning `IMAGE_TAG` to an explicit version (not `latest`) is what makes rollbacks predictable —
you always know which version is live and which to fall back to.

> A rollback **across** a release line that dropped/renamed columns is not safe (migrations are
> forward-only). Restore from a backup (§4) if you must go back that far.

### 3.1 Emergency rollback by image digest

Use a known-good pair of web and worker digests from the same release. Final releases that include
`release-images.json` in their GitHub release assets record the pair in `web` and `worker`. Check
that the manifest's `tag` matches the release you intend to restore. For an older release without
a manifest, use the recorded deployment digests or inspect both image tags with
`docker buildx imagetools inspect <image>:<tag>`. Match each displayed manifest digest against your
deployment records when available. Both images must still be available in the registry.

Run this on the deployment host in the stack directory, with the same Compose project name you use
for normal deployments. Set `compose_file` to the base Compose file for the running stack.

```bash
(
  set -euo pipefail
  compose_file=docker-compose.prod.yml
  image_repo=ghcr.io/jurczykpawel/poststack # set this to your registry path if you use a fork
  web_digest='sha256:REPLACE_WITH_WEB_DIGEST'
  worker_digest='sha256:REPLACE_WITH_WORKER_DIGEST'
  [[ "$web_digest" =~ ^sha256:[0-9a-f]{64}$ && "$worker_digest" =~ ^sha256:[0-9a-f]{64}$ ]]

  cat > docker-compose.rollback.yml <<YAML
services:
  web:
    image: ${image_repo}@${web_digest}
  worker:
    image: ${image_repo}-worker@${worker_digest}
YAML
  compose=(docker compose -f "$compose_file" -f docker-compose.rollback.yml)
  "${compose[@]}" pull web worker
  "${compose[@]}" up -d --no-deps --pull never --wait --wait-timeout 180 web worker
  "${compose[@]}" ps
)
```

Verify the instance's `/api/health` endpoint returns HTTP 200. Keep passing both Compose files for
operations that recreate containers until you deliberately deploy another version. At that point,
set the desired `IMAGE_TAG` and return to the base Compose file.

---

## 4. Backups

Run these in bash. `pipefail` makes the command end with a non-zero code when the dump fails; keep that line
in a scheduled backup too. The single quotes matter: the user and database names are read inside the container.

```bash
set -o pipefail
# Logical dump (plain SQL; restore with psql)
docker compose -f docker-compose.prod.yml exec -T postgres \
  sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' | gzip > "poststack-$(date +%F).sql.gz"
```

Check every backup before you rely on it. This prints `PostgreSQL database dump complete` for a full one and
nothing for an empty or cut-off one:

```bash
gunzip -c "poststack-$(date +%F).sql.gz" | tail -n 10 | grep "dump complete"
```

Restore into an empty database: on a new stack start only Postgres, restore, then start the rest.

```bash
set -o pipefail
docker compose -f docker-compose.prod.yml up -d --wait postgres
gunzip -c poststack-2026-06-16.sql.gz | \
  docker compose -f docker-compose.prod.yml exec -T postgres \
  sh -c 'psql -v ON_ERROR_STOP=1 --single-transaction -U "$POSTGRES_USER" "$POSTGRES_DB"'
docker compose -f docker-compose.prod.yml up -d
```

### Deleted media in versioned storage

Set an expiration rule for hidden versions in your versioned media bucket. For
[Backblaze B2](https://www.backblaze.com/docs/cloud-storage-lifecycle-rules), the
recommended rule for a dedicated media bucket is:

```json
{
  "fileNamePrefix": "",
  "daysFromHidingToDeleting": 30,
  "daysFromUploadingToHiding": null
}
```

The empty prefix covers the whole bucket. In a shared bucket, use the prefix that
contains this instance's media files. B2 deletes eligible hidden versions on its
next daily lifecycle run after 30 days. The rule also applies to versions that
were already hidden. Object Lock can prevent their deletion. Tell users the
effective retention period for their deleted media, accounting for the lifecycle
schedule and any copies stored separately.

---

## 5. Troubleshooting

| Symptom | Cause / fix |
|---------|-------------|
| `web` crash-loops with a migration error | The DB is not in a consistent state (e.g. tables exist without the drizzle journal). The entrypoint fails hard on migration errors by design — better than serving on a wrong schema. Restore from backup or start on a fresh `postgres_data` volume. |
| `web` won't start, exits immediately | Invalid/missing env var (zod validation). Check `docker compose logs web` — it names the failing variable. |
| Webhook handshake returns nothing / wrong value | `META_WEBHOOK_VERIFY_TOKEN` in `.env` doesn't match the token entered in the Meta dashboard. |
| `worker` never starts | It is gated on `web` being healthy (so the schema exists first). Fix `web` health and the worker follows. |
| Claude.ai / ChatGPT connector fails before the PostStack sign-in screen | The connector discovers OAuth from `APP_URL`: it must be the public HTTPS address (no trailing path) and the proxy must pass `/mcp`, `/.well-known/oauth-*` and `/oauth/*` to the app. Check `curl -s https://your-domain/.well-known/oauth-protected-resource/mcp`: `resource` must equal the connector URL `https://your-domain/mcp` exactly. MCP and connectors need a PRO license (API access). See [README → MCP server](../README.md#mcp-server-ai-agents). |
| Connections exhausted at scale | See [README → Database connection sizing](../README.md#database-connection-sizing). Raise Postgres `max_connections` or lower `DB_POOL_MAX` before adding replicas. |

### Publishing OAuth credentials

The instance operator can set YouTube direct publishing, TikTok, LinkedIn, X and Threads
client IDs/keys and secrets in **Settings → Integrations**. Google also shows the separate
`GOOGLE_CLIENT_*` pair used by the dedicated YouTube/Gmail connection flow; direct publishing
uses `YOUTUBE_CLIENT_*`. A YouTube access token is renewed with `GOOGLE_CLIENT_*` first; if
Google refuses that pair or it is not set, the `YOUTUBE_CLIENT_*` pair is tried. A pair with an
empty value is skipped, so a channel connected in the dashboard needs only `GOOGLE_CLIENT_*`.
Both YouTube connections also request `openid`, to keep the Google access on channel removal while
the same Google account is connected elsewhere on the instance. A channel connected earlier gets
this protection after it is connected again.

Settings are stored encrypted in the existing instance settings table and override the
matching environment variables. Blank form fields keep their current values; **Use environment
value** clears a stored field. No restart is needed: writes invalidate the web process cache,
and other processes, including workers, pick up changes within the existing 30-second cache TTL.

Automation can use `GET` / `PUT /api/v1/settings/publishing-oauth` with an operator session or
an operator-created API key with explicit `instance_config:read` / `instance_config:write`.
PUT accepts an object mapping the environment key names to non-empty values; omitted fields
stay unchanged. Responses include source (`db`, `env`, `unset`) and masked secret status only.
See `/api/docs` for the accepted keys.

### Comments on Threads

The **Threads** tile requests `threads_basic` and `threads_content_publish`. The automatic first
comment also needs `threads_manage_replies`. Add that permission to your Meta app (app dashboard →
**Use cases** → the Threads API use case → permissions), then open the Threads channel in PostStack
and click **Allow comments on Threads** in its **First comment** panel. Reconnecting that channel
asks for the permission again.

Accounts that have a role in the Meta app (for example Threads testers) can grant it without App
Review. Any other account needs the permission to pass App Review with Advanced Access.

### LinkedIn Company Pages

The **LinkedIn** tile connects your personal profile (`openid`, `profile`, `w_member_social`)
and works with any LinkedIn app that has *Sign In with LinkedIn using OpenID Connect* and
*Share on LinkedIn*. The **LinkedIn Company Page** tile additionally requests
`w_organization_social` and `r_organization_admin`, so the LinkedIn app must also include the
**Community Management API** product. Without it LinkedIn rejects the authorization and
PostStack shows a message; the profile connection keeps working.

Use a separate LinkedIn app for each PostStack instance. A change in permissions on one
instance can invalidate the same member’s tokens on another instance using the same app.
Once a workspace has a Company Page that is neither disabled nor deleted, profile connections
also request Page permissions. Reconnecting refreshes the member’s active channels and those
awaiting reconnection. Reconnect older Pages if their tokens have already expired.

After signing in, pick where to publish: your profile and/or every Page on which you are a
**Super admin** or **Content admin**. Each ticked account becomes its own channel (the Page
name is its display name; all formats — text, image, video, article — are published as the
Page). The same redirect URL is used (`/api/oauth/connect/linkedin/callback`). Reconnecting a
Page channel opens the Company Page flow again. If you lose the Page role, publishing fails with
a permission error naming the required role.

### TikTok tokens from another app

OAuth through the instance's configured TikTok app remains the default. As an advanced alternative,
open **Channels → Connect channel → TikTok — Advanced: paste a token** and enter `access_token`,
`refresh_token`, `client_key` and `client_secret` from the app that issued that token. This option is
available even when the instance's TikTok app is not configured. New TikTok channels use the same
PRO gate as OAuth connections.

Automation can POST the same four fields with `platform: "tiktok"` to
`/api/v1/channels/connect-token` using a key scoped to `channels:write`. Success returns
`{ "data": { "connected": 1 }, "error": null }`. See `/api/docs` for the full contract.

PostStack validates `/v2/user/info/` and refreshes during connection to verify the issuing app,
establish the real expiry from `expires_in`, and recover an expired access token. The channel's
`platform_id` is the validated `open_id` (TikTok scopes it to the issuing app). Both tokens and the
issuing app credentials live together in the encrypted channel token field, never in API responses.
The hourly scan starts refreshing within one hour of expiry, saves rotated refresh tokens and uses
the channel's issuing app credentials. Existing OAuth channels continue using instance credentials.
No schema migration or instance credential replacement is needed. Reconnect from the channel detail
page using all four fresh values if TikTok revokes the grant. Avoid sharing the same rotating refresh
token across installations or other clients; use separate grants for TEST and PROD.

Permissions (`user.info.basic`, plus `video.upload` / `video.publish` as needed), app review and media
URL verification belong to the **issuing app**. Configure `TIKTOK_PULL_URL_PREFIX` for that app's
verified media location. See TikTok's [refresh API](https://developers.tiktok.com/docs/en/oauth-refresh-a-user-access-token)
and [user info API](https://developers.tiktok.com/docs/en/tiktok-api-v2-get-user-info).

### TikTok media URL prefix (photo posts)

TikTok pulls media only from a domain or URL prefix verified in your TikTok app (Developer
Portal → app → **URL properties**; a domain needs a DNS TXT record, a URL prefix a file served
at that prefix). Set `TIKTOK_PULL_URL_PREFIX` to that HTTPS prefix (for example the public base
of your media bucket) in the `web` and `worker` environment. Videos outside the prefix fall back
to FILE_UPLOAD; **photo posts (1–35 WebP/JPEG images, ≤ 20 MB each) have no upload fallback**, so
a photo URL outside the prefix is rejected with a clear error before anything is sent to TikTok.
Until the app passes TikTok review (sandbox/unaudited), Direct Posts are visible only to the
creator (*Only me*), and TikTok returns no public post id for them.

### Public operator contact

Set `OPERATOR_EMAIL=operator@example.com` to publish this instance’s contact on `/contact` in standard mode. The value must be a valid email address; invalid values stop startup. If unset or empty, the page asks visitors to “contact the administrator of this instance” and shows no address. Other public pages link to `/contact`. White-label instances continue to use the contact email from their branding settings. The product attribution in the footer is independent of the operator contact.
