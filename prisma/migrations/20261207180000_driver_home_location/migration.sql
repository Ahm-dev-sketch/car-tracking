ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "home_location_id" TEXT;

CREATE INDEX IF NOT EXISTS "drivers_home_location_id_idx" ON "drivers"("home_location_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'drivers_home_location_id_fkey'
  ) THEN
    ALTER TABLE "drivers"
      ADD CONSTRAINT "drivers_home_location_id_fkey"
      FOREIGN KEY ("home_location_id") REFERENCES "locations"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
