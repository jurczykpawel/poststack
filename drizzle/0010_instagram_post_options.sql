-- Idempotent: a database may already have these from reconcile/0043.
DO $$ BEGIN
  CREATE TYPE "public"."instagram_trial_reel" AS ENUM('manual', 'performance');
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "instagram_collaborators" jsonb;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "instagram_alt_texts" jsonb;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "instagram_trial_reel" "instagram_trial_reel";--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."collaborator_invite_status" AS ENUM('pending', 'accepted', 'unknown');
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "post_collaborators" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"delivery_id" uuid NOT NULL,
	"login" text NOT NULL,
	"channel_id" uuid,
	"status" "collaborator_invite_status" DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"created_at" timestamp (3) DEFAULT CURRENT_TIMESTAMP NOT NULL,
	"updated_at" timestamp (3) DEFAULT now() NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_collaborators" ADD CONSTRAINT "post_collaborators_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE cascade;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_collaborators" ADD CONSTRAINT "post_collaborators_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE cascade;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "post_collaborators" ADD CONSTRAINT "post_collaborators_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE set null ON UPDATE cascade;
EXCEPTION WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "post_collaborators_delivery_login_key" ON "post_collaborators" USING btree ("delivery_id","login");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_collaborators_workspace_id_idx" ON "post_collaborators" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "post_collaborators_channel_id_idx" ON "post_collaborators" USING btree ("channel_id");
