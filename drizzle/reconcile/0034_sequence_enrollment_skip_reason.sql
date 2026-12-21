ALTER TABLE "sequence_enrollments"
  ADD COLUMN IF NOT EXISTS "last_skip_reason" text;
