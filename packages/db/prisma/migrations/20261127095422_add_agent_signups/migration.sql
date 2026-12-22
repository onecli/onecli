-- CreateTable
CREATE TABLE "agent_signups" (
    "id" TEXT NOT NULL,
    "user_code_hash" TEXT NOT NULL,
    "poll_token_hash" TEXT NOT NULL,
    "name" TEXT,
    "runtime" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "organization_id" TEXT,
    "vault_id" TEXT,
    "decided_by_user_id" TEXT,
    "decided_by_user_email" TEXT,
    "decided_at" TIMESTAMP(3),
    "agent_id" TEXT,
    "poll_interval_seconds" INTEGER NOT NULL DEFAULT 5,
    "last_polled_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_signups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signup_throttles" (
    "key" TEXT NOT NULL,
    "window_start" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL,
    "locked_until" TIMESTAMP(3),

    CONSTRAINT "signup_throttles_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_signups_user_code_hash_key" ON "agent_signups"("user_code_hash");

-- CreateIndex
CREATE INDEX "agent_signups_expires_at_idx" ON "agent_signups"("expires_at");

-- CreateIndex
CREATE INDEX "signup_throttles_window_start_idx" ON "signup_throttles"("window_start");
