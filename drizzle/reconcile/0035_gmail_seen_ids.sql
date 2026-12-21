ALTER TABLE "channels"
  ADD COLUMN IF NOT EXISTS "gmail_seen_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;
