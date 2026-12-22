/**
 * The `api_keys` table as a database had it just before
 * `20261201185042_drop_api_keys` removed it. No migration can change it
 * again, so it is written out: this is what `pg_dump` shows of a database at
 * `20261201160336_drop_leftover_tables_v3`.
 *
 * For the proofs of migrations that ran while the table existed. Every name
 * is unqualified, so the table lands in the first schema of the session's
 * `search_path`, and its foreign keys point at the `organizations`, `users`
 * and `vaults` found there.
 */
export const OLD_API_KEYS_TABLE: readonly string[] = [
  `CREATE TABLE "api_keys" (
     "id" TEXT NOT NULL,
     "key" TEXT NOT NULL,
     "user_id" TEXT NOT NULL,
     "workspace_id" TEXT,
     "name" TEXT,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL,
     "user_email" TEXT NOT NULL,
     "organization_id" TEXT,
     "scope" TEXT NOT NULL DEFAULT 'workspace',
     CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
   )`,
  `CREATE UNIQUE INDEX "api_keys_key_key" ON "api_keys"("key")`,
  `CREATE INDEX "api_keys_organization_id_idx" ON "api_keys"("organization_id")`,
  `CREATE INDEX "api_keys_scope_idx" ON "api_keys"("scope")`,
  `CREATE INDEX "api_keys_user_id_idx" ON "api_keys"("user_id")`,
  `CREATE INDEX "api_keys_workspace_id_idx" ON "api_keys"("workspace_id")`,
  `ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE`,
  `ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE`,
  `ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "vaults"("id") ON DELETE SET NULL ON UPDATE CASCADE`,
];
