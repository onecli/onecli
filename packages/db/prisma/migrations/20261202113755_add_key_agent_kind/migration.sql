-- AlterTable
ALTER TABLE "cli_auth_sessions" ADD COLUMN     "agent_kind" TEXT;

-- AlterTable
ALTER TABLE "managing_keys" ADD COLUMN     "agent_kind" TEXT;
