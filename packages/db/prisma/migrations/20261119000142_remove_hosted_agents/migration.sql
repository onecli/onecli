/*
  Warnings:

  - You are about to drop the column `effort` on the `agents` table. All the data in the column will be lost.
  - You are about to drop the column `harness` on the `agents` table. All the data in the column will be lost.
  - You are about to drop the column `instructions` on the `agents` table. All the data in the column will be lost.
  - You are about to drop the column `kind` on the `agents` table. All the data in the column will be lost.
  - You are about to drop the column `model` on the `agents` table. All the data in the column will be lost.
  - You are about to drop the column `model_provider` on the `agents` table. All the data in the column will be lost.
  - You are about to drop the column `sandbox_cpu_millicores_override` on the `agents` table. All the data in the column will be lost.
  - You are about to drop the column `sandbox_home_gib_override` on the `agents` table. All the data in the column will be lost.
  - You are about to drop the column `sandbox_memory_mib_override` on the `agents` table. All the data in the column will be lost.
  - You are about to drop the column `kind` on the `api_keys` table. All the data in the column will be lost.
  - You are about to drop the column `byo_enabled` on the `organizations` table. All the data in the column will be lost.
  - You are about to drop the column `byo_legacy` on the `organizations` table. All the data in the column will be lost.
  - You are about to drop the column `sandbox_cpu_millicores_override` on the `organizations` table. All the data in the column will be lost.
  - You are about to drop the column `sandbox_home_gib_override` on the `organizations` table. All the data in the column will be lost.
  - You are about to drop the column `sandbox_memory_mib_override` on the `organizations` table. All the data in the column will be lost.
  - You are about to drop the column `timezone` on the `workspaces` table. All the data in the column will be lost.
  - You are about to drop the `action_approvals` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_channel_user_tokens` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_channels` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_crons` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_eval_questions` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_eval_runs` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_eval_schedules` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_library_skills` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_links` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_memories` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_memory_revisions` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_reach_grants` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_read_grants` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_send_as_preferences` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_sent_as_user` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `agent_webhooks` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_adapters` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_cleanups` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_inbound_events` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_ingested_events` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_installations` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_integrations` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_sent_messages` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_space_reconciliations` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_thread_links` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_turn_receipts` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `channel_user_links` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `conversation_attachments` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `conversations` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `desktop_sessions` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `library_skill_files` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `library_skills` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `mention_anchors` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `peer_tasks` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `process_watches` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `runner_replicas` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `runners` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `runtime_usage_daily` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `sandbox_home_growth_operations` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `sandbox_home_read_only_events` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `sandbox_ports` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `sandbox_processes` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `sandbox_runtime_intervals` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `sandboxes` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `skill_files` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `skill_sources` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `skills` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `ssh_cert_mint` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `ssh_session` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `tool_approval_cards` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `turn_events` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `turns` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `user_ssh_keys` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "action_approvals" DROP CONSTRAINT "action_approvals_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "action_approvals" DROP CONSTRAINT "action_approvals_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_channel_user_tokens" DROP CONSTRAINT "agent_channel_user_tokens_agent_channel_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_channel_user_tokens" DROP CONSTRAINT "agent_channel_user_tokens_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_channels" DROP CONSTRAINT "agent_channels_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_channels" DROP CONSTRAINT "agent_channels_api_key_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_channels" DROP CONSTRAINT "agent_channels_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_channels" DROP CONSTRAINT "agent_channels_integration_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_channels" DROP CONSTRAINT "agent_channels_owner_adapter_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_crons" DROP CONSTRAINT "agent_crons_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_crons" DROP CONSTRAINT "agent_crons_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_crons" DROP CONSTRAINT "agent_crons_origin_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_eval_questions" DROP CONSTRAINT "agent_eval_questions_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_eval_runs" DROP CONSTRAINT "agent_eval_runs_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_eval_runs" DROP CONSTRAINT "agent_eval_runs_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_eval_schedules" DROP CONSTRAINT "agent_eval_schedules_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_eval_schedules" DROP CONSTRAINT "agent_eval_schedules_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_library_skills" DROP CONSTRAINT "agent_library_skills_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_library_skills" DROP CONSTRAINT "agent_library_skills_library_skill_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_links" DROP CONSTRAINT "agent_links_agent_a_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_links" DROP CONSTRAINT "agent_links_agent_b_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_links" DROP CONSTRAINT "agent_links_decided_by_a_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_links" DROP CONSTRAINT "agent_links_decided_by_b_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_memories" DROP CONSTRAINT "agent_memories_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_memory_revisions" DROP CONSTRAINT "agent_memory_revisions_author_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_memory_revisions" DROP CONSTRAINT "agent_memory_revisions_memory_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_memory_revisions" DROP CONSTRAINT "agent_memory_revisions_redacted_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_reach_grants" DROP CONSTRAINT "agent_reach_grants_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_reach_grants" DROP CONSTRAINT "agent_reach_grants_decided_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_reach_grants" DROP CONSTRAINT "agent_reach_grants_integration_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_read_grants" DROP CONSTRAINT "agent_read_grants_user_token_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_send_as_preferences" DROP CONSTRAINT "agent_send_as_preferences_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_send_as_preferences" DROP CONSTRAINT "agent_send_as_preferences_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_sent_as_user" DROP CONSTRAINT "agent_sent_as_user_grant_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_webhooks" DROP CONSTRAINT "agent_webhooks_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_webhooks" DROP CONSTRAINT "agent_webhooks_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "agent_webhooks" DROP CONSTRAINT "agent_webhooks_origin_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_inbound_events" DROP CONSTRAINT "channel_inbound_events_agent_channel_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_ingested_events" DROP CONSTRAINT "channel_ingested_events_agent_channel_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_installations" DROP CONSTRAINT "channel_installations_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_installations" DROP CONSTRAINT "channel_installations_integration_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_integrations" DROP CONSTRAINT "channel_integrations_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_integrations" DROP CONSTRAINT "channel_integrations_organization_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_sent_messages" DROP CONSTRAINT "channel_sent_messages_agent_channel_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_sent_messages" DROP CONSTRAINT "channel_sent_messages_origin_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_sent_messages" DROP CONSTRAINT "channel_sent_messages_origin_user_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_space_reconciliations" DROP CONSTRAINT "channel_space_reconciliations_agent_channel_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_thread_links" DROP CONSTRAINT "channel_thread_links_agent_channel_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_thread_links" DROP CONSTRAINT "channel_thread_links_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_turn_receipts" DROP CONSTRAINT "channel_turn_receipts_agent_channel_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_user_links" DROP CONSTRAINT "channel_user_links_integration_id_fkey";

-- DropForeignKey
ALTER TABLE "channel_user_links" DROP CONSTRAINT "channel_user_links_user_id_fkey";

-- DropForeignKey
ALTER TABLE "conversation_attachments" DROP CONSTRAINT "conversation_attachments_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "conversation_attachments" DROP CONSTRAINT "conversation_attachments_turn_id_fkey";

-- DropForeignKey
ALTER TABLE "conversation_attachments" DROP CONSTRAINT "conversation_attachments_user_id_fkey";

-- DropForeignKey
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_user_id_fkey";

-- DropForeignKey
ALTER TABLE "desktop_sessions" DROP CONSTRAINT "desktop_sessions_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "desktop_sessions" DROP CONSTRAINT "desktop_sessions_controller_user_id_fkey";

-- DropForeignKey
ALTER TABLE "library_skill_files" DROP CONSTRAINT "library_skill_files_library_skill_id_fkey";

-- DropForeignKey
ALTER TABLE "library_skills" DROP CONSTRAINT "library_skills_source_id_fkey";

-- DropForeignKey
ALTER TABLE "mention_anchors" DROP CONSTRAINT "mention_anchors_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "peer_tasks" DROP CONSTRAINT "peer_tasks_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "peer_tasks" DROP CONSTRAINT "peer_tasks_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "peer_tasks" DROP CONSTRAINT "peer_tasks_home_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "peer_tasks" DROP CONSTRAINT "peer_tasks_peer_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "process_watches" DROP CONSTRAINT "process_watches_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "process_watches" DROP CONSTRAINT "process_watches_origin_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "process_watches" DROP CONSTRAINT "process_watches_process_id_fkey";

-- DropForeignKey
ALTER TABLE "runner_replicas" DROP CONSTRAINT "runner_replicas_runner_id_fkey";

-- DropForeignKey
ALTER TABLE "sandbox_home_growth_operations" DROP CONSTRAINT "sandbox_home_growth_operations_requested_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "sandbox_home_growth_operations" DROP CONSTRAINT "sandbox_home_growth_operations_sandbox_id_fkey";

-- DropForeignKey
ALTER TABLE "sandbox_home_read_only_events" DROP CONSTRAINT "sandbox_home_read_only_events_sandbox_id_fkey";

-- DropForeignKey
ALTER TABLE "sandbox_ports" DROP CONSTRAINT "sandbox_ports_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "sandbox_ports" DROP CONSTRAINT "sandbox_ports_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "sandbox_processes" DROP CONSTRAINT "sandbox_processes_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "sandbox_processes" DROP CONSTRAINT "sandbox_processes_origin_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "sandbox_processes" DROP CONSTRAINT "sandbox_processes_sandbox_id_fkey";

-- DropForeignKey
ALTER TABLE "sandboxes" DROP CONSTRAINT "sandboxes_active_home_growth_operation_id_id_fkey";

-- DropForeignKey
ALTER TABLE "sandboxes" DROP CONSTRAINT "sandboxes_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "sandboxes" DROP CONSTRAINT "sandboxes_channel_replica_id_fkey";

-- DropForeignKey
ALTER TABLE "sandboxes" DROP CONSTRAINT "sandboxes_owner_replica_id_fkey";

-- DropForeignKey
ALTER TABLE "sandboxes" DROP CONSTRAINT "sandboxes_runner_id_fkey";

-- DropForeignKey
ALTER TABLE "skill_files" DROP CONSTRAINT "skill_files_skill_id_fkey";

-- DropForeignKey
ALTER TABLE "skill_sources" DROP CONSTRAINT "skill_sources_app_connection_id_fkey";

-- DropForeignKey
ALTER TABLE "skill_sources" DROP CONSTRAINT "skill_sources_organization_id_fkey";

-- DropForeignKey
ALTER TABLE "skills" DROP CONSTRAINT "skills_agent_id_fkey";

-- DropForeignKey
ALTER TABLE "skills" DROP CONSTRAINT "skills_created_by_user_id_fkey";

-- DropForeignKey
ALTER TABLE "skills" DROP CONSTRAINT "skills_organization_id_fkey";

-- DropForeignKey
ALTER TABLE "skills" DROP CONSTRAINT "skills_workspace_id_fkey";

-- DropForeignKey
ALTER TABLE "ssh_session" DROP CONSTRAINT "ssh_session_sandbox_id_fkey";

-- DropForeignKey
ALTER TABLE "tool_approval_cards" DROP CONSTRAINT "tool_approval_cards_agent_channel_id_fkey";

-- DropForeignKey
ALTER TABLE "turn_events" DROP CONSTRAINT "turn_events_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "turn_events" DROP CONSTRAINT "turn_events_turn_id_fkey";

-- DropForeignKey
ALTER TABLE "turns" DROP CONSTRAINT "turns_conversation_id_fkey";

-- DropForeignKey
ALTER TABLE "turns" DROP CONSTRAINT "turns_user_id_fkey";

-- DropForeignKey
ALTER TABLE "user_ssh_keys" DROP CONSTRAINT "user_ssh_keys_user_id_fkey";

-- AlterTable
ALTER TABLE "agents" DROP COLUMN "effort",
DROP COLUMN "harness",
DROP COLUMN "instructions",
DROP COLUMN "kind",
DROP COLUMN "model",
DROP COLUMN "model_provider",
DROP COLUMN "sandbox_cpu_millicores_override",
DROP COLUMN "sandbox_home_gib_override",
DROP COLUMN "sandbox_memory_mib_override";

-- AlterTable
-- Platform-minted service keys (the channel approvals keys) must not outlive
-- the column that marks them: the auth middleware no longer rejects
-- kind = 'service', so once `kind` is dropped they would silently become
-- general workspace API keys. Delete them first.
DELETE FROM "api_keys" WHERE "kind" = 'service';

ALTER TABLE "api_keys" DROP COLUMN "kind";

-- AlterTable
ALTER TABLE "organizations" DROP COLUMN "byo_enabled",
DROP COLUMN "byo_legacy",
DROP COLUMN "sandbox_cpu_millicores_override",
DROP COLUMN "sandbox_home_gib_override",
DROP COLUMN "sandbox_memory_mib_override";

-- AlterTable
ALTER TABLE "workspaces" DROP COLUMN "timezone";

-- DropTable
DROP TABLE "action_approvals";

-- DropTable
DROP TABLE "agent_channel_user_tokens";

-- DropTable
DROP TABLE "agent_channels";

-- DropTable
DROP TABLE "agent_crons";

-- DropTable
DROP TABLE "agent_eval_questions";

-- DropTable
DROP TABLE "agent_eval_runs";

-- DropTable
DROP TABLE "agent_eval_schedules";

-- DropTable
DROP TABLE "agent_library_skills";

-- DropTable
DROP TABLE "agent_links";

-- DropTable
DROP TABLE "agent_memories";

-- DropTable
DROP TABLE "agent_memory_revisions";

-- DropTable
DROP TABLE "agent_reach_grants";

-- DropTable
DROP TABLE "agent_read_grants";

-- DropTable
DROP TABLE "agent_send_as_preferences";

-- DropTable
DROP TABLE "agent_sent_as_user";

-- DropTable
DROP TABLE "agent_webhooks";

-- DropTable
DROP TABLE "channel_adapters";

-- DropTable
DROP TABLE "channel_cleanups";

-- DropTable
DROP TABLE "channel_inbound_events";

-- DropTable
DROP TABLE "channel_ingested_events";

-- DropTable
DROP TABLE "channel_installations";

-- DropTable
DROP TABLE "channel_integrations";

-- DropTable
DROP TABLE "channel_sent_messages";

-- DropTable
DROP TABLE "channel_space_reconciliations";

-- DropTable
DROP TABLE "channel_thread_links";

-- DropTable
DROP TABLE "channel_turn_receipts";

-- DropTable
DROP TABLE "channel_user_links";

-- DropTable
DROP TABLE "conversation_attachments";

-- DropTable
DROP TABLE "conversations";

-- DropTable
DROP TABLE "desktop_sessions";

-- DropTable
DROP TABLE "library_skill_files";

-- DropTable
DROP TABLE "library_skills";

-- DropTable
DROP TABLE "mention_anchors";

-- DropTable
DROP TABLE "peer_tasks";

-- DropTable
DROP TABLE "process_watches";

-- DropTable
DROP TABLE "runner_replicas";

-- DropTable
DROP TABLE "runners";

-- DropTable
DROP TABLE "runtime_usage_daily";

-- DropTable
DROP TABLE "sandbox_home_growth_operations";

-- DropTable
DROP TABLE "sandbox_home_read_only_events";

-- DropTable
DROP TABLE "sandbox_ports";

-- DropTable
DROP TABLE "sandbox_processes";

-- DropTable
DROP TABLE "sandbox_runtime_intervals";

-- DropTable
DROP TABLE "sandboxes";

-- DropTable
DROP TABLE "skill_files";

-- DropTable
DROP TABLE "skill_sources";

-- DropTable
DROP TABLE "skills";

-- DropTable
DROP TABLE "ssh_cert_mint";

-- DropTable
DROP TABLE "ssh_session";

-- DropTable
DROP TABLE "tool_approval_cards";

-- DropTable
DROP TABLE "turn_events";

-- DropTable
DROP TABLE "turns";

-- DropTable
DROP TABLE "user_ssh_keys";
