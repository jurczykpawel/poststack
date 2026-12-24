DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.ai_generation_logs'::regclass
      AND conname = 'ai_generation_logs_conversation_id_fkey' AND confdeltype = 'c') THEN
    ALTER TABLE "ai_generation_logs" DROP CONSTRAINT IF EXISTS "ai_generation_logs_conversation_id_fkey";
    ALTER TABLE "ai_generation_logs" ADD CONSTRAINT "ai_generation_logs_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE cascade;
  END IF;
END $$;
-- A draft is always written for a conversation, so one without it outlived a deleted conversation.
DELETE FROM "ai_generation_logs" WHERE "kind" = 'draft' AND "conversation_id" IS NULL;
