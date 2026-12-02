/*
  Warnings:

  - A unique constraint covering the columns `[id,organization_id,scope]` on the table `app_connections` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[id,organization_id,scope]` on the table `secrets` will be added. If there are existing duplicate values, this will fail.

*/
-- The warning above cannot come true: `id` is the primary key of both
-- tables, so no two rows share it.
--
-- Each index build blocks writes to its table (reads go on) until this
-- file commits. If a lock is not free in 5 seconds the file fails and
-- rolls back, and it is run again, so it never holds a queue of writes
-- behind it.
SET LOCAL lock_timeout = '5s';

-- CreateIndex
CREATE UNIQUE INDEX "app_connections_id_organization_id_scope_key" ON "app_connections"("id", "organization_id", "scope");

-- CreateIndex
CREATE UNIQUE INDEX "secrets_id_organization_id_scope_key" ON "secrets"("id", "organization_id", "scope");
