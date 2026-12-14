-- Idempotent production hardening migration:
-- 1. Deduplicate any redundant 'DEF' placeholder locations and enforce unique locations.code
-- 2. Partial unique indexes on booking_offers (SENT) & trips (ACTIVE)
-- 3. Atomic sequences for booking_number and relocation_code
-- 4. Missing composite indexes for high-load read queries
-- 5. Idempotency records table (with RLS enabled)

DO $$
DECLARE
  primary_def_id TEXT;
BEGIN
  SELECT id INTO primary_def_id
  FROM locations
  WHERE code = 'DEF'
  ORDER BY created_at ASC
  LIMIT 1;

  IF primary_def_id IS NOT NULL THEN
    UPDATE bookings
    SET operational_location_id = primary_def_id
    WHERE operational_location_id IN (
      SELECT id FROM locations WHERE code = 'DEF' AND id <> primary_def_id
    );

    UPDATE vehicles
    SET home_location_id = primary_def_id
    WHERE home_location_id IN (
      SELECT id FROM locations WHERE code = 'DEF' AND id <> primary_def_id
    );

    UPDATE vehicles
    SET current_location_id = primary_def_id
    WHERE current_location_id IN (
      SELECT id FROM locations WHERE code = 'DEF' AND id <> primary_def_id
    );

    UPDATE drivers
    SET home_location_id = primary_def_id
    WHERE home_location_id IN (
      SELECT id FROM locations WHERE code = 'DEF' AND id <> primary_def_id
    );

    UPDATE vehicle_relocations
    SET from_location_id = primary_def_id
    WHERE from_location_id IN (
      SELECT id FROM locations WHERE code = 'DEF' AND id <> primary_def_id
    );

    UPDATE vehicle_relocations
    SET to_location_id = primary_def_id
    WHERE to_location_id IN (
      SELECT id FROM locations WHERE code = 'DEF' AND id <> primary_def_id
    );

    DELETE FROM locations
    WHERE code = 'DEF' AND id <> primary_def_id;
  END IF;
END $$;

-- Unique hub code (skip index creation error cleanly if legacy non-DEF duplicates exist by suffixing safely)
DO $$
DECLARE
  dup RECORD;
  idx INTEGER;
BEGIN
  FOR dup IN
    SELECT id, code, ROW_NUMBER() OVER (PARTITION BY code ORDER BY created_at ASC, id ASC) AS rn
    FROM locations
  LOOP
    IF dup.rn > 1 THEN
      idx := dup.rn;
      UPDATE locations SET code = dup.code || '_' || idx::TEXT WHERE id = dup.id;
    END IF;
  END LOOP;
END $$;

DROP INDEX IF EXISTS "locations_code_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "locations_code_key" ON "locations"("code");

-- Partial unique indexes for concurrent dispatch & trip safety
CREATE UNIQUE INDEX IF NOT EXISTS "unique_active_offer_per_booking"
  ON "booking_offers" ("booking_id")
  WHERE status = 'SENT';

CREATE UNIQUE INDEX IF NOT EXISTS "unique_active_offer_per_driver"
  ON "booking_offers" ("driver_id")
  WHERE status = 'SENT';

CREATE UNIQUE INDEX IF NOT EXISTS "unique_active_trip_per_driver"
  ON "trips" ("driver_id")
  WHERE status = 'ACTIVE';

CREATE UNIQUE INDEX IF NOT EXISTS "unique_active_trip_per_vehicle"
  ON "trips" ("vehicle_id")
  WHERE status = 'ACTIVE';

-- Atomic number sequences initialized above existing max codes
CREATE SEQUENCE IF NOT EXISTS "booking_number_seq" START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS "relocation_code_seq" START WITH 1 INCREMENT BY 1;

SELECT setval(
  'booking_number_seq',
  GREATEST(
    COALESCE((
      SELECT MAX(
        CASE
          WHEN split_part(booking_number, '-', 3) ~ '^[0-9]+$'
            THEN split_part(booking_number, '-', 3)::BIGINT
          ELSE 0
        END
      )
      FROM bookings
    ), 0),
    (SELECT COUNT(*) FROM bookings),
    1
  ),
  true
);

SELECT setval(
  'relocation_code_seq',
  GREATEST(
    COALESCE((
      SELECT MAX(
        CASE
          WHEN split_part(relocation_code, '-', 3) ~ '^[0-9]+$'
            THEN split_part(relocation_code, '-', 3)::BIGINT
          ELSE 0
        END
      )
      FROM vehicle_relocations
    ), 0),
    (SELECT COUNT(*) FROM vehicle_relocations),
    1
  ),
  true
);

-- Composite performance indexes
CREATE INDEX IF NOT EXISTS "drivers_status_idx"
  ON "drivers"("status");

CREATE INDEX IF NOT EXISTS "vehicle_assignments_vehicle_id_unassigned_at_idx"
  ON "vehicle_assignments"("vehicle_id", "unassigned_at");

CREATE INDEX IF NOT EXISTS "vehicle_assignments_driver_id_unassigned_at_idx"
  ON "vehicle_assignments"("driver_id", "unassigned_at");

CREATE INDEX IF NOT EXISTS "bookings_user_id_created_at_idx"
  ON "bookings"("user_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "bookings_created_at_idx"
  ON "bookings"("created_at" DESC);

CREATE INDEX IF NOT EXISTS "bookings_departure_at_expected_return_at_idx"
  ON "bookings"("departure_at", "expected_return_at");

CREATE INDEX IF NOT EXISTS "bookings_status_operational_location_id_idx"
  ON "bookings"("status", "operational_location_id");

CREATE INDEX IF NOT EXISTS "bookings_wait_status_idx"
  ON "bookings"("wait_status");

CREATE INDEX IF NOT EXISTS "trips_vehicle_id_status_idx"
  ON "trips"("vehicle_id", "status");

CREATE INDEX IF NOT EXISTS "trips_status_started_at_idx"
  ON "trips"("status", "started_at" DESC);

CREATE INDEX IF NOT EXISTS "fleet_chat_messages_booking_id_scope_created_at_idx"
  ON "fleet_chat_messages"("booking_id", "scope", "created_at" ASC);

CREATE INDEX IF NOT EXISTS "fleet_chat_messages_booking_id_scope_is_read_idx"
  ON "fleet_chat_messages"("booking_id", "scope", "is_read");

CREATE INDEX IF NOT EXISTS "driver_sessions_status_idx"
  ON "driver_sessions"("status");

CREATE INDEX IF NOT EXISTS "driver_sessions_vehicle_id_status_idx"
  ON "driver_sessions"("vehicle_id", "status");

-- Persistent Idempotency table for critical mutations & offline replays
CREATE TABLE IF NOT EXISTS "idempotency_records" (
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "request_hash" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PROCESSING',
  "response_status" INTEGER,
  "response_body" JSONB,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "idempotency_records_key_scope_user_id_key"
  ON "idempotency_records"("key", "scope", "user_id");

CREATE INDEX IF NOT EXISTS "idempotency_records_expires_at_idx"
  ON "idempotency_records"("expires_at");

ALTER TABLE "idempotency_records" ENABLE ROW LEVEL SECURITY;
