ALTER TABLE "channels" ADD COLUMN IF NOT EXISTS "needs_reauth_at" timestamp(3);
