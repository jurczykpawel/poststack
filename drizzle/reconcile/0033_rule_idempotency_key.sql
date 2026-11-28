ALTER TABLE "auto_reply_rules"
  ADD COLUMN IF NOT EXISTS "idempotency_key" text;
CREATE UNIQUE INDEX IF NOT EXISTS "auto_reply_rules_workspace_idempotency_key"
  ON "auto_reply_rules" USING btree ("workspace_id","idempotency_key");
