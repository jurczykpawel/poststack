ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "gmail_seen_ids" jsonb;
-- Earlier candidate builds created it NOT NULL DEFAULT '[]'; NULL now means "not initialised".
ALTER TABLE "channels" ALTER COLUMN "gmail_seen_ids" DROP NOT NULL;
ALTER TABLE "channels" ALTER COLUMN "gmail_seen_ids" DROP DEFAULT;
