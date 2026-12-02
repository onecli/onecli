-- CreateTable
CREATE TABLE "credit_overage_reports" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "period_start" TIMESTAMP(3) NOT NULL,
    "from_count" INTEGER NOT NULL,
    "units" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3),

    CONSTRAINT "credit_overage_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "credit_overage_reports_sent_at_idx" ON "credit_overage_reports"("sent_at");

-- CreateIndex
CREATE UNIQUE INDEX "credit_overage_reports_organization_id_period_start_from_co_key" ON "credit_overage_reports"("organization_id", "period_start", "from_count");
