-- Per-year atomic sequence table so BK-YYYY-0001 and REL-YYYY-0001 reset cleanly each calendar year.
CREATE TABLE IF NOT EXISTS "yearly_sequences" (
  "key" TEXT NOT NULL,
  "year" INTEGER NOT NULL,
  "last_value" BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT "yearly_sequences_pkey" PRIMARY KEY ("key", "year")
);

ALTER TABLE "yearly_sequences" ENABLE ROW LEVEL SECURITY;

-- Backfill any existing per-year booking sequences safely (idempotent)
INSERT INTO "yearly_sequences" ("key", "year", "last_value")
SELECT
  'BK' AS "key",
  split_part("booking_number", '-', 2)::INTEGER AS "year",
  MAX(split_part("booking_number", '-', 3)::BIGINT) AS "last_value"
FROM "bookings"
WHERE split_part("booking_number", '-', 1) = 'BK'
  AND split_part("booking_number", '-', 2) ~ '^[0-9]{4}$'
  AND split_part("booking_number", '-', 3) ~ '^[0-9]+$'
GROUP BY split_part("booking_number", '-', 2)::INTEGER
ON CONFLICT ("key", "year")
DO UPDATE SET "last_value" = GREATEST("yearly_sequences"."last_value", EXCLUDED."last_value");

-- Backfill any existing per-year relocation sequences safely (idempotent)
INSERT INTO "yearly_sequences" ("key", "year", "last_value")
SELECT
  'REL' AS "key",
  split_part("relocation_code", '-', 2)::INTEGER AS "year",
  MAX(split_part("relocation_code", '-', 3)::BIGINT) AS "last_value"
FROM "vehicle_relocations"
WHERE split_part("relocation_code", '-', 1) = 'REL'
  AND split_part("relocation_code", '-', 2) ~ '^[0-9]{4}$'
  AND split_part("relocation_code", '-', 3) ~ '^[0-9]+$'
GROUP BY split_part("relocation_code", '-', 2)::INTEGER
ON CONFLICT ("key", "year")
DO UPDATE SET "last_value" = GREATEST("yearly_sequences"."last_value", EXCLUDED."last_value");
