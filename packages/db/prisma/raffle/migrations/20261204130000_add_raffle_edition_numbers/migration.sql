ALTER TABLE "raffles"
  ADD COLUMN "edition_number" INTEGER;

-- Legacy numbers follow creation order; validate against tenant records before production deployment.
WITH numbered_raffles AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (ORDER BY "created_at" ASC, "id" ASC)::INTEGER AS "edition_number"
  FROM "raffles"
  WHERE "published" = TRUE
)
UPDATE "raffles" AS raffle
SET "edition_number" = numbered_raffles."edition_number"
FROM numbered_raffles
WHERE raffle."id" = numbered_raffles."id";

CREATE UNIQUE INDEX "raffles_edition_number_key"
  ON "raffles"("edition_number");

CREATE TABLE "raffle_edition_sequence" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "last_assigned" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "raffle_edition_sequence_pkey" PRIMARY KEY ("id")
);

INSERT INTO "raffle_edition_sequence" ("id", "last_assigned")
SELECT 1, COALESCE(MAX("edition_number"), 0)
FROM "raffles";
