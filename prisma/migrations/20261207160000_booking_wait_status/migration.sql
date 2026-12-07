-- Add WaitStatus enum and non-destructive wait_status column on bookings.
-- Safe for existing production records (all default to NONE).

DO $$
BEGIN
  CREATE TYPE "WaitStatus" AS ENUM ('NONE', 'ASKED', 'WILL_WAIT', 'DECLINED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "bookings"
  ADD COLUMN IF NOT EXISTS "wait_status" "WaitStatus" NOT NULL DEFAULT 'NONE';

CREATE INDEX IF NOT EXISTS "bookings_wait_status_idx" ON "bookings"("wait_status");
