ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "idempotency_hash" text;
ALTER TABLE "content" ADD COLUMN IF NOT EXISTS "idempotency_hash" text;
ALTER TABLE "auto_reply_rules" ADD COLUMN IF NOT EXISTS "idempotency_hash" text;
