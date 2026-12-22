-- CreateTable
CREATE TABLE "crypto_rewrap_progress" (
    "organization_id" TEXT NOT NULL,
    "cell_table" TEXT NOT NULL,
    "cell_column" TEXT NOT NULL,
    "last_id" TEXT NOT NULL DEFAULT '',
    "done_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "crypto_rewrap_progress_pkey" PRIMARY KEY ("organization_id","cell_table","cell_column")
);

-- AddForeignKey
ALTER TABLE "crypto_rewrap_progress" ADD CONSTRAINT "crypto_rewrap_progress_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
