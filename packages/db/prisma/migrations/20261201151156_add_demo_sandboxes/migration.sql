-- CreateTable
CREATE TABLE "demo_sandboxes" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "vault_id" TEXT NOT NULL,
    "boat_sandbox_id" TEXT,
    "agent_id" TEXT,
    "agent_name" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "ends_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "demo_sandboxes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "demo_sandboxes_boat_sandbox_id_key" ON "demo_sandboxes"("boat_sandbox_id");

-- CreateIndex
CREATE INDEX "demo_sandboxes_organization_id_user_id_idx" ON "demo_sandboxes"("organization_id", "user_id");

-- CreateIndex
CREATE INDEX "demo_sandboxes_user_id_idx" ON "demo_sandboxes"("user_id");

-- CreateIndex
CREATE INDEX "demo_sandboxes_state_ends_at_idx" ON "demo_sandboxes"("state", "ends_at");

-- AddForeignKey
ALTER TABLE "demo_sandboxes" ADD CONSTRAINT "demo_sandboxes_vault_in_org_fkey" FOREIGN KEY ("vault_id", "organization_id") REFERENCES "vaults"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "demo_sandboxes" ADD CONSTRAINT "demo_sandboxes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "demo_sandboxes" ADD CONSTRAINT "demo_sandboxes_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
