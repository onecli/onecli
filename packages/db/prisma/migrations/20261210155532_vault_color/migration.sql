-- A vault's default tile colour: one of six names, picked when the vault
-- is made (the one its organization uses least) and kept from then on.
-- AlterTable
ALTER TABLE "vaults" ADD COLUMN     "color" TEXT;

-- The vaults there already take the six in turn, oldest first, inside
-- each organization: no colour repeats before all six are used.
UPDATE "vaults" AS v
SET "color" = (ARRAY['navy', 'steel', 'plum', 'wine', 'clay', 'ink'])[1 + (ranked.place % 6)]
FROM (
  SELECT "id",
         (ROW_NUMBER() OVER (PARTITION BY "organization_id" ORDER BY "created_at", "id") - 1)::int AS place
  FROM "vaults"
) AS ranked
WHERE ranked."id" = v."id";
