ALTER TABLE "channels" ADD COLUMN "needs_reauth_at" timestamp (3);--> statement-breakpoint
CREATE INDEX "ai_generation_logs_conversation_id_idx" ON "ai_generation_logs" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "conversations_contact_id_idx" ON "conversations" USING btree ("contact_id");--> statement-breakpoint
CREATE INDEX "message_reactions_contact_id_idx" ON "message_reactions" USING btree ("contact_id");--> statement-breakpoint
CREATE INDEX "outbound_deliveries_contact_id_idx" ON "outbound_deliveries" USING btree ("contact_id");--> statement-breakpoint
CREATE INDEX "pending_approvals_conversation_id_idx" ON "pending_approvals" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "pending_approvals_contact_id_idx" ON "pending_approvals" USING btree ("contact_id");--> statement-breakpoint
CREATE INDEX "rule_cooldowns_contact_id_idx" ON "rule_cooldowns" USING btree ("contact_id");--> statement-breakpoint
CREATE INDEX "rule_send_counts_contact_id_idx" ON "rule_send_counts" USING btree ("contact_id");--> statement-breakpoint
CREATE INDEX "sequence_enrollments_contact_id_idx" ON "sequence_enrollments" USING btree ("contact_id");--> statement-breakpoint
CREATE INDEX "webhook_events_contact_id_idx" ON "webhook_events" USING btree ("contact_id");--> statement-breakpoint
CREATE INDEX "webhook_events_conversation_id_idx" ON "webhook_events" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "webhook_events_message_id_idx" ON "webhook_events" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "webhook_events_comment_log_id_idx" ON "webhook_events" USING btree ("comment_log_id");--> statement-breakpoint
CREATE INDEX "webhook_events_outbound_delivery_id_idx" ON "webhook_events" USING btree ("outbound_delivery_id");--> statement-breakpoint
ALTER TABLE "ai_generation_logs" DROP CONSTRAINT "ai_generation_logs_conversation_id_fkey";--> statement-breakpoint
ALTER TABLE "ai_generation_logs" ADD CONSTRAINT "ai_generation_logs_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "comment_logs" ADD COLUMN "post_title" text;--> statement-breakpoint
ALTER TABLE "posts" ADD COLUMN "idempotency_hash" text;--> statement-breakpoint
ALTER TABLE "content" ADD COLUMN "idempotency_hash" text;--> statement-breakpoint
ALTER TABLE "auto_reply_rules" ADD COLUMN "idempotency_hash" text;