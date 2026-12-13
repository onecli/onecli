-- CreateTable
CREATE TABLE "vault_logos" (
    "vault_id" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "mime" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vault_logos_pkey" PRIMARY KEY ("vault_id")
);

-- AddForeignKey
ALTER TABLE "vault_logos" ADD CONSTRAINT "vault_logos_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE CASCADE ON UPDATE CASCADE;
