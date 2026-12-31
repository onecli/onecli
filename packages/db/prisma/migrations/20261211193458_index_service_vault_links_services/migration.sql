-- An index on `service_vault_links.secret_id` and `app_connection_id`.
--
-- Each column has only partial unique indexes (split by whether the link
-- names a vault). A delete of a service then checks the links through two
-- partial indexes at best. A plain index serves it directly, and keeps the
-- rule of `20261211183216_index_foreign_keys`: every foreign key has an
-- index that starts with its column, whole.
--
-- Made by `prisma migrate dev --create-only`. The statements are Prisma's
-- own. The lock timeout was added by hand, as in that migration:
-- the table is small, so a build takes milliseconds, and a busy table fails
-- the migration with nothing changed.
SET LOCAL lock_timeout = '5s';

-- CreateIndex
CREATE INDEX "service_vault_links_secret_id_idx" ON "service_vault_links"("secret_id");

-- CreateIndex
CREATE INDEX "service_vault_links_app_connection_id_idx" ON "service_vault_links"("app_connection_id");
