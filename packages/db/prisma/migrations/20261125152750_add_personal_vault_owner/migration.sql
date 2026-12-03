-- The column is added empty, so the key and the index have no value to
-- check. If a lock is not free in 5 seconds the file fails and rolls
-- back, and it is run again, so it never holds a queue of writes behind
-- it.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "workspaces" ADD COLUMN     "personal_user_id" TEXT;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_personal_user_id_fkey" FOREIGN KEY ("personal_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Below: by hand. The schema file cannot say a partial index.

-- One personal vault per person and organization.
CREATE UNIQUE INDEX "workspaces_organization_id_personal_user_id_key" ON "workspaces"("organization_id", "personal_user_id") WHERE "personal_user_id" IS NOT NULL;
