DO $$ BEGIN
  CREATE TYPE "public"."instagram_trial_reel" AS ENUM('manual', 'performance');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "instagram_collaborators" jsonb;
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "instagram_alt_texts" jsonb;
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "instagram_trial_reel" "instagram_trial_reel";
