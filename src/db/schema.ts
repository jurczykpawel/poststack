import { pgTable, timestamp, text, integer, bigint, uniqueIndex, index, foreignKey, uuid, boolean, jsonb, primaryKey, pgEnum, check, date, numeric } from "drizzle-orm/pg-core"
import { sql, type SQLWrapper } from "drizzle-orm"

export const autoStoryMode = pgEnum("auto_story_mode", ["card", "media"])
export type AutoStoryMode = (typeof autoStoryMode.enumValues)[number]

export const approvalStatus = pgEnum("approval_status", ['pending', 'approved', 'rejected'])
// Discriminates how a pending approval was created: `rule` = a keyword/auto-reply rule proposed it
// (the legacy path, rule_id set); `ai_auto` = an AI draft generated automatically by the inbound
// pipeline; `ai_manual` = an AI draft requested on demand for an agent. AI sources carry no rule_id.
export const approvalSource = pgEnum("approval_source", ['rule', 'ai_auto', 'ai_manual'])
// ADLOG1: which caller made a `chatComplete` call — the AI-drafted-reply generator or the rule
// rephrase step. Lets the log panel and any future per-feature stats filter by origin.
export const aiProviderKind = pgEnum("ai_provider_kind", ['openai', 'anthropic', 'openrouter', 'groq', 'custom'])
export const aiProviderStatus = pgEnum("ai_provider_status", ['untested', 'ok', 'invalid_key', 'model_not_found', 'rate_limited', 'no_credits', 'timeout', 'unreachable', 'blocked_target', 'bad_response', 'invalid_request'])
export const aiGenerationKind = pgEnum("ai_generation_kind", ['draft', 'rephrase'])
// `system` is reserved/forward-looking: actorFromAuth only ever emits user/api_key, and no
// cron/worker/maintenance path audits yet, so it's currently unreachable. Kept for when system
// actions (token-refresh / maintenance) start writing audit rows.
export const auditActorType = pgEnum("audit_actor_type", ['user', 'api_key', 'system'])
export const broadcastRecipientStatus = pgEnum("broadcast_recipient_status", ['pending', 'sent', 'delivered', 'failed'])
export const broadcastStatus = pgEnum("broadcast_status", ['draft', 'scheduled', 'sending', 'completed', 'cancelled'])
export const channelConnectionMode = pgEnum("channel_connection_mode", ['oauth', 'manual_token', 'derived'])
export const captureField = pgEnum("capture_field", ['email', 'phone'])
export const accountSourceStatus = pgEnum("account_source_status", ['active', 'needs_reauth', 'disabled'])
// How a conversation thread is grouped. `dm` = one ongoing thread per contact (thread_ref ''); `comment`
// = one thread per post the contact commented on (thread_ref = post id). Extensible (email, …) without
// touching the inbox: a new channel plugs in as dm-style (ref '') or topic-style (ref = some id).
export const conversationThreadType = pgEnum("conversation_thread_type", ['dm', 'comment', 'email'])
export type ConversationThreadType = (typeof conversationThreadType.enumValues)[number]
export const videoCarouselState = pgEnum("video_carousel_state", ["unknown", "unavailable", "available"])
export const channelStatus = pgEnum("channel_status", ['active', 'needs_reauth', 'paused', 'disabled'])
export const conversationStatus = pgEnum("conversation_status", ['open', 'closed', 'snoozed'])
export const flowSessionStatus = pgEnum("flow_session_status", ['active', 'completed', 'expired', 'cancelled'])
export const flowStatus = pgEnum("flow_status", ['draft', 'published', 'archived'])
export const messageDirection = pgEnum("message_direction", ['inbound', 'outbound'])
// `pending` is a reply that is queued or being sent. `delivered` is reserved: receipts stamp `delivered_at`
// instead, so nothing writes it today (only referenced defensively, e.g. in retention prunableMessage).
export const messageStatus = pgEnum("message_status", ['pending', 'sent', 'delivered', 'failed', 'held', 'expired'])
export const outboundDeliveryStatus = pgEnum("outbound_delivery_status", ['pending', 'sending', 'sent', 'failed', 'held', 'expired', 'unknown'])
// Publishing goes through src/lib/providers, inbox messaging through src/lib/platforms; a platform may support only one.
export const platform = pgEnum("platform", ['facebook', 'instagram', 'telegram', 'tiktok', 'twitter', 'gmail', 'discord', 'youtube', 'linkedin', 'threads'])
export type Platform = (typeof platform.enumValues)[number]
// AIDISC1 (EU AI Act Art. 50): how much AI is in a post, in the ONE vocabulary that maps deterministically
// onto every platform's native disclosure flag. Three levels, not a boolean, because the platforms do not
// mean the same thing: YouTube's `containsSyntheticMedia` is specifically about REALISTIC altered/synthetic
// depiction (YouTube states production assistance needs no disclosure), while Instagram's `is_ai_generated`
// is a broad "self-disclosure of AI usage". Mapping lives in `lib/ai-disclosure/mapping.ts` (single source).
//   none         — no AI-generated or AI-altered content
//   ai_assisted  — AI used in production, but nothing that realistically depicts a real person/event/place
//   ai_generated — realistic AI-generated or AI-altered depiction (the Art. 50(4) "deep fake" category)
export const aiDisclosureLevel = pgEnum("ai_disclosure_level", ['none', 'ai_assisted', 'ai_generated'])
export type AiDisclosureLevel = (typeof aiDisclosureLevel.enumValues)[number]
export const tiktokPublishMode = pgEnum("tiktok_publish_mode", ['inbox', 'direct'])
export const tiktokPrivacyLevel = pgEnum("tiktok_privacy_level", ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY'])
export const instagramTrialReel = pgEnum("instagram_trial_reel", ['manual', 'performance'])
// YTOPTS1: YouTube visibility. NULL on a post = the provider's safe default (`private`), i.e. exactly the
// behaviour that existed before this column, so no historical post silently changes visibility.
export const youtubePrivacy = pgEnum("youtube_privacy", ['private', 'unlisted', 'public'])
export const youtubeLicense = pgEnum("youtube_license", ['youtube', 'creativeCommon'])
export const response_type = pgEnum("response_type", ['text', 'random_text', 'sequence', 'none', 'ai_rephrase', 'follow_gate'])
// `paused` is reserved/forward-looking: pausing happens at the channel/conversation level
// (`is_automation_paused`, `channel.status='paused'`) and the worker DEFERS a step via a delayed job
// rather than flipping the enrollment to `paused`, so nothing writes it. Kept for a future
// per-enrollment pause (confirms the hint).
export const sequenceEnrollmentStatus = pgEnum("sequence_enrollment_status", ['active', 'paused', 'completed', 'cancelled'])
export const sequenceStatus = pgEnum("sequence_status", ['draft', 'active', 'archived'])
export const trigger_type = pgEnum("trigger_type", ['keyword', 'comment_keyword', 'postback', 'welcome', 'default', 'story_reply', 'story_mention', 'reaction'])
// Lifecycle of a logged inbound webhook event. `received` is the non-terminal landing state (a
// handler job was enqueued); the rest are terminal. `unhandled` = no handler for this event type
// (logged for inspection, no job); `ignored` = recognized but intentionally not acted on (self-loop
// guard, echo with no matching delivery, non-private TG chat); `fired`/`no_match`/`paused` mirror the
// rule outcomes; `error` = the handler threw after exhausting retries.
// OBS1: the `handshake_*` + `rejected_*` values record webhook-endpoint hits that never reach event
// classification — the GET subscription handshake (ok/fail) and POST requests refused BEFORE a row was
// ever written (bad HMAC signature, unparseable JSON, unknown object type, body over the size cap).
// They carry no PII (only a sanitized reason + body length), so every hit on the endpoint is observable.
export const webhookEventHandlingStatus = pgEnum("webhook_event_handling_status", ['received', 'fired', 'no_match', 'paused', 'ignored', 'unhandled', 'error', 'recorded', 'handshake_ok', 'handshake_fail', 'rejected_signature', 'rejected_parse', 'rejected_object', 'rejected_too_large'])
// Lifecycle of one outbound webhook delivery (a single event fanned out to a single endpoint).
// `pending` = enqueued, not yet attempted; `delivering` = in flight / retrying after a transient
// failure; `delivered` = the endpoint returned 2xx; `failed` = retries exhausted (dead-letter).
export const webhookDeliveryStatus = pgEnum("webhook_delivery_status", ['pending', 'delivering', 'delivered', 'failed'])
export type WebhookDeliveryStatus = (typeof webhookDeliveryStatus.enumValues)[number]
// Only `owner` for now: role-based authorization isn't enforced yet, and `admin`/`agent`
// would be misleading dead values. Re-add richer roles together with member invitations +
// `requireRole()` enforcement.
export const workspaceMemberRole = pgEnum("workspace_member_role", ['owner'])


export const insightCollectionMode = pgEnum("insight_collection_mode", ["off", "on"])
export const insightAccessState = pgEnum("insight_access_state", ["unknown", "ready", "missing_permission", "needs_reauth", "unsupported"])
export const insightReason = pgEnum("insight_reason", ["none", "first_sync", "provider_unavailable", "rate_limited", "token_required", "permission_required", "channel_paused", "collection_off", "worker_delayed"])
export const insightLevel = pgEnum("insight_level", ["account", "post", "audience"])
export const insightGrain = pgEnum("insight_grain", ["day", "range", "snapshot", "audience_window"])
export const insightPeriod = pgEnum("insight_period", ["day", "lifetime"])
export const insightMetricType = pgEnum("insight_metric_type", ["time_series", "total_value", "profile_field", "media_lifetime"])
export const insightResponseState = pgEnum("insight_response_state", ["available", "not_available", "insufficient_audience", "unsupported"])
export const insightPostKind = pgEnum("insight_post_kind", ["image", "video", "reel", "carousel", "short", "unknown"])

export type InsightGrantEvidence = { version: 1; names: string[]; checkedAt: string | null; revision: string | null }
export type InsightCheckpoint = { version: 1; from?: string; to?: string; cursor?: string }
export type InsightUsageBudget = { version: 1; requestTimes: string[]; nextSafeAt: string | null; usagePercent?: number | null }

function insightGrantsValid(value: SQLWrapper) {
	return sql`CASE WHEN jsonb_typeof(${value}) = 'object' AND jsonb_typeof(${value}->'names') = 'array' THEN
		${value} @> '{"version":1}'::jsonb AND ${value} ?& ARRAY['names','checkedAt','revision']
		AND ${value} - ARRAY['version','names','checkedAt','revision'] = '{}'::jsonb
		AND octet_length(${value}::text) <= 16384 AND jsonb_array_length(${value}->'names') <= 64
		AND NOT jsonb_path_exists(${value}, '$.names[*] ? (@.type() != "string" || !(@ like_regex "^[A-Za-z0-9_:.-]{1,128}$"))')
		AND jsonb_typeof(${value}->'checkedAt') IN ('null','string') AND jsonb_typeof(${value}->'revision') IN ('null','string')
		AND length(coalesce(${value}->>'checkedAt','')) <= 128 AND length(coalesce(${value}->>'revision','')) <= 128
		ELSE false END`
}

function insightStringMapValid(value: SQLWrapper) {
	return sql`CASE WHEN jsonb_typeof(${value}) = 'object' THEN octet_length(${value}::text) <= 8192
		AND jsonb_array_length(jsonb_path_query_array(${value}, '$.keyvalue()')) <= 32
		AND NOT jsonb_path_exists(${value}, '$.keyvalue() ? (!(@.key like_regex "^.{1,128}$" flag "s") || @.value.type() != "string" || !(@.value like_regex "^.{0,128}$" flag "s"))')
		ELSE false END`
}


export const conversations = pgTable("conversations", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	contact_id: uuid("contact_id").notNull(),
	platform: platform().notNull(),
	platform_conversation_id: text("platform_conversation_id"),
	status: conversationStatus().default('open').notNull(),
	assigned_to: uuid("assigned_to"),
	last_message_at: timestamp("last_message_at", { precision: 3, mode: 'date' }),
	last_message_preview: text("last_message_preview"),
	unread_count: integer("unread_count").default(0).notNull(),
	is_automation_paused: boolean("is_automation_paused").default(false).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
	needs_manual_reply: boolean("needs_manual_reply").default(false).notNull(),
	last_inbound_at: timestamp("last_inbound_at", { precision: 3, mode: 'date' }),
	// Universal threading: dm = per-contact thread (ref ''); comment = per-post thread (ref = post id).
	thread_type: conversationThreadType("thread_type").default('dm').notNull(),
	thread_ref: text("thread_ref").default('').notNull(),
	subject: text("subject"),
	// Armed by a sent user_email/user_phone_number quick reply; the next inbound message in this
	// conversation is parsed into the contact's matching field, then this clears. Null = not armed.
	awaiting_capture: captureField("awaiting_capture"),
}, (table) => [
	index("conversations_contact_id_idx").on(table.contact_id),
	// One thread per (channel, contact, type, ref). thread_ref is NOT NULL (default '') so DM threads
	// dedup correctly — a NULL-bearing unique index would treat every DM row as distinct.
	uniqueIndex("conversations_channel_id_contact_id_thread_key").using("btree", table.channel_id.asc().nullsLast(), table.contact_id.asc().nullsLast(), table.thread_type.asc().nullsLast(), table.thread_ref.asc().nullsLast()),
	index("conversations_workspace_id_last_message_at_idx").using("btree", table.workspace_id.asc().nullsLast(), table.last_message_at.desc().nullsFirst()),
	index("conversations_workspace_id_status_idx").using("btree", table.workspace_id.asc().nullsLast(), table.status.asc().nullsLast()),
	// Channel-filtered inbox list ordered by recency (GET /conversations?channel_id=…).
	index("conversations_ws_channel_last_message_at_idx").using("btree", table.workspace_id.asc().nullsLast(), table.channel_id.asc().nullsLast(), table.last_message_at.desc().nullsFirst()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "conversations_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "conversations_channel_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "conversations_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.assigned_to],
			foreignColumns: [users.id],
			name: "conversations_assigned_to_fkey"
		}).onUpdate("cascade").onDelete("set null"),
]);

// A "master" Meta connection (PRO managed_connection): one user / system-user token that
// enumerates the account's Pages + linked Instagram and mints a derived channel per account.
// The token is kept (encrypted) so we can re-enumerate (auto-sync), monitor its data-access wall,
// and cascade health to the derived channels. NOT used by the free single-channel connect.
export const accountSources = pgTable("account_sources", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	provider: text().notNull(), // "meta"
	provider_account_id: text("provider_account_id").notNull(), // FB user / system-user id
	display_name: text("display_name"),
	kind: text().notNull(), // "user" | "system_user" — drives expiry monitoring (user has a 90d wall)
	token_encrypted: text("token_encrypted").notNull(),
	status: accountSourceStatus().default('active').notNull(),
	needs_reauth_reason: text("needs_reauth_reason"),
	// The ~90-day data-access wall (user tokens). NULL for system-user "Never" tokens = no wall.
	data_access_expires_at: timestamp("data_access_expires_at", { precision: 3, mode: 'date' }),
	last_synced_at: timestamp("last_synced_at", { precision: 3, mode: 'date' }),
	last_error: text("last_error"),
	metadata: jsonb().default({}).notNull(), // { scopes: [...] }
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("account_sources_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	uniqueIndex("account_sources_workspace_provider_account_key").using("btree", table.workspace_id.asc().nullsLast(), table.provider.asc().nullsLast(), table.provider_account_id.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "account_sources_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

// Per-workspace outbound alert webhook (PRO). Mirrors Sellf's webhook_endpoints customization: an
// optional encrypted custom-header map, extra top-level payload fields with {{placeholder}}
// templating, and a field-selection over the standard alert body — so the same hook can target
// an email service, Slack, or n8n. The global env CHANNEL_ALERT_WEBHOOK_URL stays as the
// ungated self-host fallback; this row, when enabled, takes precedence for its workspace.
export const alertWebhooks = pgTable("alert_webhooks", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	url: text().notNull(),
	enabled: boolean().default(true).notNull(),
	// AES-256-GCM ciphertext of a JSON header map. NULL = no custom headers. Values never returned.
	custom_headers_encrypted: text("custom_headers_encrypted"),
	// Extra top-level fields merged into the body; string leaves get {{placeholder}} substitution.
	extra_payload_fields: jsonb("extra_payload_fields").default({}).notNull(),
	// Whitelist of standard body keys to keep. NULL = include them all.
	field_selection: jsonb("field_selection"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	uniqueIndex("alert_webhooks_workspace_id_key").using("btree", table.workspace_id.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "alert_webhooks_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const channels = pgTable("channels", {
	video_carousel: videoCarouselState("video_carousel").notNull().default("unknown"),
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	platform: platform().notNull(),
	platform_id: text("platform_id").notNull(),
	display_name: text("display_name"),
	username: text(),
	profile_picture: text("profile_picture"),
	token_encrypted: text("token_encrypted").notNull(),
	webhook_secret: text("webhook_secret").notNull(),
	// Reserved/forward-looking: never written or read today (the comment poller doesn't persist a
	// cursor). Kept for a future incremental comment-poll that resumes from the last seen comment
	// instead of re-scanning (parked rather than dropped to avoid a baseline-regen migration).
	last_comment_cursor: text("last_comment_cursor"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
	last_error: text("last_error"),
	last_health_at: timestamp("last_health_at", { precision: 3, mode: 'date' }),
	status: channelStatus().default('active').notNull(),
	connection_mode: channelConnectionMode("connection_mode").default('oauth').notNull(),
	// Set on `derived` channels minted from a managed connection (account_sources). NULL for
	// directly-connected channels (oauth / manual_token). onDelete=set null keeps a channel
	// (and its data) if its master source is removed.
	source_id: uuid("source_id"),
	// Surfaced from debug_token so the panel can show a badge + the proactive expiry cron can scan
	// without decrypting every token. NULL = no/unknown expiry (e.g. permanent page/system-user token).
	token_expires_at: timestamp("token_expires_at", { precision: 3, mode: 'date' }),
	data_access_expires_at: timestamp("data_access_expires_at", { precision: 3, mode: 'date' }),
	// IGML3: plaintext death-clock for the 60-day Instagram-Login messaging token (the secret stays in
	// token_encrypted as `messaging_token`). NULL = no messaging token / unknown expiry. Surfaced so the
	// refresh scan finds near-expiry channels without decrypting and the UI can show an expiry badge.
	messaging_token_expires_at: timestamp("messaging_token_expires_at", { withTimezone: true }),
	// Why a credential needs re-auth (e.g. "token_expired", "cascade:source"); surfaced in the UI.
	needs_reauth_reason: text("needs_reauth_reason"),
	// When the channel entered needs_reauth (not moved by later failures). NULL = entered before this column.
	needs_reauth_at: timestamp("needs_reauth_at", { precision: 3, mode: 'date' }),
	// Owning brand within the workspace (null = unassigned). Drives cross-platform brand grouping —
	// the SAME brand groups publish AND reply channels. FK is composite (workspace_id, brand_key) →
	// brands(workspace_id, key) so a channel can only join a brand in its OWN workspace.
	brand_key: text("brand_key"),
	// Provider-specific display extras (e.g. { subKind: 'instagram' | 'facebook' }). Capabilities are
	// computed by the provider, never stored; this is for UI/identity hints only.
	metadata: jsonb().default({}).notNull(),
	// FIRSTCOMMENT1: default "first comment" auto-posted under every post published to this channel
	// (link-in-first-comment / CTA / hashtags). NULL/empty = off. A per-post `firstComment` on the
	// PublishRequest overrides it. Only used on publishable platforms whose provider implements
	// commentOnPost (facebook / instagram / youtube / x).
	default_first_comment: text("default_first_comment"),
	default_auto_story: boolean("default_auto_story").default(false).notNull(),
	default_auto_story_mode: autoStoryMode("default_auto_story_mode").default("card").notNull(),
	// Telegram only: where posts are published (@username or chat id) — validated against getChat +
	// getChatMember when set. NULL = the bot can only serve the inbox.
	publish_target: text("publish_target"),
	// AIDISC1 — RESERVED, NOT WIRED YET (owner's call, 2026-07-31: land the columns now so enabling the
	// feature later needs no second migration). The intended semantics, mirroring the
	// default_first_comment / default_auto_story pattern above: a post whose `ai_disclosure` is NULL
	// ("nothing set") inherits the channel's default; a post that sets its own level overrides it.
	// NULL here = the channel has no default either, which resolves to no disclosure flag being sent.
	// Nothing reads these columns today — `lib/content/publish.ts` resolves `post.ai_disclosure ?? "none"`
	// directly. Wiring them up means changing that one resolution point (and its tests), not the schema.
	default_ai_disclosure: aiDisclosureLevel("default_ai_disclosure"),
	default_ai_disclosure_note: text("default_ai_disclosure_note"),
	// Soft delete: a removed channel keeps its row but is excluded from every read.
	deleted_at: timestamp("deleted_at", { precision: 3, mode: 'date' }),
	// Hidden: stays connected but filtered out of the default list (e.g. sandbox/old test accounts).
	hidden_at: timestamp("hidden_at", { precision: 3, mode: 'date' }),
	// Google account (`sub` of the ID token) behind a YouTube or Gmail channel. NULL = unknown.
	google_account_id: text("google_account_id"),
	gmail_query: text("gmail_query"),
	gmail_sync_cursor: text("gmail_sync_cursor"),
	// Gmail message ids already handled that the lookback window still lists, so a re-listed id is not
	// fetched again and a late-labelled older mail is still picked up. NULL = not initialised yet
	// (just migrated, or the ingest filter changed): the next poll marks the window as seen without
	// ingesting it, so ingestion stays forward-only.
	gmail_seen_ids: jsonb("gmail_seen_ids").$type<string[]>(),
	// ADPROMPT3: per-channel AI auto-reply drafting, gated independently per reply surface (replaces
	// the old ai_draft_enabled + ai_draft_target(dm/public/both) pair). A genuine DM only ever
	// consults the DM toggle; a comment consults both — DM-only replies privately (the "comment
	// SŁOWO, get a link on priv" pattern), public-only replies publicly, both does both.
	ai_draft_dm_enabled: boolean("ai_draft_dm_enabled").default(false).notNull(),
	ai_draft_public_enabled: boolean("ai_draft_public_enabled").default(false).notNull(),
	// ADPROMPT2: optional per-channel prompt override, split by response type (a DM and a public
	// comment reply often want a different persona/tone) — each falls back independently to the
	// matching workspace prompt when null.
	ai_draft_prompt_dm: text("ai_draft_prompt_dm"),
	ai_draft_prompt_public: text("ai_draft_prompt_public"),
	// When true, a high-confidence AI draft for that surface is sent without manual approval.
	ai_draft_autosend_dm: boolean("ai_draft_autosend_dm").default(false).notNull(),
	ai_draft_autosend_public: boolean("ai_draft_autosend_public").default(false).notNull(),
}, (table) => [
	uniqueIndex("channels_workspace_id_id_platform_key").on(table.workspace_id, table.id, table.platform),
	index("channels_status_idx").using("btree", table.status.asc().nullsLast()),
	index("channels_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	index("channels_source_id_idx").using("btree", table.source_id.asc().nullsLast()),
	index("channels_brand_idx").using("btree", table.workspace_id.asc().nullsLast(), table.brand_key.asc().nullsLast()),
	index("channels_google_account_id_idx").on(table.google_account_id).where(sql`${table.google_account_id} IS NOT NULL`),
	// Unique per (workspace, platform, platform_id) — FULL (not partial) so it can serve as the
	// upsert ON CONFLICT arbiter. Reconnecting an account that was soft-deleted in this workspace
	// hits this conflict and REVIVES the existing row (onConflictDoUpdate clears deleted_at) instead
	// of spawning a zombie — exactly the canonical-identity dedup we want.
	uniqueIndex("channels_workspace_id_platform_platform_id_key").using("btree", table.workspace_id.asc().nullsLast(), table.platform.asc().nullsLast(), table.platform_id.asc().nullsLast()),
	// At most one NON-disabled, non-deleted channel per (platform, platform_id) instance-wide.
	// Incoming webhook events carry only the account id, so routing resolves the channel by
	// (platform, platform_id) filtered to live rows — this partial index makes that unambiguous.
	uniqueIndex("channels_active_platform_platform_id_key").using("btree", table.platform.asc().nullsLast(), table.platform_id.asc().nullsLast()).where(sql`status <> 'disabled' AND deleted_at IS NULL`),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "channels_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.source_id],
			foreignColumns: [accountSources.id],
			name: "channels_source_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
	// Composite FK keeps a channel's brand inside its own workspace (tenancy invariant). NOT
	// ON DELETE SET NULL: a composite set-null would null workspace_id too (which is NOT NULL).
	// deleteBrand() unassigns the channels (brand_key → NULL) in a tx before removing the brand.
	foreignKey({
			columns: [table.workspace_id, table.brand_key],
			foreignColumns: [brands.workspace_id, brands.key],
			name: "channels_brand_fkey"
		}).onUpdate("cascade").onDelete("no action"),
]);

export const workspaces = pgTable("workspaces", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	name: text().notNull(),
	slug: text().notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
	message_retention_days: integer("message_retention_days"),
	// AIDRAFT1/ADPROMPT2: workspace-default prompts used when drafting AI replies, split by response
	// type; a per-channel ai_draft_prompt_dm/_public overrides the matching one. Null = built-in default.
	ai_draft_prompt_dm: text("ai_draft_prompt_dm"),
	ai_draft_prompt_public: text("ai_draft_prompt_public"),
	// AIPROMPT1: workspace-default rephrase prompt; a per-rule custom_prompt overrides it.
	// Null = use the built-in default rephrase prompt (DEFAULT_REPHRASE_PROMPT).
	ai_rephrase_prompt: text("ai_rephrase_prompt"),
}, (table) => [
	uniqueIndex("workspaces_slug_key").using("btree", table.slug.asc().nullsLast()),
]);

export const users = pgTable("users", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	email: text().notNull(),
	password_hash: text("password_hash"),
	name: text(),
	avatar_url: text("avatar_url"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	uniqueIndex("users_email_key").using("btree", table.email.asc().nullsLast()),
]);

export const contacts = pgTable("contacts", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	display_name: text("display_name"),
	email: text(),
	phone: text(),
	avatar_url: text("avatar_url"),
	is_subscribed: boolean("is_subscribed").default(true).notNull(),
	last_interaction_at: timestamp("last_interaction_at", { precision: 3, mode: 'date' }),
	metadata: jsonb().default({}).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("contacts_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	index("contacts_workspace_id_last_interaction_at_idx").using("btree", table.workspace_id.asc().nullsLast(), table.last_interaction_at.desc().nullsFirst()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "contacts_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const contactChannels = pgTable("contact_channels", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	contact_id: uuid("contact_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	platform_sender_id: text("platform_sender_id").notNull(),
	platform_username: text("platform_username"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	uniqueIndex("contact_channels_channel_id_platform_sender_id_key").using("btree", table.channel_id.asc().nullsLast(), table.platform_sender_id.asc().nullsLast()),
	index("contact_channels_contact_id_idx").using("btree", table.contact_id.asc().nullsLast()),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "contact_channels_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "contact_channels_channel_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const tags = pgTable("tags", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	name: text().notNull(),
	color: text().default('#6366f1').notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	uniqueIndex("tags_workspace_id_name_key").using("btree", table.workspace_id.asc().nullsLast(), table.name.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "tags_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const auditLogs = pgTable("audit_logs", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	actor_type: auditActorType("actor_type").notNull(),
	actor_id: text("actor_id"),
	action: text().notNull(),
	target_type: text("target_type"),
	target_id: text("target_id"),
	metadata: jsonb(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("audit_logs_workspace_id_created_at_idx").using("btree", table.workspace_id.asc().nullsLast(), table.created_at.desc().nullsFirst()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "audit_logs_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const flows = pgTable("flows", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	name: text().notNull(),
	description: text(),
	status: flowStatus().default('draft').notNull(),
	nodes: jsonb().default([]).notNull(),
	edges: jsonb().default([]).notNull(),
	viewport: jsonb(),
	version: integer().default(1).notNull(),
	published_at: timestamp("published_at", { precision: 3, mode: 'date' }),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("flows_workspace_id_status_idx").using("btree", table.workspace_id.asc().nullsLast(), table.status.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "flows_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const flowTriggers = pgTable("flow_triggers", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	flow_id: uuid("flow_id").notNull(),
	channel_id: uuid("channel_id"),
	type: trigger_type().notNull(),
	config: jsonb().default({}).notNull(),
	priority: integer().default(0).notNull(),
	is_active: boolean("is_active").default(true).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("flow_triggers_channel_id_type_is_active_idx").using("btree", table.channel_id.asc().nullsLast(), table.type.asc().nullsLast(), table.is_active.asc().nullsLast()),
	foreignKey({
			columns: [table.flow_id],
			foreignColumns: [flows.id],
			name: "flow_triggers_flow_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "flow_triggers_channel_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
]);

export const messages = pgTable("messages", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	conversation_id: uuid("conversation_id").notNull(),
	direction: messageDirection().notNull(),
	text: text(),
	attachments: jsonb(),
	quick_reply_payload: text("quick_reply_payload"),
	postback_payload: text("postback_payload"),
	platform_message_id: text("platform_message_id"),
	sent_by_rule_id: uuid("sent_by_rule_id"),
	// Reserved for a future flow engine — NEVER written today (workers stamp sent_by_rule_id /
	// sent_by_user_id). Kept as the FK target for when flows ship; currently always NULL.
	sent_by_flow_id: uuid("sent_by_flow_id"),
	sent_by_user_id: uuid("sent_by_user_id"),
	status: messageStatus().default('sent').notNull(),
	// THREADSYNC1: Messenger delivery/read receipts (message_deliveries / message_reads) stamp these on
	// our OUTBOUND messages so the thread can show ✓✓ Delivered / Seen. NULL = not yet acknowledged.
	delivered_at: timestamp("delivered_at", { precision: 3, mode: 'date' }),
	read_at: timestamp("read_at", { precision: 3, mode: 'date' }),
	// MSGFAIL1: why an outbound message ended `failed` (platform refusal or the last send error),
	// redacted before write. NULL for every other status and for rows failed before this column.
	failure_reason: text("failure_reason"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("messages_conversation_id_created_at_idx").using("btree", table.conversation_id.asc().nullsLast(), table.created_at.asc().nullsLast()),
	uniqueIndex("messages_conversation_id_platform_message_id_key").using("btree", table.conversation_id.asc().nullsLast(), table.platform_message_id.asc().nullsLast()),
	foreignKey({
			columns: [table.conversation_id],
			foreignColumns: [conversations.id],
			name: "messages_conversation_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.sent_by_user_id],
			foreignColumns: [users.id],
			name: "messages_sent_by_user_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
	foreignKey({
			columns: [table.sent_by_rule_id],
			foreignColumns: [autoReplyRules.id],
			name: "messages_sent_by_rule_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
	foreignKey({
			columns: [table.sent_by_flow_id],
			foreignColumns: [flows.id],
			name: "messages_sent_by_flow_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
]);

// Emoji reactions a contact leaves on our DMs. A reaction is not a message (it stores no
// message row), so it is recorded here for the conversation thread. Unique per
// (channel, contact, reacted message) so a redelivery or re-react updates in place. The
// contact FK cascade carries an erasure through, so a reaction can't outlive its contact.
export const messageReactions = pgTable("message_reactions", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	conversation_id: uuid("conversation_id").notNull(),
	contact_id: uuid("contact_id").notNull(),
	// The platform message id (mid) of OUR message that was reacted to.
	reacted_mid: text("reacted_mid").notNull(),
	reaction_type: text("reaction_type").notNull(),
	emoji: text("emoji"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("message_reactions_contact_id_idx").on(table.contact_id),
	uniqueIndex("message_reactions_channel_contact_mid_key").using("btree", table.channel_id.asc().nullsLast(), table.contact_id.asc().nullsLast(), table.reacted_mid.asc().nullsLast()),
	index("message_reactions_conversation_id_created_at_idx").using("btree", table.conversation_id.asc().nullsLast(), table.created_at.asc().nullsLast()),
	index("message_reactions_workspace_id_created_at_idx").using("btree", table.workspace_id.asc().nullsLast(), table.created_at.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "message_reactions_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "message_reactions_channel_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.conversation_id],
			foreignColumns: [conversations.id],
			name: "message_reactions_conversation_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "message_reactions_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

// Reactions/likes left on OUR posts (Facebook page feed). Unlike a comment, a post reaction
// does not create a contact (a liker isn't necessarily messaging us), so the reactor's
// platform id + name are stored inline. Unique per (channel, post, reactor); an unreact
// deletes the row. Channel-scoped cascade.
export const postReactions = pgTable("post_reactions", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	post_id: text("post_id").notNull(),
	reactor_id: text("reactor_id").notNull(),
	reactor_name: text("reactor_name"),
	// "like" for a plain like, or the reaction name (love, wow, haha, …).
	reaction_type: text("reaction_type").notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: 'date' }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	uniqueIndex("post_reactions_channel_post_reactor_key").using("btree", table.channel_id.asc().nullsLast(), table.post_id.asc().nullsLast(), table.reactor_id.asc().nullsLast()),
	index("post_reactions_workspace_id_post_id_idx").using("btree", table.workspace_id.asc().nullsLast(), table.post_id.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "post_reactions_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "post_reactions_channel_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

// POSTPREVIEW1: a post made outside PostStack, fetched once from the platform so its card does not
// call the API on every view. `failed` keeps the card text-only instead of retrying each time.
export const postPreviewStatus = pgEnum("post_preview_status", ['ready', 'failed']);

export const postPreviews = pgTable("post_previews", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	post_id: text("post_id").notNull(),
	status: postPreviewStatus().notNull(),
	text: text("text"),
	image_url: text("image_url"), // copy in our storage, never the expiring platform CDN link
	permalink: text("permalink"),
	posted_at: timestamp("posted_at", { precision: 3, mode: 'date' }),
	fetched_at: timestamp("fetched_at", { precision: 3, mode: 'date' }).defaultNow().notNull(),
}, (table) => [
	uniqueIndex("post_previews_workspace_channel_post_key").using("btree", table.workspace_id.asc().nullsLast(), table.channel_id.asc().nullsLast(), table.post_id.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "post_previews_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.channel_id], foreignColumns: [channels.id], name: "post_previews_channel_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
]);

// ── RETAIN1: compaction aggregates ────────────────────────────────────────────────────────────
// webhook_events older than the retention window are folded into per-(channel, day, type, status)
// counts here, then the raw rows are deleted. The all-time webhook stat tiles read live ∪ this.
export const webhookEventStats = pgTable("webhook_event_stats", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	channel_id: uuid("channel_id").notNull(),
	day: date("day", { mode: "string" }).notNull(),
	// Functionally dependent on channel_id (a channel never changes platform) → deliberately NOT in
	// the unique key, so it can't cause cross-platform bucket collisions. Nullable to mirror the
	// source webhook_events.platform (a .notNull() here would reject an old row whose platform was null).
	platform: platform("platform"),
	event_type: text("event_type").notNull(),
	handling_status: webhookEventHandlingStatus("handling_status").notNull(),
	count: integer("count").notNull(),
}, (table) => [
	uniqueIndex("webhook_event_stats_key").using("btree",
		table.channel_id.asc().nullsLast(), table.day.asc().nullsLast(),
		table.event_type.asc().nullsLast(), table.handling_status.asc().nullsLast()),
	foreignKey({ columns: [table.channel_id], foreignColumns: [channels.id], name: "webhook_event_stats_channel_id_fkey" })
		.onUpdate("cascade").onDelete("cascade"),
]);

// post_reactions older than the window are folded into per-(channel, post, type) totals here.
// /engagement reads live ∪ this. Reactor identity (PII) is dropped on compaction.
export const postReactionStats = pgTable("post_reaction_stats", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	post_id: text("post_id").notNull(),
	reaction_type: text("reaction_type").notNull(),
	count: integer("count").notNull(),
	last_reacted_at: timestamp("last_reacted_at", { precision: 3, mode: "date" }).notNull(),
}, (table) => [
	uniqueIndex("post_reaction_stats_key").using("btree",
		table.channel_id.asc().nullsLast(), table.post_id.asc().nullsLast(), table.reaction_type.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "post_reaction_stats_workspace_id_fkey" })
		.onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.channel_id], foreignColumns: [channels.id], name: "post_reaction_stats_channel_id_fkey" })
		.onUpdate("cascade").onDelete("cascade"),
]);

export const flowSessions = pgTable("flow_sessions", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	contact_id: uuid("contact_id").notNull(),
	flow_id: uuid("flow_id").notNull(),
	conversation_id: uuid("conversation_id").notNull(),
	status: flowSessionStatus().default('active').notNull(),
	current_node_id: text("current_node_id"),
	variables: jsonb().default({}).notNull(),
	waiting_until: timestamp("waiting_until", { precision: 3, mode: 'date' }),
	waiting_for_input: boolean("waiting_for_input").default(false).notNull(),
	human_takeover_at: timestamp("human_takeover_at", { precision: 3, mode: 'date' }),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("flow_sessions_contact_id_status_idx").using("btree", table.contact_id.asc().nullsLast(), table.status.asc().nullsLast()),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "flow_sessions_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.flow_id],
			foreignColumns: [flows.id],
			name: "flow_sessions_flow_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.conversation_id],
			foreignColumns: [conversations.id],
			name: "flow_sessions_conversation_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const sequences = pgTable("sequences", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	name: text().notNull(),
	description: text(),
	status: sequenceStatus().default('draft').notNull(),
	steps: jsonb().default([]).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("sequences_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "sequences_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const sequenceEnrollments = pgTable("sequence_enrollments", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	sequence_id: uuid("sequence_id").notNull(),
	contact_id: uuid("contact_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	current_step_index: integer("current_step_index").default(0).notNull(),
	// Immutable snapshot of the sequence's steps taken at enrollment time. The worker drives
	// the enrollment from THIS, so editing/reordering the live sequence definition never makes
	// an in-flight enrollment skip a step or get a different message.
	steps_snapshot: jsonb("steps_snapshot").default([]).notNull(),
	status: sequenceEnrollmentStatus().default('active').notNull(),
	enrolled_at: timestamp("enrolled_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	next_step_at: timestamp("next_step_at", { precision: 3, mode: 'date' }),
	completed_at: timestamp("completed_at", { precision: 3, mode: 'date' }),
	// Why the most recent step was skipped instead of sent (e.g. outside Meta's 24 h window); null when none was.
	last_skip_reason: text("last_skip_reason"),
}, (table) => [
	index("sequence_enrollments_contact_id_idx").on(table.contact_id),
	uniqueIndex("sequence_enrollments_sequence_id_contact_id_key").using("btree", table.sequence_id.asc().nullsLast(), table.contact_id.asc().nullsLast()),
	// Supports the retention husk-prune NOT EXISTS guard, which looks up an active
	// enrollment by (contact_id, channel_id). Partial on active rows — the only ones the guard
	// (and the worker) care about — so it stays tiny.
	index("sequence_enrollments_active_contact_channel_idx").using("btree", table.contact_id.asc().nullsLast(), table.channel_id.asc().nullsLast()).where(sql`status = 'active'`),
	foreignKey({
			columns: [table.sequence_id],
			foreignColumns: [sequences.id],
			name: "sequence_enrollments_sequence_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "sequence_enrollments_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "sequence_enrollments_channel_id_fkey"
			// Deliberately RESTRICT (reviewed, NOT changed to cascade): this is what makes the
			// channel-disconnect handler return a clean 409 instead of silently cascade-deleting an
			// in-flight enrollment — there is no separate app-level guard, the FK IS the guard. A future
			// workspace-delete / GDPR-erasure handler must therefore delete sequences/enrollments BEFORE
			// channels (or add its own app-level guard) rather than relying on a single cascade statement.
		}).onUpdate("cascade").onDelete("restrict"),
]);

export const broadcasts = pgTable("broadcasts", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	name: text().notNull(),
	status: broadcastStatus().default('draft').notNull(),
	message_content: jsonb("message_content").default({}).notNull(),
	segment_filter: jsonb("segment_filter"),
	scheduled_for: timestamp("scheduled_for", { precision: 3, mode: 'date' }),
	total_recipients: integer("total_recipients").default(0).notNull(),
	sent: integer().default(0).notNull(),
	delivered: integer().default(0).notNull(),
	failed: integer().default(0).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "broadcasts_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const broadcastRecipients = pgTable("broadcast_recipients", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	broadcast_id: uuid("broadcast_id").notNull(),
	contact_id: uuid("contact_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	status: broadcastRecipientStatus().default('pending').notNull(),
	sent_at: timestamp("sent_at", { precision: 3, mode: 'date' }),
	error_message: text("error_message"),
}, (table) => [
	index("broadcast_recipients_broadcast_id_status_idx").using("btree", table.broadcast_id.asc().nullsLast(), table.status.asc().nullsLast()),
	foreignKey({
			columns: [table.broadcast_id],
			foreignColumns: [broadcasts.id],
			name: "broadcast_recipients_broadcast_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "broadcast_recipients_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "broadcast_recipients_channel_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const commentLogs = pgTable("comment_logs", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	channel_id: uuid("channel_id").notNull(),
	workspace_id: uuid("workspace_id").notNull(),
	post_id: text("post_id"),
	// Public permalink of the post the comment is on, when the platform doesn't let us build one
	// from post_id alone (Instagram media ids have no shortcode). Best-effort, resolved at log time.
	post_url: text("post_url"),
	// Title of the video the comment is on (YouTube only).
	post_title: text("post_title"),
	platform_comment_id: text("platform_comment_id").notNull(),
	author_id: text("author_id"),
	author_name: text("author_name"),
	comment_text: text("comment_text").notNull(),
	matched_rule_id: uuid("matched_rule_id"),
	dm_sent: boolean("dm_sent").default(false).notNull(),
	reply_sent: boolean("reply_sent").default(false).notNull(),
	// The public reply text we posted (when reply_sent) — so the comment thread shows what went out,
	// not just that something did.
	reply_text: text("reply_text"),
	error: text(),
	// The comment's thread (a per-post comment conversation). Lets the inbox render the comment as a
	// thread item. onDelete set null keeps the audit log row if the conversation is purged.
	conversation_id: uuid("conversation_id"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("comment_logs_channel_id_idx").using("btree", table.channel_id.asc().nullsLast()),
	uniqueIndex("comment_logs_channel_id_platform_comment_id_key").using("btree", table.channel_id.asc().nullsLast(), table.platform_comment_id.asc().nullsLast()),
	index("comment_logs_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	index("comment_logs_conversation_id_idx").using("btree", table.conversation_id.asc().nullsLast()),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "comment_logs_channel_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.conversation_id],
			foreignColumns: [conversations.id],
			name: "comment_logs_conversation_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
]);

export const flowVersions = pgTable("flow_versions", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	flow_id: uuid("flow_id").notNull(),
	version: integer().notNull(),
	nodes: jsonb().notNull(),
	edges: jsonb().notNull(),
	viewport: jsonb(),
	name: text().notNull(),
	published_by: uuid("published_by"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("flow_versions_flow_id_version_idx").using("btree", table.flow_id.asc().nullsLast(), table.version.desc().nullsFirst()),
	uniqueIndex("flow_versions_flow_id_version_key").using("btree", table.flow_id.asc().nullsLast(), table.version.asc().nullsLast()),
	foreignKey({
			columns: [table.flow_id],
			foreignColumns: [flows.id],
			name: "flow_versions_flow_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const apiKeys = pgTable("api_keys", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	name: text().notNull(),
	key_hash: text("key_hash").notNull(),
	key_prefix: text("key_prefix").notNull(),
	last_used_at: timestamp("last_used_at", { precision: 3, mode: 'date' }),
	expires_at: timestamp("expires_at", { precision: 3, mode: 'date' }),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	scopes: text().array().default([]),
	created_by_user_id: uuid("created_by_user_id"),
	/** Set when the key is an OAuth access token; disconnecting the app deletes it with the grant. */
	oauth_grant_id: uuid("oauth_grant_id"),
}, (table) => [
	uniqueIndex("api_keys_key_hash_key").using("btree", table.key_hash.asc().nullsLast()),
	index("api_keys_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "api_keys_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.created_by_user_id],
			foreignColumns: [users.id],
			name: "api_keys_created_by_user_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
	index("api_keys_oauth_grant_id_idx").using("btree", table.oauth_grant_id.asc().nullsLast()),
	foreignKey({
			columns: [table.oauth_grant_id],
			foreignColumns: [oauthGrants.id],
			name: "api_keys_oauth_grant_id_fkey"
		}).onDelete("cascade"),
]);

/** OAuth clients of the built-in authorization server: dynamically registered (random id) or a
 *  Client ID Metadata Document (id = its https URL, stored when a user approves it). */
export const oauthClients = pgTable("oauth_clients", {
	id: text().primaryKey().notNull(),
	name: text().notNull(),
	redirect_uris: text("redirect_uris").array().notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).defaultNow().notNull(),
});

export const oauthGrantStatus = pgEnum("oauth_grant_status", ['pending', 'active'])

/** One approved connection (client × user × workspace). `pending` until its code is exchanged; the
 *  access tokens are api_keys rows pointing here. Codes and refresh tokens are stored as hashes. */
export const oauthGrants = pgTable("oauth_grants", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	client_id: text("client_id").notNull(),
	workspace_id: uuid("workspace_id").notNull(),
	user_id: uuid("user_id").notNull(),
	scopes: text().array().notNull(),
	status: oauthGrantStatus().default('pending').notNull(),
	code_hash: text("code_hash").notNull(),
	code_challenge: text("code_challenge").notNull(),
	redirect_uri: text("redirect_uri").notNull(),
	code_expires_at: timestamp("code_expires_at", { precision: 3, mode: 'date' }).notNull(),
	refresh_token_hash: text("refresh_token_hash"),
	refresh_expires_at: timestamp("refresh_expires_at", { precision: 3, mode: 'date' }),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).defaultNow().notNull(),
}, (table) => [
	uniqueIndex("oauth_grants_code_hash_key").using("btree", table.code_hash.asc().nullsLast()),
	uniqueIndex("oauth_grants_refresh_token_hash_key").using("btree", table.refresh_token_hash.asc().nullsLast()),
	index("oauth_grants_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	foreignKey({ columns: [table.client_id], foreignColumns: [oauthClients.id], name: "oauth_grants_client_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "oauth_grants_workspace_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.user_id], foreignColumns: [users.id], name: "oauth_grants_user_id_fkey" }).onDelete("cascade"),
]);

export const oauthRefreshTokens = pgTable("oauth_refresh_tokens", {
	hash: text().primaryKey().notNull(),
	grant_id: uuid("grant_id").notNull(),
}, (table) => [
	index("oauth_refresh_tokens_grant_id_idx").on(table.grant_id),
	foreignKey({ columns: [table.grant_id], foreignColumns: [oauthGrants.id], name: "oauth_refresh_tokens_grant_id_fkey" }).onDelete("cascade"),
]);

export const autoReplyRules = pgTable("auto_reply_rules", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id"),
	name: text().notNull(),
	is_active: boolean("is_active").default(true).notNull(),
	priority: integer().default(0).notNull(),
	trigger_type: trigger_type("trigger_type").notNull(),
	trigger_config: jsonb("trigger_config").default({}).notNull(),
	response_type: response_type("response_type").default('text').notNull(),
	response_config: jsonb("response_config").default({}).notNull(),
	// Reserved scaffold for a future side-effect/action engine. The executor fetches it into
	// RuleCandidate.actions but NOTHING reads it, and PATCH/POST don't accept it — so it's always
	// the default []. Kept as a placeholder until an action engine exists.
	actions: jsonb().default([]).notNull(),
	cooldown_seconds: integer("cooldown_seconds").default(0).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
	max_sends_per_contact: integer("max_sends_per_contact"),
	requires_approval: boolean("requires_approval").default(false).notNull(),
	idempotency_key: text("idempotency_key"),
	idempotency_hash: text("idempotency_hash"),
}, (table) => [
	uniqueIndex("auto_reply_rules_workspace_idempotency_key").using("btree", table.workspace_id.asc().nullsLast(), table.idempotency_key.asc().nullsLast()),
	index("auto_reply_rules_channel_id_trigger_type_is_active_idx").using("btree", table.channel_id.asc().nullsLast(), table.trigger_type.asc().nullsLast(), table.is_active.asc().nullsLast()),
	index("auto_reply_rules_workspace_id_is_active_idx").using("btree", table.workspace_id.asc().nullsLast(), table.is_active.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "auto_reply_rules_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "auto_reply_rules_channel_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

// Durable ledger for every outbound send. One row per logical send, keyed by a
// deterministic `delivery_key`, with an explicit state machine
// (pending→sending→sent / failed / held / expired / unknown). The provider call is
// sandwiched between a committed `sending` claim and an atomic `sent`+local-persist,
// so a crash mid-send leaves a recoverable `sending`→`unknown` record rather than a
// silent duplicate or lost local state. The full typed `payload` + `task_name`
// let a drain re-dispatch the exact original operation when a parked channel recovers.
export const outboundDeliveries = pgTable("outbound_deliveries", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	delivery_key: text("delivery_key").notNull(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	// The contact this delivery addresses, when known (DM / follow-gate). Public comment
	// replies have none. Carries the FK that makes a contact erasure cascade here, so the
	// payload's PSID + message text can't survive the contact.
	contact_id: uuid("contact_id"),
	task_name: text("task_name").notNull(),
	status: outboundDeliveryStatus().default('pending').notNull(),
	payload: jsonb().notNull(),
	platform_message_id: text("platform_message_id"),
	// Set when Meta echoes our own sent message back (message.is_echo) and the echoed mid matches
	// this row's platform_message_id — a second, platform-confirmed signal that the reply actually
	// left Meta, beyond our own status=sent.
	confirmed_by_echo_at: timestamp("confirmed_by_echo_at", { precision: 3, mode: 'date' }),
	last_error: text("last_error"),
	attempts: integer().default(0).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).defaultNow().notNull(),
	// $onUpdate keeps this fresh on every update without each call site having to pass it — the
	// only updated_at column that lacked it, so a future update path can't silently stale it.
	updated_at: timestamp("updated_at", { precision: 3, mode: 'date' }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("outbound_deliveries_contact_id_idx").on(table.contact_id),
	uniqueIndex("outbound_deliveries_delivery_key_key").using("btree", table.delivery_key.asc().nullsLast()),
	index("outbound_deliveries_channel_id_status_idx").using("btree", table.channel_id.asc().nullsLast(), table.status.asc().nullsLast()),
	// Maintenance prunes scan by (status, updated_at) on the busiest table.
	index("outbound_deliveries_status_updated_at_idx").using("btree", table.status.asc().nullsLast(), table.updated_at.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "outbound_deliveries_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "outbound_deliveries_channel_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "outbound_deliveries_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

// Durable log of EVERY distinct inbound platform event + its handling outcome. One row per
// distinct event, written at receipt regardless of whether we can handle it, so nothing is ever
// silently dropped. Also folds in the old per-event dedup: `event_key` is unique, the edge logs
// with onConflictDoNothing (a redelivery is a no-op), and the worker does a CAS
// received→terminal inside its fire transaction — preserving at-least-once / at-most-once-fire.
export const webhookEvents = pgTable("webhook_events", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	// Discriminates a distinct action (e.g. `msg-<mid>`, `cmt-<commentId>-<verb>`,
	// `postback-<sender>-<ts>-<hash>`, `reaction-<sender>-<mid>-<ts>`, `echo-<mid>`, `tg-<identity>`).
	// The verb/action is part of the key so add/edit/delete of the same object are separate rows.
	event_key: text("event_key").notNull(),
	// Resolved page→channel (null when the page is unknown to us). SET NULL so erasing/deleting a
	// channel keeps the historical log row.
	channel_id: uuid("channel_id"),
	platform: platform(),
	object: text(),
	event_type: text("event_type").notNull(),
	field: text(),
	sender_id: text("sender_id"),
	recipient_id: text("recipient_id"),
	platform_message_id: text("platform_message_id"),
	is_echo: boolean("is_echo").default(false).notNull(),
	raw: jsonb().notNull(),
	handling_status: webhookEventHandlingStatus("handling_status").default('received').notNull(),
	handled_at: timestamp("handled_at", { precision: 3, mode: 'date' }),
	error_detail: text("error_detail"),
	contact_id: uuid("contact_id"),
	conversation_id: uuid("conversation_id"),
	message_id: uuid("message_id"),
	comment_log_id: uuid("comment_log_id"),
	outbound_delivery_id: uuid("outbound_delivery_id"),
	received_at: timestamp("received_at", { precision: 3, mode: 'date' }).defaultNow().notNull(),
}, (table) => [
	uniqueIndex("webhook_events_event_key_key").using("btree", table.event_key.asc().nullsLast()),
	index("webhook_events_channel_id_received_at_idx").using("btree", table.channel_id.asc().nullsLast(), table.received_at.desc().nullsFirst()),
	index("webhook_events_event_type_idx").using("btree", table.event_type.asc().nullsLast()),
	index("webhook_events_platform_message_id_idx").using("btree", table.platform_message_id.asc().nullsLast()),
	index("webhook_events_handling_status_idx").using("btree", table.handling_status.asc().nullsLast()),
	// Without these, deleting a referenced row scans the whole log for each one.
	index("webhook_events_contact_id_idx").on(table.contact_id),
	index("webhook_events_conversation_id_idx").on(table.conversation_id),
	index("webhook_events_message_id_idx").on(table.message_id),
	index("webhook_events_comment_log_id_idx").on(table.comment_log_id),
	index("webhook_events_outbound_delivery_id_idx").on(table.outbound_delivery_id),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "webhook_events_channel_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "webhook_events_contact_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
	foreignKey({
			columns: [table.conversation_id],
			foreignColumns: [conversations.id],
			name: "webhook_events_conversation_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
	foreignKey({
			columns: [table.message_id],
			foreignColumns: [messages.id],
			name: "webhook_events_message_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
	foreignKey({
			columns: [table.comment_log_id],
			foreignColumns: [commentLogs.id],
			name: "webhook_events_comment_log_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
	foreignKey({
			columns: [table.outbound_delivery_id],
			foreignColumns: [outboundDeliveries.id],
			name: "webhook_events_outbound_delivery_id_fkey"
		}).onUpdate("cascade").onDelete("set null"),
]);

export const pendingApprovals = pgTable("pending_approvals", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	// Nullable: AI-drafted approvals (source ai_auto / ai_manual) have no originating rule.
	// Rule-sourced approvals still set this (FK below stays).
	rule_id: uuid("rule_id"),
	// How this approval was created — drives UI labelling and lets the queue mix rule + AI drafts.
	source: approvalSource().default('rule').notNull(),
	conversation_id: uuid("conversation_id").notNull(),
	contact_id: uuid("contact_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	recipient_platform_id: text("recipient_platform_id").notNull(),
	inbound_message_id: uuid("inbound_message_id"),
	inbound_comment_id: uuid("inbound_comment_id"),
	proposed_content: jsonb("proposed_content").notNull(),
	status: approvalStatus().default('pending').notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	resolved_at: timestamp("resolved_at", { precision: 3, mode: 'date' }),
	resolved_by: uuid("resolved_by"),
}, (table) => [
	index("pending_approvals_conversation_id_idx").on(table.conversation_id),
	index("pending_approvals_contact_id_idx").on(table.contact_id),
    index("pending_approvals_inbound_message_id_idx").on(table.inbound_message_id),
    index("pending_approvals_inbound_comment_id_idx").on(table.inbound_comment_id),
    foreignKey({ columns: [table.inbound_message_id], foreignColumns: [messages.id], name: "pending_approvals_inbound_message_id_fkey" }).onDelete("set null"),
    foreignKey({ columns: [table.inbound_comment_id], foreignColumns: [commentLogs.id], name: "pending_approvals_inbound_comment_id_fkey" }).onDelete("set null"),
	index("pending_approvals_workspace_id_status_idx").using("btree", table.workspace_id.asc().nullsLast(), table.status.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "pending_approvals_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.rule_id],
			foreignColumns: [autoReplyRules.id],
			name: "pending_approvals_rule_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.conversation_id],
			foreignColumns: [conversations.id],
			name: "pending_approvals_conversation_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "pending_approvals_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.channel_id],
			foreignColumns: [channels.id],
			name: "pending_approvals_channel_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

// ADLOG1: one row per `chatComplete` call (AI-drafted replies + rule rephrase), written from inside
// the shared client itself — the single choke point both callers go through — so the panel shows
// EXACTLY what was sent to the LLM and exactly what came back, without needing to reproduce the bug
// by re-reading code. A non-2xx or an empty completion sets `error` and leaves `response` null.
export const aiGenerationLogs = pgTable("ai_generation_logs", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	kind: aiGenerationKind().notNull(),
	model: text().notNull(),
	system_prompt: text("system_prompt").notNull(),
	user_message: text("user_message").notNull(),
	response: text(),
	error: text(),
	duration_ms: integer("duration_ms").notNull(),
	// ADLOG2: which inbox thread this call was made for, so the log panel can link straight to it.
	// Nullable — a rephrase with no live conversation logs with no id. The log quotes the conversation,
	// so it is deleted together with it.
	conversation_id: uuid("conversation_id"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("ai_generation_logs_workspace_created_idx").using("btree", table.workspace_id.asc().nullsLast(), table.created_at.desc().nullsLast()),
	index("ai_generation_logs_conversation_id_idx").on(table.conversation_id),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "ai_generation_logs_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.conversation_id],
			foreignColumns: [conversations.id],
			name: "ai_generation_logs_conversation_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const revokedTokens = pgTable("revoked_tokens", {
	jti: text().primaryKey().notNull(),
	expires_at: timestamp("expires_at", { precision: 3, mode: 'date' }).notNull(),
}, (table) => [
	index("revoked_tokens_expires_at_idx").using("btree", table.expires_at.asc().nullsLast()),
]);

export const rateLimitCounters = pgTable("rate_limit_counters", {
	key: text().primaryKey().notNull(),
	count: integer().notNull(),
	window_start: timestamp("window_start", { precision: 3, mode: 'date' }).notNull(),
}, (table) => [
	index("rate_limit_counters_window_start_idx").using("btree", table.window_start.asc().nullsLast()),
]);

export const contactTags = pgTable("contact_tags", {
	contact_id: uuid("contact_id").notNull(),
	tag_id: uuid("tag_id").notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "contact_tags_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.tag_id],
			foreignColumns: [tags.id],
			name: "contact_tags_tag_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	primaryKey({ columns: [table.contact_id, table.tag_id], name: "contact_tags_pkey"}),
	// Reverse lookup: count/find contacts by tag (the PK is (contact_id, tag_id), useless for tag_id).
	index("contact_tags_tag_id_idx").using("btree", table.tag_id.asc().nullsLast()),
]);

export const ruleCooldowns = pgTable("rule_cooldowns", {
	rule_id: uuid("rule_id").notNull(),
	contact_id: uuid("contact_id").notNull(),
	expires_at: timestamp("expires_at", { precision: 3, mode: 'date' }).notNull(),
}, (table) => [
	index("rule_cooldowns_contact_id_idx").on(table.contact_id),
	index("rule_cooldowns_expires_at_idx").using("btree", table.expires_at.asc().nullsLast()),
	primaryKey({ columns: [table.rule_id, table.contact_id], name: "rule_cooldowns_pkey"}),
	foreignKey({
			columns: [table.rule_id],
			foreignColumns: [autoReplyRules.id],
			name: "rule_cooldowns_rule_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "rule_cooldowns_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const ruleSendCounts = pgTable("rule_send_counts", {
	rule_id: uuid("rule_id").notNull(),
	contact_id: uuid("contact_id").notNull(),
	count: integer().default(0).notNull(),
}, (table) => [
	index("rule_send_counts_contact_id_idx").on(table.contact_id),
	primaryKey({ columns: [table.rule_id, table.contact_id], name: "rule_send_counts_pkey"}),
	// Lifetime counters aren't pruned by TTL — without these FKs an erased contact's (or a
	// deleted rule's) rows would linger forever. Cascade keeps erasure complete.
	foreignKey({
			columns: [table.rule_id],
			foreignColumns: [autoReplyRules.id],
			name: "rule_send_counts_rule_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.contact_id],
			foreignColumns: [contacts.id],
			name: "rule_send_counts_contact_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
]);

export const workspaceMembers = pgTable("workspace_members", {
	workspace_id: uuid("workspace_id").notNull(),
	user_id: uuid("user_id").notNull(),
	role: workspaceMemberRole().default('owner').notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("workspace_members_user_id_idx").using("btree", table.user_id.asc().nullsLast()),
	foreignKey({
			columns: [table.workspace_id],
			foreignColumns: [workspaces.id],
			name: "workspace_members_workspace_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	foreignKey({
			columns: [table.user_id],
			foreignColumns: [users.id],
			name: "workspace_members_user_id_fkey"
		}).onUpdate("cascade").onDelete("cascade"),
	primaryKey({ columns: [table.workspace_id, table.user_id], name: "workspace_members_pkey"}),
]);

export const instanceLicenseStatus = pgEnum("instance_license_status", ['none', 'active', 'expired', 'invalid'])

// Instance-global license (NOT workspace-scoped). PostStack is sold per self-hosted
// instance; one valid Sellf license unlocks PRO features for the whole instance, so this
// is a deliberate exception to the "every table has workspace_id + FK" rule. Enforced as a
// singleton via the `id = 'singleton'` check constraint.
export const instanceLicense = pgTable("instance_license", {
	id: text("id").primaryKey().default('singleton'),
	token: text("token"), // encrypted at rest (AES-256-GCM, src/lib/crypto.ts); null = no license
	tier: text("tier"),
	status: instanceLicenseStatus().default('none').notNull(),
	expires_at: timestamp("expires_at", { precision: 3, mode: 'date' }),
	verified_at: timestamp("verified_at", { precision: 3, mode: 'date' }),
	jwks_snapshot: jsonb("jwks_snapshot"), // last-known-good keys for cold-boot during a JWKS outage
	last_error: text("last_error"),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	check("instance_license_singleton", sql`${table.id} = 'singleton'`),
]);

// ─── Publishing engine (ported from PostStack, made workspace-scoped) ──────────────────────────

export const mediaStatus = pgEnum("media_status", ['uploading', 'probing', 'ready', 'failed', 'ingesting'])
export const deliveryStatus = pgEnum("delivery_status", ['scheduled', 'sending', 'processing', 'sent', 'held', 'unknown', 'failed', 'canceled'])

// A publishing brand (e.g. techskills.academy) — the grouping unit above channels WITHIN a workspace.
// Cross-platform: a brand groups channels from different platforms (and both publish + reply roles).
// Composite PK (workspace_id, key): the key is unique per workspace, and channels.brand_key FK is
// composite so a channel can only ever join a brand in its own workspace (tenancy invariant).
export const brands = pgTable("brands", {
	workspace_id: uuid("workspace_id").notNull(),
	key: text("key").notNull(), // canonical brand key, equals content.profile
	name: text("name").notNull(),
	accent: text("accent"), // UI chip color (hex or design token)
	icon: text("icon"), // optional short mark / emoji
	// STORYCFG1: which built-in auto-Story card template this brand publishes with (null = default).
	// Free-form id (not an enum) on purpose — the template set is intentionally extensible (PRO custom
	// templates register at runtime); the API validates it against the live registry on write.
	story_template: text("story_template"),
	// AIDISC2: the brand's default AI-disclosure level + note. This is the level that matters most in
	// practice — one piece of material goes out to every channel of a brand, so the declaration belongs
	// to the brand, not to each account. Resolution is a most-specific-wins cascade
	// (post → channel → brand → nothing); see `lib/ai-disclosure/resolve.ts`, which is the only place
	// that decides it. NULL = this brand sets no default.
	default_ai_disclosure: aiDisclosureLevel("default_ai_disclosure"),
	default_ai_disclosure_note: text("default_ai_disclosure_note"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	primaryKey({ columns: [table.workspace_id, table.key], name: "brands_pkey" }),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "brands_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
]);

// Content-addressed media (dedup by sha256 checksum, PER workspace).
export const media = pgTable("media", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	checksum: text("checksum").notNull(), // sha256 hex — content address (dedup key, per workspace)
	storage_key: text("storage_key").notNull(),
	url: text("url").notNull(),
	kind: text("kind").notNull(), // 'video' | 'image' | 'document'
	file_name: text("file_name"),
	mime: text("mime"),
	size: bigint("size", { mode: "number" }),
	width: integer("width"),
	height: integer("height"),
	duration_sec: integer("duration_sec"),
	status: mediaStatus().default('ready').notNull(),
	source_url: text("source_url"),
	error: text("error"),
	canonical_id: uuid("canonical_id"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("media_workspace_status_idx").on(table.workspace_id, table.status),
	index("media_canonical_idx").on(table.canonical_id),
	foreignKey({ columns: [table.canonical_id], foreignColumns: [table.id], name: "media_canonical_id_fkey" }).onDelete("cascade"),
	uniqueIndex("media_workspace_checksum_key").using("btree", table.workspace_id.asc().nullsLast(), table.checksum.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "media_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
]);

// The publish ledger / execution job (AUD27 crash-safe state machine). Separate from the inbound
// `outbound_deliveries` (reply sends) — this is the publish side.
export const tiktokConfirmation = pgEnum("tiktok_confirmation", ['scheduled', 'immediate', 'required', 'confirmed']);

export const deliveries = pgTable("deliveries", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	format: text("format").notNull(),
	status: deliveryStatus().default('scheduled').notNull(),
	payload: jsonb("payload").notNull(), // normalized PublishRequest
	tiktok_confirmation: tiktokConfirmation().default("scheduled").notNull(),
	payload_version: integer("payload_version").default(1).notNull(),
	idempotency_key: text("idempotency_key"),
	scheduled_at: timestamp("scheduled_at", { precision: 3, mode: 'date' }).notNull(),
	run_at: timestamp("run_at", { precision: 3, mode: 'date' }),
	provider_handle: text("provider_handle"),
	attempts: integer("attempts").default(0).notNull(),
	attempt_started_at: timestamp("attempt_started_at", { precision: 3, mode: 'date' }),
	last_error: text("last_error"),
	/** When the platform confirmed the publish. updated_at keeps moving afterwards, so a card must not use it. */
	sent_at: timestamp("sent_at", { precision: 3, mode: 'date' }),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("deliveries_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	index("deliveries_channel_idx").using("btree", table.channel_id.asc().nullsLast()),
	index("deliveries_workspace_status_scheduled_idx").using("btree", table.workspace_id.asc().nullsLast(), table.status.asc().nullsLast(), table.scheduled_at.asc().nullsLast(), table.id.asc().nullsLast()),
	uniqueIndex("deliveries_workspace_idempotency_key").using("btree", table.workspace_id.asc().nullsLast(), table.idempotency_key.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "deliveries_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.channel_id], foreignColumns: [channels.id], name: "deliveries_channel_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
]);

export const collaboratorInviteStatus = pgEnum("collaborator_invite_status", ['pending', 'accepted', 'unknown']);

// One invitation a published Instagram post sent to a collaborator. `unknown` = an Instagram Login
// connection, where the invitation can only be accepted in the Instagram app.
export const postCollaborators = pgTable("post_collaborators", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	delivery_id: uuid("delivery_id").notNull(),
	login: text("login").notNull(),
	channel_id: uuid("channel_id"),
	status: collaboratorInviteStatus().default('pending').notNull(),
	last_error: text("last_error"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	uniqueIndex("post_collaborators_delivery_login_key").using("btree", table.delivery_id.asc().nullsLast(), table.login.asc().nullsLast()),
	index("post_collaborators_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	index("post_collaborators_channel_id_idx").using("btree", table.channel_id.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "post_collaborators_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.delivery_id], foreignColumns: [deliveries.id], name: "post_collaborators_delivery_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.channel_id], foreignColumns: [channels.id], name: "post_collaborators_channel_id_fkey" }).onUpdate("cascade").onDelete("set null"),
]);

// Per-channel token-bucket rate state (publish throttle). Keyed by channel (already workspace-scoped).
export const channelRateState = pgTable("channel_rate_state", {
	channel_id: uuid("channel_id").primaryKey().notNull(),
	tokens: integer("tokens").default(60).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	foreignKey({ columns: [table.channel_id], foreignColumns: [channels.id], name: "channel_rate_state_channel_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
]);

// Editorial content (← migrated from NocoDB ContentManagementHub). source_ref makes import idempotent.
export const content = pgTable("content", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	source_ref: text("source_ref"),
	idempotency_key: text("idempotency_key"),
	idempotency_hash: text("idempotency_hash"),
	title: text("title").notNull(),
	content_type: text("content_type"),
	script: text("script"),
	media_urls: jsonb("media_urls").default([]).notNull(),
	profile: text("profile"),
	status: text("status").default('draft').notNull(),
	evergreen: boolean().default(false).notNull(),
	republish_interval: text("republish_interval"),
	last_published_at: timestamp("last_published_at", { precision: 3, mode: 'date' }),
	approved_at: timestamp("approved_at", { precision: 3, mode: 'date' }),
	approved_by: text("approved_by"),
	lead_magnet: text("lead_magnet"),
	notes: text("notes"),
	base_description: text("base_description"),
	base_hashtags: text("base_hashtags"),
	idea_source: text("idea_source"),
	language: text("language"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("content_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	uniqueIndex("content_workspace_source_ref_key").using("btree", table.workspace_id.asc().nullsLast(), table.source_ref.asc().nullsLast()),
	uniqueIndex("content_workspace_idempotency_key").using("btree", table.workspace_id.asc().nullsLast(), table.idempotency_key.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "content_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
]);

// Per-platform editorial post (a row of the content's cross-platform plan). delivery_id links to the
// engine job once published.
export const posts = pgTable("posts", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	source_ref: text("source_ref"),
	idempotency_key: text("idempotency_key"),
	idempotency_hash: text("idempotency_hash"),
	content_id: uuid("content_id"),
	delivery_id: uuid("delivery_id"),
	platform: text("platform").notNull(),
	// Per-post title. Publish targets that require one (YouTube, LinkedIn articles) use it; falls back
	// to the linked content's title when null. Lets a standalone post (no content_id) set a title.
	title: text("title"),
	description: text("description"),
	hashtags: text("hashtags"),
	article_url: text("article_url"),
	cta_type: text("cta_type"),
	scheduled_date: timestamp("scheduled_date", { precision: 3, mode: 'date' }),
	status: text("status").default('planned').notNull(),
	postiz_id: text("postiz_id"),
	published_url: text("published_url"),
	published_at: timestamp("published_at", { precision: 3, mode: 'date' }),
	// The platform-assigned id of the published post (FB page-post id / IG media id / YouTube video id),
	// captured from the publish provider handle. Lets a logged comment (comment_logs.post_id) resolve
	// back to its content title in the inbox. NULL until published (and for posts published pre-ship).
	platform_post_id: text("platform_post_id"),
	notes: text("notes"),
	language: text("language"),
	media_url: text("media_url"),
	video_url: text("video_url"),
	cover_url: text("cover_url"),
	media_urls: jsonb("media_urls").default([]).notNull(),
	asset_status: text("asset_status"),
	asset_notes: text("asset_notes"),
	// COMPOSE1: per-post overrides for publish-time automations. NULL = inherit the channel default
	// (channels.default_first_comment / default_auto_story); a non-null value overrides it for THIS
	// post only (an empty first_comment string = explicitly "no first comment").
	first_comment: text("first_comment"),
	auto_story: boolean("auto_story"),
	auto_story_mode: autoStoryMode("auto_story_mode"),
	// Saved TikTok choices; NULL leaves privacy unselected and uses inbox mode.
	tiktok_publish_mode: tiktokPublishMode("tiktok_publish_mode"),
	tiktok_privacy_level: tiktokPrivacyLevel("tiktok_privacy_level"),
	tiktok_disable_comment: boolean("tiktok_disable_comment"),
	tiktok_disable_duet: boolean("tiktok_disable_duet"),
	tiktok_disable_stitch: boolean("tiktok_disable_stitch"),
	tiktok_brand_content_toggle: boolean("tiktok_brand_content_toggle"),
	tiktok_brand_organic_toggle: boolean("tiktok_brand_organic_toggle"),
	tiktok_cover_timestamp_ms: integer("tiktok_cover_timestamp_ms"),
	// Instagram-only publish options; NULL = none. Alt texts follow the order of the post's files.
	instagram_collaborators: jsonb("instagram_collaborators"),
	instagram_alt_texts: jsonb("instagram_alt_texts"),
	instagram_trial_reel: instagramTrialReel("instagram_trial_reel"),
	// YTOPTS1: YouTube-specific publish options. All NULL = pre-YTOPTS1 behaviour (private, no tags, no
	// category, madeForKids=false) — the provider keeps its own safe defaults, these only override them.
	youtube_privacy: youtubePrivacy("youtube_privacy"),
	youtube_tags: jsonb("youtube_tags"),
	youtube_category_id: text("youtube_category_id"),
	youtube_made_for_kids: boolean("youtube_made_for_kids"),
	// YTMETA1: chapters ([{start: seconds, title}], rendered into the description at publish) and the other
	// videos.insert fields. NULL = leave YouTube's own default.
	youtube_chapters: jsonb("youtube_chapters"),
	youtube_license: youtubeLicense("youtube_license"),
	youtube_embeddable: boolean("youtube_embeddable"),
	youtube_public_stats_viewable: boolean("youtube_public_stats_viewable"),
	youtube_notify_subscribers: boolean("youtube_notify_subscribers"),
	youtube_default_language: text("youtube_default_language"),
	youtube_recording_date: timestamp("youtube_recording_date", { precision: 3, mode: 'date' }),
	youtube_localizations: jsonb("youtube_localizations"),
	// AIDISC1 (EU AI Act Art. 50, applies 2026-08-02): the declared AI level for THIS post, and the
	// evidence of what that declaration turned into on the wire.
	//   ai_disclosure      — what the operator declared (see the enum comment for the levels). NULLABLE
	//     on purpose: NULL means "nothing was set on this post", which is what lets a future per-channel
	//     default (`channels.default_ai_disclosure`) apply — a NOT NULL column with a default would give
	//     every post a concrete value and no channel default could ever win. It also separates "nobody
	//     said" (NULL — every pre-feature post) from "the operator declared there is no AI" (`none`).
	//     Both resolve to sending no disclosure flag today, so the distinction costs nothing yet.
	//   ai_disclosure_note — visible in-content disclosure appended to the caption. Load-bearing: three of
	//     the six publish targets (Facebook Pages, Threads, LinkedIn) have NO API disclosure field at all,
	//     and a platform-rendered badge is a platform-controlled artefact, not a disclosure the deployer
	//     authored into the content. NULL + a non-`none` level = fall back to the built-in default line
	//     for that level (`lib/ai-disclosure/note.ts`); an empty string = explicitly no in-content note.
	//   ai_disclosure_sent — the AUDIT TRAIL, written back at publish: per platform, which native field was
	//     set to which value (or that the platform has none), plus the note that went out, plus when.
	//     Lives HERE and not on the delivery row on purpose: terminal `outbound_deliveries` rows are
	//     hard-deleted after 90 days (`lib/maintenance.ts:19,66-73`), so the delivery payload cannot serve
	//     as evidence; a `posts` row is only ever removed by an explicit user delete.
	ai_disclosure: aiDisclosureLevel("ai_disclosure"),
	ai_disclosure_note: text("ai_disclosure_note"),
	ai_disclosure_sent: jsonb("ai_disclosure_sent"),
	// UNIFY P2.2 (REPLYSTACK1 native): optional comment→DM auto-reply attached to this published post.
	// On publish, the loop-back provisions an `auto_reply_rules` row scoped to the resulting media id.
	// Shape validated by `autoReplySchema` (lib/autoreply/provision.ts); null = no auto-reply.
	auto_reply: jsonb("auto_reply"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("posts_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	index("posts_content_idx").using("btree", table.content_id.asc().nullsLast()),
	index("posts_delivery_idx").using("btree", table.delivery_id.asc().nullsLast()),
	// Resolves a comment's platform post id back to its content title (comment_logs.post_id lookup).
	index("posts_workspace_platform_post_id_idx").using("btree", table.workspace_id.asc().nullsLast(), table.platform_post_id.asc().nullsLast()),
	uniqueIndex("posts_workspace_source_ref_key").using("btree", table.workspace_id.asc().nullsLast(), table.source_ref.asc().nullsLast()),
	uniqueIndex("posts_workspace_idempotency_key").using("btree", table.workspace_id.asc().nullsLast(), table.idempotency_key.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "posts_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.content_id], foreignColumns: [content.id], name: "posts_content_id_fkey" }).onUpdate("cascade").onDelete("set null"),
	foreignKey({ columns: [table.delivery_id], foreignColumns: [deliveries.id], name: "posts_delivery_id_fkey" }).onUpdate("cascade").onDelete("set null"),
]);

// Internal event log — the workspace-scoped bus the realtime NOTIFY emit + (later) outbound webhooks
// read from. Keyset-paginated by (workspace_id, created_at, id).
export const events = pgTable("events", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	type: text("type").notNull(),
	subject_type: text("subject_type"),
	subject_id: text("subject_id"),
	payload: jsonb("payload").default({}).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("events_workspace_created_idx").using("btree", table.workspace_id.asc().nullsLast(), table.created_at.asc().nullsLast(), table.id.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "events_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
]);

// WHOUT1: outbound webhook subscriptions. A workspace registers an endpoint (URL + signing secret +
// the event types it wants); the dispatcher fans matching `events` rows out to it, HMAC-signed, with
// retry + dead-letter. The signing secret is AES-256-GCM-encrypted at rest (like OAuth tokens) — the
// service layer is the only place it's decrypted. `event_types` empty = subscribe to ALL types.
export const webhookEndpoints = pgTable("webhook_endpoints", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	url: text().notNull(),
	// AES-256-GCM ciphertext of the `whsec_…` signing secret. Never returned in plaintext from the DB.
	secret: text().notNull(),
	// Previous signing secret (ciphertext) and the deadline for using it on deliveries.
	secret_secondary: text("secret_secondary"),
	secret_secondary_expires_at: timestamp("secret_secondary_expires_at", { precision: 3, withTimezone: true }),
	event_types: text("event_types").array().notNull().default([]),
	active: boolean().default(true).notNull(),
	// AES-256-GCM ciphertext of a JSON header map (mirrors alert_webhooks). NULL = no custom headers.
	// Merged into the delivery's HTTP headers; values are never returned from the API/UI after save.
	custom_headers_encrypted: text("custom_headers_encrypted"),
	// Extra top-level fields merged into the delivered body; string leaves get {{placeholder}}
	// substitution against the event envelope (id/type/created_at/subject_id/subject_type).
	extra_payload_fields: jsonb("extra_payload_fields").default({}).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
	index("webhook_endpoints_workspace_id_idx").using("btree", table.workspace_id.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "webhook_endpoints_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
]);

// WHOUT1: one row per (event, endpoint) fan-out. The UNIQUE (event_id, endpoint_id) makes a
// re-dispatch (mid-loop throw / graphile retry) idempotent — the already-fanned-out endpoint inserts
// nothing, so the event is never POSTed twice. `attempts`/`last_error` track the delivery worker's
// retry/dead-letter state. workspace_id is denormalized for direct workspace-scoped reads/cleanup.
export const webhookDeliveries = pgTable("webhook_deliveries", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	event_id: uuid("event_id").notNull(),
	endpoint_id: uuid("endpoint_id").notNull(),
	status: webhookDeliveryStatus().default('pending').notNull(),
	attempts: integer().default(0).notNull(),
	http_status: integer("http_status"),
	last_error: text("last_error"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: "date" }).defaultNow().$onUpdate(() => new Date()).notNull(),
}, (table) => [
    index("webhook_deliveries_workspace_endpoint_created_idx").on(table.workspace_id, table.endpoint_id, table.created_at, table.id),
	uniqueIndex("webhook_deliveries_event_id_endpoint_id_key").using("btree", table.event_id.asc().nullsLast(), table.endpoint_id.asc().nullsLast()),
	index("webhook_deliveries_endpoint_id_idx").using("btree", table.endpoint_id.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "webhook_deliveries_workspace_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.event_id], foreignColumns: [events.id], name: "webhook_deliveries_event_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.endpoint_id], foreignColumns: [webhookEndpoints.id], name: "webhook_deliveries_endpoint_id_fkey" }).onUpdate("cascade").onDelete("cascade"),
]);

// Instance-level configurable credentials/integration settings (CONFIG1). Lets the operator set
// integration secrets (Meta app id/secret, etc.) from the dashboard instead of env vars. Values are
// encrypted at rest (AES-256-GCM via crypto.ts) — never stored plaintext. Singleton-style key→value
// store; resolution prefers a DB value over the matching env var (see lib/settings/config.ts).
export const instanceSettings = pgTable("instance_settings", {
	key: text("key").primaryKey().notNull(),
	value_encrypted: text("value_encrypted").notNull(),
	updated_at: timestamp("updated_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
});

// ─── TIMING1: response-time telemetry ──────────────────────────────────────────────────────────
// How a handled inbound trigger event resolved. Mirrors the rule/webhook outcomes that matter for
// response-time reporting: `answered` = a reply went out, `no_match` = no rule fired, `paused` =
// automation was paused, `ignored` = recognized but intentionally not acted on, `error` = handling
// failed after retries.
export const metricOutcome = pgEnum("metric_outcome", ['answered', 'no_match', 'paused', 'ignored', 'error'])
export type MetricOutcome = (typeof metricOutcome.enumValues)[number]

// One row per handled inbound trigger event, capturing how long it took us to handle/answer it.
// The capture path upserts per trigger_event_id (UNIQUE) so it is idempotent under redelivery. The
// trigger_event FK is SET NULL (not cascade): webhook_events get pruned by retention, but the metric
// must survive — handling_ms/first_response_ms are already materialized at capture time.
export const responseMetrics = pgTable("response_metrics", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id"),
	platform: platform().notNull(),
	thread_type: conversationThreadType("thread_type").notNull(),
	trigger_event_id: uuid("trigger_event_id"),
	received_at: timestamp("received_at", { precision: 3, mode: 'date' }).notNull(),
	handled_at: timestamp("handled_at", { precision: 3, mode: 'date' }).notNull(),
	first_sent_at: timestamp("first_sent_at", { precision: 3, mode: 'date' }),
	handling_ms: integer("handling_ms").notNull(),
	first_response_ms: integer("first_response_ms"),
	outcome: metricOutcome().notNull(),
	via_sequence: boolean("via_sequence").default(false).notNull(),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("response_metrics_workspace_id_received_at_idx").using("btree", table.workspace_id.asc().nullsLast(), table.received_at.desc().nullsFirst()),
	index("response_metrics_channel_id_received_at_idx").using("btree", table.channel_id.asc().nullsLast(), table.received_at.desc().nullsFirst()),
	uniqueIndex("response_metrics_trigger_event_id_key").using("btree", table.trigger_event_id.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "response_metrics_workspace_id_fkey" })
		.onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.channel_id], foreignColumns: [channels.id], name: "response_metrics_channel_id_fkey" })
		.onUpdate("cascade").onDelete("cascade"),
	foreignKey({ columns: [table.trigger_event_id], foreignColumns: [webhookEvents.id], name: "response_metrics_trigger_event_id_fkey" })
		.onUpdate("cascade").onDelete("set null"),
]);

// Daily rollup of response_metrics per (workspace, day, platform, thread_type). Mirrors
// webhook_event_stats: a date `day`, a single unique key, cascade FK to workspaces. sum_* are bigint
// to avoid integer overflow on busy instances; the histogram buckets count first-response latency.
export const responseMetricStats = pgTable("response_metric_stats", {
	id: uuid().primaryKey().notNull().defaultRandom(),
	workspace_id: uuid("workspace_id").notNull(),
	day: date("day", { mode: "string" }).notNull(),
	platform: platform("platform").notNull(),
	thread_type: conversationThreadType("thread_type").notNull(),
	answered_count: integer("answered_count").default(0).notNull(),
	no_match_count: integer("no_match_count").default(0).notNull(),
	paused_count: integer("paused_count").default(0).notNull(),
	ignored_count: integer("ignored_count").default(0).notNull(),
	error_count: integer("error_count").default(0).notNull(),
	total_count: integer("total_count").default(0).notNull(),
	sum_handling_ms: bigint("sum_handling_ms", { mode: "number" }).default(0).notNull(),
	count_handling: integer("count_handling").default(0).notNull(),
	sum_first_response_ms: bigint("sum_first_response_ms", { mode: "number" }).default(0).notNull(),
	count_first_response: integer("count_first_response").default(0).notNull(),
	min_first_response_ms: integer("min_first_response_ms"),
	max_first_response_ms: integer("max_first_response_ms"),
	bucket_lt_1m: integer("bucket_lt_1m").default(0).notNull(),
	bucket_lt_5m: integer("bucket_lt_5m").default(0).notNull(),
	bucket_lt_15m: integer("bucket_lt_15m").default(0).notNull(),
	bucket_lt_1h: integer("bucket_lt_1h").default(0).notNull(),
	bucket_lt_6h: integer("bucket_lt_6h").default(0).notNull(),
	bucket_lt_24h: integer("bucket_lt_24h").default(0).notNull(),
	bucket_gte_24h: integer("bucket_gte_24h").default(0).notNull(),
}, (table) => [
	uniqueIndex("response_metric_stats_key").using("btree",
		table.workspace_id.asc().nullsLast(), table.day.asc().nullsLast(),
		table.platform.asc().nullsLast(), table.thread_type.asc().nullsLast()),
	foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: "response_metric_stats_workspace_id_fkey" })
		.onUpdate("cascade").onDelete("cascade"),
]);

// ─── TELEMETRY1: anonymous usage telemetry ──────────────────────────────────────────────────────
// Instance-global telemetry identity (NOT workspace-scoped), like instance_license: one row per
// self-hosted instance. instance_id is a stable random uuid generated once and reported with each
// anonymous usage report; last_sent_at tracks the most recent successful send. Enforced as a
// singleton via the `id = 'singleton'` check constraint.
export const telemetryState = pgTable("telemetry_state", {
	id: text("id").primaryKey().default('singleton'),
	instance_id: uuid("instance_id").notNull(),
	last_sent_at: timestamp("last_sent_at", { precision: 3, mode: 'date' }),
	last_attempt_at: timestamp("last_attempt_at", { precision: 3, mode: 'date' }),
	report_id: uuid("report_id"),
	created_at: timestamp("created_at", { precision: 3, mode: 'date' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	check("telemetry_state_singleton", sql`${table.id} = 'singleton'`),
]);

export const aiProviders = pgTable("ai_providers", {
  id: uuid().primaryKey().defaultRandom().notNull(),
  workspace_id: uuid("workspace_id"),
  position: integer().notNull(),
  provider: aiProviderKind().notNull(),
  base_url: text().notNull(),
  model: text().notNull(),
  api_key_encrypted: text().notNull(),
  api_key_hint: text().notNull(),
  last_test_status: aiProviderStatus().default('untested').notNull(),
  last_test_at: timestamp({ precision: 3, mode: 'date' }),
  last_success_at: timestamp({ precision: 3, mode: 'date' }),
  created_by_user_id: uuid("created_by_user_id"),
  created_at: timestamp({ precision: 3, mode: 'date' }).defaultNow().notNull(),
  updated_at: timestamp({ precision: 3, mode: 'date' }).defaultNow().notNull(),
}, (table) => [
  foreignKey({ columns: [table.workspace_id], foreignColumns: [workspaces.id], name: 'ai_providers_workspace_fk' }).onDelete('cascade'),
  foreignKey({ columns: [table.created_by_user_id], foreignColumns: [users.id], name: 'ai_providers_creator_fk' }).onDelete('set null'),
  uniqueIndex('ai_providers_workspace_position').on(table.workspace_id, table.position).where(sql`${table.workspace_id} IS NOT NULL`),
  uniqueIndex('ai_providers_instance_position').on(table.position).where(sql`${table.workspace_id} IS NULL`),
  index('ai_providers_creator_idx').on(table.created_by_user_id),
  check('ai_providers_position_check', sql`${table.position} >= 1`),
]);


export const insightConnections = pgTable("insight_connections", {
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	platform: platform().notNull(),
	collection_mode: insightCollectionMode("collection_mode").default("off").notNull(),
	access_state: insightAccessState("access_state").default("unknown").notNull(),
	transport: text(),
	credential_revision: text("credential_revision"),
	budget_key: text("budget_key"),
	ig_grants: jsonb("ig_grants").$type<InsightGrantEvidence>().default({version: 1, names: [], checkedAt: null, revision: null}).notNull(),
	fb_grants: jsonb("fb_grants").$type<InsightGrantEvidence>().default({version: 1, names: [], checkedAt: null, revision: null}).notNull(),
	reason: insightReason().default("none").notNull(),
	access_checked_at: timestamp("access_checked_at", {withTimezone: true}),
	next_due_at: timestamp("next_due_at", {withTimezone: true}).defaultNow().notNull(),
	last_attempt_at: timestamp("last_attempt_at", {withTimezone: true}),
	last_success_at: timestamp("last_success_at", {withTimezone: true}),
	backoff_until: timestamp("backoff_until", {withTimezone: true}),
	last_refresh_at: timestamp("last_refresh_at", {withTimezone: true}),
	failure_count: integer("failure_count").default(0).notNull(),
	claim_token: uuid("claim_token"),
	claim_until: timestamp("claim_until", {withTimezone: true}),
	checkpoint: jsonb().$type<InsightCheckpoint>().default({version: 1}).notNull(),
	usage_budget: jsonb("usage_budget").$type<InsightUsageBudget>().default({version: 1, requestTimes: [], nextSafeAt: null}).notNull(),
	created_at: timestamp("created_at", {withTimezone: true}).defaultNow().notNull(),
	updated_at: timestamp("updated_at", {withTimezone: true}).defaultNow().$onUpdate(() => new Date()).notNull(),
}, table => [
	primaryKey({name: "insight_connections_pkey", columns: [table.workspace_id, table.channel_id]}),
	foreignKey({name: "insight_connections_workspace_fk", columns: [table.workspace_id], foreignColumns: [workspaces.id]}).onDelete("cascade"),
	foreignKey({name: "insight_connections_channel_fk", columns: [table.workspace_id, table.channel_id, table.platform], foreignColumns: [channels.workspace_id, channels.id, channels.platform]}).onDelete("cascade"),
	index("insight_connections_due_idx").on(table.workspace_id, table.collection_mode, table.next_due_at),
	index("insight_connections_budget_idx").on(table.workspace_id, table.budget_key),
	check("insight_connections_strings_check", sql`length(${table.transport}) BETWEEN 1 AND 128 AND length(${table.credential_revision}) BETWEEN 1 AND 128 AND length(${table.budget_key}) BETWEEN 1 AND 128`),
	check("insight_connections_failure_check", sql`${table.failure_count} >= 0`),
	check("insight_connections_claim_check", sql`(${table.claim_token} IS NULL) = (${table.claim_until} IS NULL)`),
	check("insight_connections_ig_grants_check", insightGrantsValid(table.ig_grants)),
	check("insight_connections_fb_grants_check", insightGrantsValid(table.fb_grants)),
	check("insight_connections_checkpoint_check", sql`jsonb_typeof(${table.checkpoint}) = 'object'
		AND ${table.checkpoint} @> '{"version":1}'::jsonb AND octet_length(${table.checkpoint}::text) <= 8192
		AND ${table.checkpoint} - ARRAY['version','from','to','cursor'] = '{}'::jsonb
		AND length(coalesce(${table.checkpoint}->>'cursor','')) <= 4096 AND length(coalesce(${table.checkpoint}->>'from','')) <= 128 AND length(coalesce(${table.checkpoint}->>'to','')) <= 128
		AND NOT jsonb_path_exists(${table.checkpoint}, '$.keyvalue() ? (@.key != "version" && (@.value.type() != "string" || !(@.value like_regex "^.+$" flag "s")))')`),
	check("insight_connections_usage_budget_check", sql`CASE WHEN jsonb_typeof(${table.usage_budget}) = 'object' AND jsonb_typeof(${table.usage_budget}->'requestTimes') = 'array' THEN
		${table.usage_budget} @> '{"version":1}'::jsonb AND ${table.usage_budget} ? 'nextSafeAt'
		AND ${table.usage_budget} - ARRAY['version','requestTimes','nextSafeAt','usagePercent'] = '{}'::jsonb
		AND octet_length(${table.usage_budget}::text) <= 16384 AND jsonb_array_length(${table.usage_budget}->'requestTimes') <= 120
		AND NOT jsonb_path_exists(${table.usage_budget}, '$.requestTimes[*] ? (@.type() != "string" || !(@ like_regex "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.+Z-]{5,40}$"))')
		AND ((${table.usage_budget}->'nextSafeAt') = 'null'::jsonb OR jsonb_path_exists(${table.usage_budget}, '$.nextSafeAt ? (@.type() == "string" && @ like_regex "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.+Z-]{5,40}$")'))
		AND (NOT (${table.usage_budget} ? 'usagePercent') OR ${table.usage_budget}->'usagePercent' = 'null'::jsonb OR jsonb_path_exists(${table.usage_budget}, '$.usagePercent ? (@.type() == "number" && @ >= 0 && @ <= 100)'))
		ELSE false END`),
]);

export const insightObservations = pgTable("insight_observations", {
	id: uuid().primaryKey().defaultRandom().notNull(),
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	platform: platform().notNull(),
	metric_key: text("metric_key").notNull(),
	level: insightLevel().notNull(),
	subject_key: text("subject_key").notNull(),
	grain: insightGrain().notNull(),
	period: insightPeriod().notNull(),
	metric_type: insightMetricType("metric_type").notNull(),
	window_start: timestamp("window_start", {withTimezone: true}).notNull(),
	window_end: timestamp("window_end", {withTimezone: true}).notNull(),
	provider_day: date("provider_day", {mode: "string"}),
	boundary_basis: text("boundary_basis").notNull(),
	snapshot_day: date("snapshot_day", {mode: "string"}).notNull(),
	fetched_at: timestamp("fetched_at", {withTimezone: true}).notNull(),
	scalar: numeric(),
	response_state: insightResponseState("response_state").notNull(),
	dimensions: jsonb().$type<Record<string, string>>().default({}).notNull(),
	query_params: jsonb("query_params").$type<Record<string, string>>().default({}).notNull(),
	transport: text().notNull(),
	api_version: text("api_version").notNull(),
	definition_version: text("definition_version").notNull(),
	coverage_basis: text("coverage_basis").notNull(),
	query_key: text("query_key").notNull(),
}, table => [
	foreignKey({name: "insight_observations_workspace_fk", columns: [table.workspace_id], foreignColumns: [workspaces.id]}).onDelete("cascade"),
	foreignKey({name: "insight_observations_channel_fk", columns: [table.workspace_id, table.channel_id, table.platform], foreignColumns: [channels.workspace_id, channels.id, channels.platform]}).onDelete("cascade"),
	uniqueIndex("insight_observations_identity_key").on(table.workspace_id, table.channel_id, table.platform, table.level, table.subject_key, table.metric_key, table.query_key, table.snapshot_day),
	index("insight_observations_channel_window_idx").on(table.workspace_id, table.channel_id, table.window_start, table.window_end),
	index("insight_observations_retention_idx").on(table.workspace_id, table.grain, table.snapshot_day),
	index("insight_observations_post_latest_idx").on(table.workspace_id, table.channel_id, table.subject_key, table.metric_key, table.fetched_at.desc()).where(sql`${table.level} = 'post'`),
	check("insight_observations_window_check", sql`${table.window_end} > ${table.window_start}`),
	check("insight_observations_scalar_check", sql`${table.scalar} >= 0 AND ${table.scalar} NOT IN ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)`),
	check("insight_observations_response_check", sql`(${table.response_state} = 'available' AND ${table.scalar} IS NOT NULL) OR (${table.response_state} <> 'available' AND ${table.scalar} IS NULL)`),
	check("insight_observations_strings_check", sql`length(${table.metric_key}) BETWEEN 1 AND 128 AND length(${table.subject_key}) BETWEEN 1 AND 255 AND length(${table.boundary_basis}) BETWEEN 1 AND 128 AND length(${table.transport}) BETWEEN 1 AND 128 AND length(${table.api_version}) BETWEEN 1 AND 128 AND length(${table.definition_version}) BETWEEN 1 AND 128 AND length(${table.coverage_basis}) BETWEEN 1 AND 128`),
	check("insight_observations_query_key_check", sql`${table.query_key} ~ '^[0-9a-f]{64}$'`),
	check("insight_observations_dimensions_check", insightStringMapValid(table.dimensions)),
	check("insight_observations_query_params_check", insightStringMapValid(table.query_params)),
]);

/** Posts whose results are collected; their metrics live in `insight_observations` at level `post`. */
export const insightPosts = pgTable("insight_posts", {
	workspace_id: uuid("workspace_id").notNull(),
	channel_id: uuid("channel_id").notNull(),
	platform: platform().notNull(),
	subject_key: text("subject_key").notNull(),
	kind: insightPostKind().notNull(),
	published_at: timestamp("published_at", {withTimezone: true}).notNull(),
	caption: text(),
	permalink: text(),
	last_seen_at: timestamp("last_seen_at", {withTimezone: true}).notNull(),
}, table => [
	primaryKey({name: "insight_posts_pkey", columns: [table.workspace_id, table.channel_id, table.subject_key]}),
	foreignKey({name: "insight_posts_workspace_fk", columns: [table.workspace_id], foreignColumns: [workspaces.id]}).onDelete("cascade"),
	foreignKey({name: "insight_posts_channel_fk", columns: [table.workspace_id, table.channel_id, table.platform], foreignColumns: [channels.workspace_id, channels.id, channels.platform]}).onDelete("cascade"),
	index("insight_posts_published_idx").on(table.workspace_id, table.channel_id, table.published_at),
	check("insight_posts_strings_check", sql`length(${table.subject_key}) BETWEEN 1 AND 255 AND length(${table.caption}) <= 280 AND length(${table.permalink}) <= 2048 AND ${table.permalink} LIKE 'https://%'`),
]);

