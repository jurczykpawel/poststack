-- Idempotent: a database may already have these from reconcile/0043.
DO $$ BEGIN
  CREATE TYPE "public"."instagram_trial_reel" AS ENUM('manual', 'performance');
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "instagram_collaborators" jsonb;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "instagram_alt_texts" jsonb;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "instagram_trial_reel" "instagram_trial_reel";
