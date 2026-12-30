ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "google_account_id" text;

CREATE INDEX IF NOT EXISTS "channels_google_account_id_idx" ON "channels" USING btree ("google_account_id") WHERE "channels"."google_account_id" IS NOT NULL;
