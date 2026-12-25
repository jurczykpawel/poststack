DO $$ BEGIN CREATE TYPE "public"."insight_post_kind" AS ENUM('image', 'video', 'reel', 'carousel', 'short', 'unknown'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "insight_posts" (
	"workspace_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"platform" "platform" NOT NULL,
	"subject_key" text NOT NULL,
	"kind" "insight_post_kind" NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"caption" text,
	"permalink" text,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "insight_posts_pkey" PRIMARY KEY("workspace_id","channel_id","subject_key"),
	CONSTRAINT "insight_posts_strings_check" CHECK (length("insight_posts"."subject_key") BETWEEN 1 AND 255 AND length("insight_posts"."caption") <= 280 AND length("insight_posts"."permalink") <= 2048 AND "insight_posts"."permalink" LIKE 'https://%')
);
--> statement-breakpoint
DO $$ BEGIN ALTER TABLE "insight_posts" ADD CONSTRAINT "insight_posts_workspace_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN ALTER TABLE "insight_posts" ADD CONSTRAINT "insight_posts_channel_fk" FOREIGN KEY ("workspace_id","channel_id","platform") REFERENCES "public"."channels"("workspace_id","id","platform") ON DELETE cascade ON UPDATE no action; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "insight_posts_published_idx" ON "insight_posts" USING btree ("workspace_id","channel_id","published_at");
CREATE INDEX IF NOT EXISTS "insight_observations_post_latest_idx" ON "insight_observations" USING btree ("workspace_id","channel_id","subject_key","metric_key","fetched_at" DESC NULLS LAST) WHERE "insight_observations"."level" = 'post';
