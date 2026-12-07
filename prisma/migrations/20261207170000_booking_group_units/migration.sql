ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "booking_group_id" TEXT;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "group_code" TEXT;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "unit_index" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "total_units" INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS "bookings_booking_group_id_idx" ON "bookings"("booking_group_id");
