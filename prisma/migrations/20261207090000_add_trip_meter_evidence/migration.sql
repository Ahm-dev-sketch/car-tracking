-- Add nullable pre-trip and post-trip odometer & fuel proof fields to trips
-- Nullable at database level so existing trip history rows remain valid.
DO $$
BEGIN
  CREATE TYPE "FuelLevel" AS ENUM ('EMPTY', 'QUARTER', 'HALF', 'THREE_QUARTERS', 'FULL');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "trips"
  ADD COLUMN IF NOT EXISTS "start_odometer_km" INTEGER,
  ADD COLUMN IF NOT EXISTS "start_fuel_level" "FuelLevel",
  ADD COLUMN IF NOT EXISTS "start_dashboard_photo_url" TEXT,
  ADD COLUMN IF NOT EXISTS "start_photo_captured_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "start_photo_lat" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "start_photo_lng" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "end_odometer_km" INTEGER,
  ADD COLUMN IF NOT EXISTS "end_fuel_level" "FuelLevel",
  ADD COLUMN IF NOT EXISTS "end_dashboard_photo_url" TEXT,
  ADD COLUMN IF NOT EXISTS "end_photo_captured_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "end_photo_lng" DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "end_photo_lat" DOUBLE PRECISION;
