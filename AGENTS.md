# AGENTS.md - PostStack

## Project Overview

**PostStack** — self-hosted, source-available multi-channel social media management platform
(Facebook, Instagram, YouTube, Telegram + Gmail reply/inbox; extensible via the provider pattern):
publishing & scheduling + inbox auto-replies + drip sequences + CRM.
**Elastic License 2.0** (source-available, NOT open-source/AGPL — see LICENSE + CLA.md).
One-command startup via Docker Compose.

Alternative to ManyChat / Buffer / Hootsuite, without vendor lock-in.

Terminy domenowe → [docs/domain-glossary.md](docs/domain-glossary.md); używaj ich w kodzie, UI i rozmowie; nowy termin dopisz tam.

## Task Tracking (private — never commit)

All planned work lives as **one task per file** under `priv/tasks/*.md`. This directory is **gitignored** — it must never land in the public history.

**Always use this system. Do not invent ad-hoc TODO lists.**

- **Read `priv/tasks/INDEX.md` first** — it's the board (every task with status + priority).
- **One task = one file.** Never lump multiple tasks into a single file. New task → new `priv/tasks/<ID>-<slug>.md` with frontmatter: `id, title, status, priority, area, epic, depends_on, created, tags`.
- **Status:** `queued` | `active` | `parked` | `done`. **Priority:** 1–100 (higher = pilniejsze).
- Starting work → set `status: active`. Finishing → set `status: done` and update `INDEX.md`.
- Found a stray TODO/note (incl. `TODO.md`)? Migrate it into a `priv/tasks/` file; don't leave parallel backlogs.

## Stack

| Layer | Tech |
|-------|------|
| Framework | Hono (web server + API), `hono/html` SSR |
| UI | Server-rendered HTML + htmx + Alpine.js (no client framework) |
| Language | TypeScript 5 |
| Database | PostgreSQL + Drizzle ORM |
| Queue | PostgreSQL (graphile-worker) |
| Styling | Plain CSS (CSS variables, dark theme) — no UI framework |
| Platforms | Registered SocialProvider implementations: Facebook, Instagram, Telegram, YouTube and Gmail |
| Auth | Custom JWT (jose) |
| Encryption | AES-256-GCM (Node.js crypto) |
| Runtime | Bun (web + worker); Vitest on Node for tests |
| Infra | Docker Compose |

## Architecture

```
Web process (Hono, on Bun):
  - src/server/app.ts             → Hono app: security headers, CORS, routing
  - /api/webhooks/meta            → enqueue jobs
  - /api/oauth/facebook|instagram|instagram-login → OAuth callbacks (instagram-login = Instagram Business Login)
  - /api/cron/token-refresh       → token refresh trigger
  - /api/v1/*                     → REST API (handlers in src/server/handlers/v1, delegated)
  - /inbox, /channels, ...        → server-rendered dashboard (htmx + Alpine)

Worker process (graphile-worker, on Bun):
  - incoming-messages worker  → contact upsert → rule engine → enqueue reply
  - outgoing-messages worker  → Meta Graph API send
  - token-refresh worker      → refresh expiring OAuth tokens
  - sequence-steps worker     → deliver drip sequence messages
```

> **Instagram Business Login routing:** when a channel has no Facebook page token (an IG-Login-only
> account), Instagram messaging/comments/publish calls route to `graph.instagram.com` using the
> IG-Login (IGQW) token instead of `graph.facebook.com` with a page token.

## Landing / marketing site (READ THIS before "deploying the landing")

The `landing/` Astro site is **NOT a separate deployment** and does **NOT** live on a separate
domain or Cloudflare Pages. It is **built into the app Docker image** and served by the app itself:

- `docker/Dockerfile` has a `landing` build stage (`npm run build` in `landing/`) and copies
  `landing/dist` into the runtime image.
- `src/server/routes/landing.ts` serves the runtime instance website from `src/server/ui/public-site/`
  at `/` and eight informational pages, including `/privacy` and `/terms`. Logged-in visitors to `/`
  are redirected to `/overview`. The Astro build still supplies static assets (`/_astro/*` and root assets);
  its marketing homepage is retained for the separate marketing-site work.

**So the landing and the app are one deployment, on one domain (`poststack.techskills.academy`).**
To ship landing changes, **cut a normal app release** (bump version → tag `v*` → `release.yml` builds the
image incl. the fresh `landing/dist` → auto-deploy TEST → manual PROD). There is no CF Pages step and no
DNS cutover. (The `app.poststack.techskills.academy` split mentioned in some marketing copy was an
abandoned plan — a cert issue on the subdomain — so the app currently lives on the apex; treat any
"app on a subdomain / deploys independently" wording as stale.)

## API-First Design

PostStack is API-first for operational data and automation at `/api/v1/*`. Interactive channel
connection and reconnection remain logged-in dashboard flows at `/api/oauth/*`.

- **Dual auth:** session JWT cookie (dashboard) + `Authorization: Bearer sk_live_<key>` (external, prefix from `BRAND.idPrefix`)
- **CORS:** enabled on all `/api/v1/*` routes
- **OpenAPI spec:** `src/lib/api/openapi.ts` — update when adding new routes
- **Scalar UI:** `/api/docs` (no npm dep, CDN-loaded)
- **Response shape:** always `{ data, error, meta? }` — use helpers from `src/lib/api/response.ts`
- **REST auth:** use `authenticateWithScope(request, scope)` for scoped `/api/v1/*` operations
- **Interactive OAuth auth:** starts use `authenticateSession(request)` and callbacks use the shared
  `authenticateOAuthCallback(request, state, flow)` boundary; API keys must not start or finish these flows

## Key Directories

```
src/
├── server/               # Hono app
│   ├── app.ts            #   factory: security headers, CORS, route mounting; index.ts (entry)
│   ├── routes/           #   public/v1/special/pages/dashboard routers
│   ├── handlers/         #   framework-neutral HTTP handler modules (routes delegate here)
│   ├── ui/               #   hono/html templates + CSS
│   └── middleware/       #   security-headers, page-auth
├── lib/
│   ├── platforms/        # Registered SocialProvider implementations: Facebook, Instagram, Telegram, YouTube and Gmail
│   ├── rules/            # matcher.ts + executor.ts (keyword auto-reply)
│   ├── auth/             # JWT sessions + API keys
│   ├── queue/            # graphile-worker client (addJob + task list)
│   ├── workers/          # Worker implementations (graphile tasks)
│   ├── crypto.ts         # Token encryption/decryption
│   └── db.ts             # Drizzle client singleton
src/db/
├── schema.ts            # Full schema (contacts, channels, rules, flows, sequences) + enums
└── relations.ts         # Drizzle relational-query relations
worker/
└── inbox-worker.ts       # graphile-worker entrypoint (separate process)
drizzle/
└── 0000_init.sql         # Generated SQL migrations (drizzle-kit)
docker/
├── Dockerfile
├── Dockerfile.worker
└── nginx.conf
```

## Reference Implementations

Design was informed by internal reference implementations kept in a private workspace (not part of this public repo): a flow engine, a trigger matcher, a platform adapter, and a set of self-hosted n8n reference workflows. The relevant interfaces are documented inline throughout this file.

## Development

```bash
# Start dependencies
docker compose up postgres nocodb

# Install + migrate (npm for deps + drizzle-kit; runtime is Bun)
npm install
npm run db:migrate

# Run web (Hono on Bun, terminal 1)
npm run dev

# Run worker (graphile-worker on Bun, terminal 2)
npm run worker
```

### Clean worktree: start and verify

Run `npm run verify:local` from a clean checkout with Node >=22.12, npm, Bun and Docker Compose v2 available (Docker running). No `.env` or real provider keys are needed. The command installs locked dependencies, builds `landing/dist`, installs Chromium, starts an isolated PostgreSQL container on loopback **55479**, migrates and seeds the E2E workspace, starts the app on **3397** (captcha server: **3398**), and runs the Chromium section sweep in FREE and PRO, auth unit tests and section integration tests. It saves a full-page authenticated dashboard screenshot to **`/private/tmp/poststack-verify.png`**. External publishing and the worker are not started; licenses use the existing offline test fixture and telemetry is disabled.

Override `E2E_PORT`, `CAPTCHA_E2E_PORT`, `E2E_PG_PORT`, or `E2E_SCREENSHOT` before the command if needed. Only one verification run at a time. Servers stop and the temporary Compose project and its database volume are removed automatically on success or failure; **Ctrl+C** stops an active run. After a forced kill, find its `poststack-verify-*` project with `docker compose ls`, then run `docker compose --env-file /dev/null -p <project> down --volumes` from this checkout.

## Environment Variables

See `.env.example`. Required:

| Var | Purpose |
|-----|---------|
| `DATABASE_URL` | PostgreSQL connection string |
| `ENCRYPTION_KEY` | Passphrase >= 32 chars, sha256-derived (`openssl rand -base64 32`) |
| `JWT_SECRET` | Auth JWT secret |
| `META_APP_ID` | Facebook App ID |
| `META_APP_SECRET` | Facebook App Secret |
| `INSTAGRAM_APP_ID` | Optional. Instagram app ID for **Instagram Business Login** (connect one IG account directly; IG DMs at Standard Access). Distinct from `META_APP_ID`. |
| `INSTAGRAM_APP_SECRET` | Optional. Instagram app secret for Instagram Business Login. Also a valid webhook-signature secret (dual-secret verify). Distinct from `META_APP_SECRET`. |
| `OPERATOR_EMAIL` | Optional. Valid email shown on `/contact` in standard mode. Unset/empty: ask the instance administrator, without an address. White-label uses its branding contact. |
| `APP_URL` | Public URL (for OAuth redirect + webhook URL display) |
| `AI_PROVIDER` | Optional. `openai` \| `anthropic` \| `openrouter` \| `groq` \| `custom`; presets bring their own Base URL (Claude is called natively via `/v1/messages`). Unset = inferred from `AI_BASE_URL`. Normally set from Settings → Integrations → AI provider or `PUT /api/v1/settings/ai` (scope `instance_ai:write`, operator only). |
| `AI_ALLOWED_PRIVATE_TARGETS` | Optional. AI provider calls are public-only; a custom Base URL on loopback/private/CGNAT (Ollama, LM Studio) must be listed here (hosts, IPs, IPv4 CIDRs, optional `:port`). Link-local/cloud metadata always blocked. |
| `CHANNEL_ALERT_WEBHOOK_URL` | Optional. Outbound webhook POSTed when a channel needs re-auth |
| `WEBHOOK_ALLOW_PRIVATE_TARGETS` | Optional. Default false. Webhook delivery (alert + outbound) is secure-by-default and blocks private/loopback/LAN targets; set true to allow an internal receiver (n8n/ntfy on the same Docker network/LAN). Cloud-metadata + link-local always blocked. |
| `HISTORY_RETENTION_DAYS` | Optional. Compaction window in days; 0 = off; default 60; if set must be >= 30 |
| `AI_DRAFT_DAILY_LIMIT` | Optional. Default `0` = unlimited. Caps **AI-drafted reply** generations per workspace over a rolling 24h window. The `ai_draft` feature is **PRO** and reuses the existing `AI_*` provider config (`AI_API_KEY` / `AI_MODEL` / `AI_BASE_URL`, **BYOK**). Schema ships inside migration `0004`; startup automatically applies the public idempotent deltas in `drizzle/reconcile/` for existing databases (see docs/DEPLOY.md §2.4). |

## Important Rules

- **No release while anything is open:** `release.yml` runs `release-gate.yml` (`scripts/release/open-items-gate.sh`) first on every `v*` tag; nothing builds or deploys while a pull request, issue, Dependabot or code scanning alert is open, and any API error also fails it. Secret scanning alerts and triage/draft security advisories are invisible to `GITHUB_TOKEN`, so they are checked only by the mandatory local run at cycle start (no PAT, by owner decision). Planned work has a milestone named after its version (`v0.28.0`): a later version than the released one waits without a time limit, the released or an earlier one blocks. A non-critical PR or issue without a milestone may wait with label `deferred-next-release`, and only until it has been open for 30 days. Security alerts and items labelled `bug` or `security` (or of issue type Bug) never wait. Procedure: see Release procedure.
- **Documentation ships with the change:** every entry under `[Unreleased]` in `CHANGELOG.md` ends with the files that document it, `<!-- docs: README.md docs/STORIES.md -->`, updated in the same branch, or with `<!-- docs: none, <specific reason> -->` when nothing documented changed (`src/lib/api/openapi.ts` counts for API fields). `scripts/release/docs-gate.sh` runs in CI and on every tag, and stops a release with an entry that names no documentation or a file unchanged since the last release.
- **ALWAYS read `vault/brands/_shared/reference/coding-standards.md` before writing code**
- **Security:** See `vault/brands/_shared/prompts/checklists/security.md`
- **OAuth tokens NEVER in plaintext** — always `encryptTokens()` before DB write, `decryptTokens()` before use
- **Token encryption key has NO hardcoded fallback** — missing key = throw, never silent default
- **Webhook handlers return 200 immediately** — enqueue job, process async (Meta retries on timeout)
- **Every DB query scoped by workspace_id** — never query cross-workspace
- **No secrets in commit messages** (public repo = public history)
- **NEVER `npm install` on server** — always prebuild artifacts, deploy via Docker
- **Folded migrations:** every schema change appended to the current release migration MUST also have an idempotent `drizzle/reconcile/NNNN_<slug>.sql` delta. `scripts/migrate.ts` runs these in filename order after Drizzle migrations, each in a transaction under the same advisory lock, on TEST/PROD/self-host. Repeated runs must preserve data and the final schema; use `npm run db:migrate:deploy` to run both stages.
- **Schema: every status/state is an enum from day 1** — never a `String` with an enumerating comment, never a new boolean per state. Each `*_id` column has a Drizzle `foreignKey` with an explicit `onDelete`.

## Release procedure

1. **Start of the release cycle, before the full test gate** (`priv/scripts/gate.sh`): run `GATE_VERSION=vX.Y.Z scripts/release/open-items-gate.sh start` (the version you are releasing) with your own `gh` login (needs repository admin to see secret scanning alerts and draft advisories). **Mandatory:** it is the only check of secret scanning alerts and triage/draft security advisories; the server-side gate cannot see them. Merge, fix or close everything it lists so it lands in the candidate before testing. A non-critical PR or issue may wait with the milestone of a later version, or (e.g. a tool or image bump, no milestone) with label `deferred-next-release` until it is 30 days old (counted from creation; `GATE_DEFER_MAX_DAYS`); then it blocks again. Bugs, security items and all security alerts cannot wait.
2. Compare the documentation with the code: open every file named in the CHANGELOG entries of this version, plus the README features and `landing/src/content/landing.ts`, check their claims against the code, fix what is out of date, and re-read each `none` reason. The docs gate proves only that a file was changed, not that it is right. Then decide for each new feature whether the product site (separate repo `poststack-landing`, https://get-poststack.techskills.academy) should mention it or says something that is no longer true; if so, open a card for the `strony` line with the facts and "publish after vX.Y.Z is released".
3. Test the candidate, bump the version, tag `v*`. Run `GATE_VERSION=vX.Y.Z scripts/release/open-items-gate.sh` again (same `gh` login) right before pushing the tag; the pre-push hook only sees a tag pushed together with new commits.
4. On the tag, `release.yml` repeats the check server-side (`--no-verify` does not skip it) with `GITHUB_TOKEN` only (`pull-requests`, `issues`, `security-events`, `vulnerability-alerts`: read): pull requests, issues, Dependabot and code scanning alerts. Its log states that secret scanning and advisories were not checked there. Anything opened since step 1 blocks the release: handle it and push a new tag. A 403 on Dependabot alerts fails the gate ("GITHUB_TOKEN cannot read Dependabot alerts here"); tell the coordinator, do not work around it with a token.
5. No personal access token or extra secret is used (owner decision). `.github/actionlint.yaml` ignores only the `vulnerability-alerts` permission key, which actionlint 1.7.12 does not know yet.
6. The PROD `workflow_dispatch` deploys an already gated tag and does not rerun the gate.
7. A tag runs the workflow and script of the commit it points to; who may create or move `v*` tags is controlled by the `protect-release-tags` ruleset.

## Phases

| Phase | What | Status |
|-------|------|--------|
| 0 | Project skeleton, auth, Docker Compose | done |
| 1 | OAuth channels (FB + IG), webhook receiver | done |
| 2 | Inbox core, manual reply, queue worker (graphile-worker) | done |
| 3 | Rule engine (keyword auto-reply) | done |
| 4 | Sequences (drip campaigns) | done |
| 5 | Comment automation (comment → DM) | done |
| 6 | Contacts CRM | done |
| 7 | API keys, token refresh, settings page, cron | done |
| 8 | OpenAPI spec (basic, Scalar UI), open source publish | done |
| 9 | Visual flow builder (v2) | future |

## Pre-publish Checklist

`vault/brands/_shared/prompts/checklists/opensource-publish.md`
Pay special attention to: section 7a (Meta/OAuth/Webhooks), section 9 (AGPL).

## Brand

Part of the **TechSkills Academy** ecosystem (`techskills.academy`) — listed under `/narzedzia`, footer links back to the hub. Source-available product, but not brand-orphaned: it lives under the TSA umbrella. (Flowgrammer is a TSA sub-brand, not a separate/peer brand.)
