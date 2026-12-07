-- Add AttendanceStatus enum, User.department, Booking.passenger_name/passenger_phone, and DriverAttendance table safely.
-- All statements are idempotent and non-destructive for production databases with existing data.

DO $$
BEGIN
  CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'LEAVE', 'SICK', 'PERMISSION', 'ABSENT');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "department" TEXT;

CREATE INDEX IF NOT EXISTS "users_department_idx" ON "users"("department");

ALTER TABLE "bookings"
  ADD COLUMN IF NOT EXISTS "passenger_name" TEXT,
  ADD COLUMN IF NOT EXISTS "passenger_phone" TEXT;

CREATE TABLE IF NOT EXISTS "driver_attendances" (
  "id" TEXT NOT NULL,
  "driver_id" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "status" "AttendanceStatus" NOT NULL DEFAULT 'PRESENT',
  "notes" TEXT,
  "recorded_by_id" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "driver_attendances_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "driver_attendances_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "drivers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "driver_attendances_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "driver_attendances_driver_id_date_key" ON "driver_attendances"("driver_id", "date");
CREATE INDEX IF NOT EXISTS "driver_attendances_date_idx" ON "driver_attendances"("date");
CREATE INDEX IF NOT EXISTS "driver_attendances_status_date_idx" ON "driver_attendances"("status", "date");

ALTER TABLE public.driver_attendances ENABLE ROW LEVEL SECURITY;
