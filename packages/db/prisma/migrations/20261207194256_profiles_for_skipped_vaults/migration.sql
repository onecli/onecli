-- Gives each vault that the 3.0 vault move skipped the empty access profile
-- that every new vault gets when it is made, so that the services migration
-- after this one can run.
--
-- The 3.0 move skipped an organization with no owner left who was not
-- suspended. The vaults of such an organization kept no access profile, and
-- the guard of 20261207194257_services_agent_sessions refuses a database
-- with a vault like that. This gives a profile only to a vault that nobody
-- can use any more: its organization has no member who is not suspended,
-- and no agent key that is not revoked. Any other vault without a profile is
-- left as it is, and the guard still refuses it.
--
-- Its name sorts it just before the services migration, so an upgrade runs
-- it first. A database that ran the services migration already gets this
-- one after it. That database has no "agent_credentials" table any more,
-- and its guard let it through only with a profile for every vault, so
-- nothing is changed.
-- Made empty by `prisma migrate dev --create-only` and then given its name
-- and its rows: it changes no table, so the drift check still holds.

DO $$
DECLARE
  skipped record;
  profile text;
BEGIN
  IF to_regclass('agent_credentials') IS NULL THEN
    RETURN;
  END IF;

  FOR skipped IN
    SELECT v."id", v."organization_id"
      FROM "vaults" v
     WHERE NOT EXISTS (
             SELECT 1 FROM "access_profile_vaults" apv
              WHERE apv."vault_id" = v."id"
                AND apv."organization_id" = v."organization_id")
       AND NOT EXISTS (
             SELECT 1 FROM "organization_members" m
              WHERE m."organization_id" = v."organization_id"
                AND m."status" <> 'suspended')
       AND NOT EXISTS (
             SELECT 1 FROM "agent_credentials" ac
              WHERE ac."organization_id" = v."organization_id"
                AND ac."revoked_at" IS NULL)
     ORDER BY v."id"
  LOOP
    INSERT INTO "access_profiles" ("id", "organization_id", "created_at")
    VALUES (gen_random_uuid()::text, skipped."organization_id", CURRENT_TIMESTAMP)
    RETURNING "id" INTO profile;

    INSERT INTO "access_profile_vaults" ("access_profile_id", "vault_id", "organization_id")
    VALUES (profile, skipped."id", skipped."organization_id");
  END LOOP;
END $$;
