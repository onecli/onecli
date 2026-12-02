-- CreateTable
CREATE TABLE "credit_events" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "vault_id" TEXT,
    "agent_id" TEXT,
    "period_start" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "credit_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_usage" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "vault_id" TEXT NOT NULL DEFAULT '',
    "agent_id" TEXT NOT NULL DEFAULT '',
    "period_start" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "credit_usage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "credit_events_organization_id_period_start_idx" ON "credit_events"("organization_id", "period_start");

-- CreateIndex
CREATE INDEX "credit_events_created_at_idx" ON "credit_events"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "credit_usage_organization_id_vault_id_agent_id_period_start_key" ON "credit_usage"("organization_id", "vault_id", "agent_id", "period_start");
