import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// `@onecli/db` connects where DATABASE_URL points when it loads, so the pin
// is hoisted.
vi.hoisted(() => {
  const proofUrl = process.env.POLICY_PROOF_DATABASE_URL;
  if (proofUrl) process.env.DATABASE_URL = proofUrl;
});

import { db, type Prisma } from "@onecli/db";
import { migrationReplay } from "../testing/migration-replay.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Proof for `20261207194257_services_agent_sessions`, on REAL PostgreSQL:
 * what happens to the rows of a database that upgrades to it.
 *
 * The suite works on the database as it was the moment before
 * (`testing/migration-replay.ts`): every earlier migration, replayed into a
 * schema of its own. Each case fills that schema with old rows, runs the
 * file that ships, and reads what it left, inside a transaction that is
 * always rolled back. Nothing reaches the tables the other proof suites use.
 *
 * The cases follow the migration's own parts: the guard, agents to
 * sessions, what each session may use, rules that name an agent, personal
 * vaults, the renames, and the keys of the new tables.
 */

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = "20261207194257_services_agent_sessions";
const SCHEMA = "services_agent_sessions_proof";

type Tx = Prisma.TransactionClient;

const { build, drop, onOldShape, migrate } = migrationReplay<Tx>(
  db,
  PROOF_URL ?? "",
  MIGRATION,
  SCHEMA,
);
type Param = string | number | boolean | null;
/** A column's value: a bound parameter, or SQL written as it is. */
type Value = Param | { sql: string };
type Row = Record<string, Value>;

const NOW: Value = { sql: "CURRENT_TIMESTAMP" };
const at = (stamp: string): Value => ({ sql: `TIMESTAMP '${stamp}'` });

const insert = async (tx: Tx, table: string, row: Row) => {
  const params: Param[] = [];
  const values = Object.values(row).map((value) => {
    if (typeof value === "object" && value !== null) return value.sql;
    params.push(value);
    return `$${params.length}`;
  });
  const columns = Object.keys(row).map((column) => `"${column}"`);
  await tx.$executeRawUnsafe(
    `INSERT INTO "${table}" (${columns.join(", ")}) VALUES (${values.join(", ")})`,
    ...params,
  );
};

/** The old rows of `seed`, the migration, then `read` on what it left. */
const migrated = (read: (tx: Tx) => Promise<void>) =>
  onOldShape(async (tx) => {
    await seed(tx);
    await migrate(tx);
    await read(tx);
  });

// ── The old rows ───────────────────────────────────────────────────────────

const organization = (tx: Tx, id: string) =>
  insert(tx, "organizations", { id, name: id, slug: id, updated_at: NOW });

const person = (tx: Tx, id: string, name: string | null, email: string) =>
  insert(tx, "users", {
    id,
    name,
    email,
    external_auth_id: `auth-${id}`,
    updated_at: NOW,
  });

const profileOf = (vaultId: string) => `profile_${vaultId}`;

/** A vault as the 3.0 model has it: with its access profile. */
const vault = async (
  tx: Tx,
  id: string,
  organizationId: string,
  more: Row = {},
) => {
  await insert(tx, "vaults", {
    id,
    name: id,
    slug: id,
    organization_id: organizationId,
    updated_at: NOW,
    ...more,
  });
  await insert(tx, "access_profiles", {
    id: profileOf(id),
    organization_id: organizationId,
  });
  await insert(tx, "access_profile_vaults", {
    access_profile_id: profileOf(id),
    vault_id: id,
    organization_id: organizationId,
  });
};

interface OldAgent {
  id: string;
  vaultId: string;
  organizationId: string;
  /** The profile it is attached to. Unset: its own vault's. null: none. */
  profile?: string | null;
  more?: Row;
}

const agent = async (
  tx: Tx,
  { id, vaultId, organizationId, profile, more = {} }: OldAgent,
) => {
  await insert(tx, "agents", {
    id,
    name: `name of ${id}`,
    identifier: id,
    vault_id: vaultId,
    updated_at: NOW,
    ...more,
  });
  const attachedTo = profile === undefined ? profileOf(vaultId) : profile;
  if (attachedTo === null) return;
  await insert(tx, "access_profile_agents", {
    agent_id: id,
    access_profile_id: attachedTo,
    organization_id: organizationId,
  });
};

/** An agent's credential. `by` is a person, a managing key or a connect token. */
const credential = (
  tx: Tx,
  agentId: string,
  organizationId: string,
  via: string,
  by: string,
  more: Row = {},
) =>
  insert(tx, "agent_credentials", {
    id: `cred_${agentId}`,
    organization_id: organizationId,
    agent_id: agentId,
    token_id: `tok_${agentId}`,
    secret_hash: `hash_${agentId}`,
    created_via: via,
    created_by: by,
    ...more,
  });

/** A secret. No vault: one the organization shares. */
const secret = (
  tx: Tx,
  id: string,
  organizationId: string,
  vaultId: string | null,
  more: Row = {},
) =>
  insert(tx, "secrets", {
    id,
    name: id,
    type: "generic",
    host_pattern: "api.example.com",
    organization_id: organizationId,
    vault_id: vaultId,
    scope: vaultId === null ? "organization" : "workspace",
    updated_at: NOW,
    ...more,
  });

/** An app connection. No vault: one the organization shares. */
const app = (
  tx: Tx,
  id: string,
  organizationId: string,
  vaultId: string | null,
  provider: string,
  more: Row = {},
) =>
  insert(tx, "app_connections", {
    id,
    provider,
    organization_id: organizationId,
    vault_id: vaultId,
    scope: vaultId === null ? "organization" : "workspace",
    updated_at: NOW,
    ...more,
  });

const source = (tx: Tx, id: string, vaultId: string) =>
  insert(tx, "external_sources", {
    id,
    provider: "bitwarden",
    status: "connected",
    vault_id: vaultId,
    updated_at: NOW,
  });

/** Shares one of the organization's services with a vault, or with all (null). */
const share = (
  tx: Tx,
  column: "secret_id" | "app_connection_id",
  serviceId: string,
  organizationId: string,
  vaultId: string | null,
) =>
  insert(tx, "item_vault_links", {
    id: `link_${serviceId}_${vaultId ?? "all"}`,
    organization_id: organizationId,
    item_scope: "organization",
    [column]: serviceId,
    vault_id: vaultId,
  });

interface OldRule {
  id: string;
  /** A vault's rule. Unset: its organization's. */
  vaultId?: string;
  organizationId?: string;
  generation: number;
  status?: string;
  action?: string;
  enabled?: boolean;
  /** Where the rule came from. Unset: "custom", a rule a person wrote. */
  source?: string;
  identities: Row[];
  targets: Row[];
}

const rule = async (tx: Tx, old: OldRule) => {
  await insert(tx, "policy_rules", {
    id: old.id,
    name: old.id,
    scope: old.vaultId === undefined ? "organization" : "workspace",
    vault_id: old.vaultId ?? null,
    organization_id:
      old.vaultId === undefined ? (old.organizationId ?? null) : null,
    status: old.status ?? "published",
    generation: old.generation,
    action: old.action ?? "allow",
    enabled: old.enabled ?? true,
    source: old.source ?? "custom",
    priority: 1,
    updated_at: NOW,
  });
  for (const [n, identity] of old.identities.entries()) {
    await insert(tx, "policy_rule_identities", {
      id: `${old.id}_who_${n}`,
      rule_id: old.id,
      ...identity,
    });
  }
  for (const [n, target] of old.targets.entries()) {
    await insert(tx, "policy_rule_targets", {
      id: `${old.id}_what_${n}`,
      rule_id: old.id,
      ...target,
    });
  }
};

const theSecret = (id: string): Row => ({ kind: "secret", secret_id: id });
const theVaultProfile = (vaultId: string): Row => ({
  access_profile_id: profileOf(vaultId),
});

/**
 * Two organizations. `org_a` has the vault `v_team` with every kind of old
 * agent and service, the small vault `v_side`, and six personal vaults.
 * `org_b` is there to be kept apart.
 */
const seed = async (tx: Tx) => {
  await organization(tx, "org_a");
  await organization(tx, "org_b");

  await person(tx, "u_dana", "Dana Levi", "dana@example.com");
  await person(tx, "u_gil", "Gil", "gil@example.com");
  await person(tx, "u_dana2", "dana cohen", "dana2@example.com");
  await person(tx, "u_sam", "  Sam K", "sam@example.com");
  await person(tx, "u_lee", null, "lee.r@example.com");
  await person(tx, "u_blank", "   ", "blank@example.com");
  await person(tx, "u_other", "Other Org", "other@example.org");
  // Left organization A (a member of B only), and suspended in A.
  await person(tx, "u_left", "Left", "left@example.com");
  await person(tx, "u_suspended", "Suspended", "suspended@example.com");
  // Names the first-vault rule has to read: an email address as the name,
  // a tab between the words, one long word, and nothing before the `@`.
  await person(tx, "u_mail", "pat@corp.example", "pat.x@example.com");
  await person(tx, "u_tab", "\tKim\tLong", "kim@example.com");
  await person(tx, "u_long", "N".repeat(60), "long@example.com");
  await person(tx, "u_at", "@", "@example.com");

  for (const [organizationId, userId, status] of [
    ["org_a", "u_dana", "active"],
    ["org_a", "u_gil", "active"],
    ["org_a", "u_dana2", "active"],
    ["org_a", "u_sam", "active"],
    ["org_a", "u_lee", "active"],
    ["org_a", "u_blank", "active"],
    ["org_a", "u_suspended", "suspended"],
    ["org_b", "u_other", "active"],
    ["org_b", "u_left", "active"],
  ] as const) {
    await insert(tx, "organization_members", {
      organization_id: organizationId,
      user_id: userId,
      user_email: `${userId}@example.com`,
      role: "member",
      status,
    });
  }

  for (const [id, organizationId, userId, more] of [
    ["key_dana", "org_a", "u_dana", {}],
    ["key_other", "org_b", "u_other", {}],
    [
      "key_revoked",
      "org_a",
      "u_dana",
      { revoked_at: at("2026-11-20 00:00:00") },
    ],
    [
      "key_ending",
      "org_a",
      "u_dana",
      { expires_at: at("2027-06-01 00:00:00") },
    ],
    ["key_ended", "org_a", "u_dana", { expires_at: at("2020-06-01 00:00:00") }],
  ] as const) {
    await insert(tx, "managing_keys", {
      id,
      organization_id: organizationId,
      user_id: userId,
      secret_hash: `hash_${id}`,
      name: id,
      created_via: "dashboard",
      ...more,
    });
  }

  await vault(tx, "v_team", "org_a");
  await vault(tx, "v_side", "org_a");
  await vault(tx, "v_other", "org_b");

  // One token a key made, one a person made. A vault holds one lasting
  // token at a time, so the second is a one-use token.
  await insert(tx, "connect_tokens", {
    id: "ct_key",
    organization_id: "org_a",
    vault_id: "v_team",
    token_id: "cttok_key",
    secret_hash: "hash_ct_key",
    created_by_user_id: "u_dana",
    created_by_key_id: "key_dana",
  });
  await insert(tx, "connect_tokens", {
    id: "ct_person",
    organization_id: "org_a",
    vault_id: "v_team",
    token_id: "cttok_person",
    secret_hash: "hash_ct_person",
    created_by_user_id: "u_dana",
    single_use: true,
  });
  await insert(tx, "connect_tokens", {
    id: "ct_other",
    organization_id: "org_b",
    vault_id: "v_other",
    token_id: "cttok_other",
    secret_hash: "hash_ct_other",
    created_by_user_id: "u_other",
  });
  // A token that names a key of another organization as its maker.
  await insert(tx, "connect_tokens", {
    id: "ct_foreign_key",
    organization_id: "org_a",
    vault_id: "v_team",
    token_id: "cttok_foreign_key",
    secret_hash: "hash_ct_foreign_key",
    created_by_user_id: "u_dana",
    created_by_key_id: "key_other",
    single_use: true,
  });
  // A token made by a key that was revoked since.
  await insert(tx, "connect_tokens", {
    id: "ct_revoked_key",
    organization_id: "org_a",
    vault_id: "v_team",
    token_id: "cttok_revoked_key",
    secret_hash: "hash_ct_revoked_key",
    created_by_user_id: "u_dana",
    created_by_key_id: "key_revoked",
    single_use: true,
  });

  // ── Agents that work today ──
  const team = { vaultId: "v_team", organizationId: "org_a" };
  await agent(tx, {
    id: "a_live",
    ...team,
    more: {
      runtime: "claude-code",
      provider: "anthropic",
      kind: "coding",
      created_at: at("2026-11-01 09:00:00"),
    },
  });
  // An older credential, stopped. The one that works is the one moved.
  await credential(tx, "a_live", "org_a", "key", "key_dana", {
    id: "cred_a_live_old",
    token_id: "tok_a_live_old",
    secret_hash: "hash_a_live_old",
    revoked_at: at("2026-11-02 00:00:00"),
    created_at: at("2026-11-01 09:00:00"),
  });
  await credential(tx, "a_live", "org_a", "session", "u_dana", {
    expires_at: at("2030-01-01 00:00:00"),
    last_used_at: at("2026-12-01 10:00:00"),
    created_at: at("2026-11-03 09:00:00"),
  });
  await agent(tx, { id: "a_key", ...team });
  await credential(tx, "a_key", "org_a", "key", "key_dana");
  await agent(tx, { id: "a_signup", ...team });
  await credential(tx, "a_signup", "org_a", "signup", "u_dana");
  await agent(tx, { id: "a_connect_key", ...team });
  await credential(tx, "a_connect_key", "org_a", "connect", "cttok_key");
  await agent(tx, { id: "a_connect_person", ...team });
  await credential(tx, "a_connect_person", "org_a", "connect", "cttok_person");
  await agent(tx, { id: "a_connect_foreign_key", ...team });
  await credential(
    tx,
    "a_connect_foreign_key",
    "org_a",
    "connect",
    "cttok_foreign_key",
  );
  // Its end has passed. It is moved as it is: the end still says so.
  await agent(tx, { id: "a_expired", ...team });
  await credential(tx, "a_expired", "org_a", "session", "u_dana", {
    expires_at: at("2020-01-01 00:00:00"),
  });
  // A row that should not exist: an agent that also holds a person's short
  // credential, and a newer one. Its own credential is the one read.
  await agent(tx, { id: "a_two_kinds", ...team });
  await credential(tx, "a_two_kinds", "org_a", "session", "u_dana", {
    created_at: at("2026-11-01 00:00:00"),
  });
  await credential(tx, "a_two_kinds", "org_a", "vault_session", "key_dana", {
    id: "cred_a_two_kinds_person",
    token_id: "tok_a_two_kinds_person",
    secret_hash: "hash_a_two_kinds_person",
    created_at: at("2026-11-10 00:00:00"),
  });
  // Its maker is suspended, not gone: the session stops and is not ended.
  await agent(tx, { id: "a_suspended", ...team });
  await credential(tx, "a_suspended", "org_a", "session", "u_suspended");
  // Made by a key that has an end: the session's end is never later.
  await agent(tx, { id: "a_key_ending", ...team });
  await credential(tx, "a_key_ending", "org_a", "key", "key_ending");
  await agent(tx, { id: "a_key_ending_sooner", ...team });
  await credential(tx, "a_key_ending_sooner", "org_a", "key", "key_ending", {
    expires_at: at("2027-01-01 00:00:00"),
  });
  await agent(tx, { id: "a_key_ended", ...team });
  await credential(tx, "a_key_ended", "org_a", "key", "key_ended", {
    expires_at: at("2030-01-01 00:00:00"),
  });

  // ── Agents that cannot work today ──
  await agent(tx, { id: "a_revoked", ...team });
  await credential(tx, "a_revoked", "org_a", "session", "u_dana", {
    revoked_at: at("2026-11-05 00:00:00"),
    expires_at: at("2030-01-01 00:00:00"),
  });
  await agent(tx, { id: "a_no_maker", ...team });
  await credential(tx, "a_no_maker", "org_a", "session", "u_gone");
  await agent(tx, { id: "a_unattached", ...team, profile: null });
  await credential(tx, "a_unattached", "org_a", "session", "u_dana");
  await agent(tx, {
    id: "a_wrong_profile",
    ...team,
    profile: profileOf("v_side"),
  });
  await credential(tx, "a_wrong_profile", "org_a", "session", "u_dana");
  await agent(tx, { id: "a_no_credential", ...team });
  // ── Agents that worked until this release, and end with it ──
  // The key that made it, or made its connect token, was revoked.
  await agent(tx, { id: "a_key_revoked", ...team });
  await credential(tx, "a_key_revoked", "org_a", "key", "key_revoked");
  await agent(tx, { id: "a_connect_revoked_key", ...team });
  await credential(
    tx,
    "a_connect_revoked_key",
    "org_a",
    "connect",
    "cttok_revoked_key",
  );
  // Its maker left the organization (and is a member of another).
  await agent(tx, { id: "a_left", ...team });
  await credential(tx, "a_left", "org_a", "session", "u_left");
  // A credential row that says another organization, a key of another
  // organization and a connect token of another organization: none is read
  // as this vault's.
  await agent(tx, { id: "a_foreign_credential", ...team });
  await credential(tx, "a_foreign_credential", "org_b", "session", "u_dana");
  await agent(tx, { id: "a_foreign_key", ...team });
  await credential(tx, "a_foreign_key", "org_a", "key", "key_other");
  await agent(tx, { id: "a_foreign_connect", ...team });
  await credential(tx, "a_foreign_connect", "org_a", "connect", "cttok_other");

  // A person's own use of the vault through their key. Not an agent.
  await agent(tx, {
    id: "a_person",
    ...team,
    profile: null,
    more: { managing_key_id: "key_dana" },
  });
  await credential(tx, "a_person", "org_a", "vault_session", "key_dana");

  await agent(tx, { id: "a_side", vaultId: "v_side", organizationId: "org_a" });
  await credential(tx, "a_side", "org_a", "session", "u_dana");
  await agent(tx, {
    id: "a_other",
    vaultId: "v_other",
    organizationId: "org_b",
  });
  await credential(tx, "a_other", "org_b", "session", "u_other");

  // ── The team vault's own keys and apps ──
  for (const id of [
    "s_named",
    "s_unnamed",
    "s_old_generation",
    "s_draft",
    "s_blocked",
    "s_rule_off",
    "s_other_profile",
    "s_person",
    "s_agent_rule",
  ]) {
    await secret(tx, id, "org_a", "v_team");
  }
  await secret(tx, "s_deleted", "org_a", "v_team", { deleted_at: NOW });
  await app(tx, "c_named", "org_a", "v_team", "notion");
  await app(tx, "c_github", "org_a", "v_team", "github");
  await app(tx, "c_github_deleted", "org_a", "v_team", "github", {
    deleted_at: NOW,
  });
  await app(tx, "c_slack", "org_a", "v_team", "slack");
  await source(tx, "src_team", "v_team");

  await secret(tx, "s_side_1", "org_a", "v_side");
  await secret(tx, "s_side_2", "org_a", "v_side");
  await source(tx, "src_side", "v_side");

  await secret(tx, "s_b_named", "org_b", "v_other");

  // ── The team vault's rules. Its newest published generation is 2. ──
  const teamRule = { vaultId: "v_team", generation: 2 };
  const team_ = [theVaultProfile("v_team")];
  await rule(tx, {
    id: "r_allow",
    ...teamRule,
    identities: team_,
    targets: [
      theSecret("s_named"),
      theSecret("s_deleted"),
      { kind: "connection", app_connection_id: "c_named" },
      // Every GitHub connection the vault holds itself.
      {
        kind: "app",
        app_provider: "github",
        app_connection_scope: "workspace",
      },
    ],
  });
  await rule(tx, {
    id: "r_old_generation",
    vaultId: "v_team",
    generation: 1,
    identities: team_,
    targets: [theSecret("s_old_generation")],
  });
  // A draft beside the published rules, and a draft of a generation that
  // was never published: neither is read, and the second does not move
  // "newest".
  await rule(tx, {
    id: "r_draft",
    ...teamRule,
    status: "draft",
    identities: team_,
    targets: [theSecret("s_draft")],
  });
  await rule(tx, {
    id: "r_draft_newer",
    vaultId: "v_team",
    generation: 3,
    status: "draft",
    identities: team_,
    targets: [theSecret("s_draft")],
  });
  await rule(tx, {
    id: "r_block",
    ...teamRule,
    action: "block",
    identities: team_,
    targets: [theSecret("s_blocked")],
  });
  await rule(tx, {
    id: "r_off",
    ...teamRule,
    enabled: false,
    identities: team_,
    targets: [theSecret("s_rule_off")],
  });
  await rule(tx, {
    id: "r_other_profile",
    ...teamRule,
    identities: [theVaultProfile("v_side")],
    targets: [theSecret("s_other_profile")],
  });
  // The gateway matches a person against the vault's own people. The
  // migration lists the service and leaves that match to the rule.
  await rule(tx, {
    id: "r_person",
    ...teamRule,
    identities: [{ user_id: "u_gil" }],
    targets: [theSecret("s_person")],
  });

  // ── Rules that name an agent ──
  await rule(tx, {
    id: "r_agent_only",
    ...teamRule,
    identities: [{ agent_id: "a_live" }],
    targets: [theSecret("s_agent_rule")],
  });
  await rule(tx, {
    id: "r_agent_block",
    ...teamRule,
    action: "block",
    identities: [{ agent_id: "a_revoked" }, { agent_id: "a_key" }],
    targets: [theSecret("s_unnamed")],
  });
  await rule(tx, {
    id: "r_agent_and_person",
    ...teamRule,
    action: "block",
    identities: [{ agent_id: "a_live" }, { user_id: "u_gil" }],
    targets: [{ kind: "network", host_pattern: "blocked.example.com" }],
  });

  // ── The organization's rules. Its newest published generation is 5. ──
  await rule(tx, {
    id: "r_org_side_keys",
    organizationId: "org_a",
    generation: 5,
    identities: [theVaultProfile("v_side")],
    // Every key a vault holds itself.
    targets: [{ kind: "secret", secret_scope: "workspace" }],
  });
  await rule(tx, {
    id: "r_org_old",
    organizationId: "org_a",
    generation: 4,
    identities: team_,
    targets: [
      { kind: "app", app_provider: "slack", app_connection_scope: "workspace" },
    ],
  });
  await rule(tx, {
    id: "r_b",
    vaultId: "v_other",
    generation: 1,
    identities: [theVaultProfile("v_other")],
    targets: [theSecret("s_b_named")],
  });

  // ── What the organization shares ──
  for (const id of [
    "s_shared_team",
    "s_shared_all",
    "s_shared_side",
    "s_shared_unlinked",
  ]) {
    await secret(tx, id, "org_a", null);
  }
  await secret(tx, "s_shared_deleted", "org_a", null, { deleted_at: NOW });
  await app(tx, "c_shared_team", "org_a", null, "linear");
  await secret(tx, "s_b_shared_all", "org_b", null);
  await share(tx, "secret_id", "s_shared_team", "org_a", "v_team");
  await share(tx, "secret_id", "s_shared_all", "org_a", null);
  await share(tx, "secret_id", "s_shared_side", "org_a", "v_side");
  await share(tx, "secret_id", "s_shared_deleted", "org_a", null);
  await share(tx, "app_connection_id", "c_shared_team", "org_a", "v_team");
  await share(tx, "secret_id", "s_b_shared_all", "org_b", null);

  // ── Personal vaults ──
  const personal = (userId: string, created: string, more: Row = {}): Row => ({
    name: "Personal",
    personal_user_id: userId,
    created_at: at(created),
    ...more,
  });
  await vault(tx, "v_p_dana", "org_a", personal("u_dana", "2026-01-01"));
  // The same first name, in other letters: the later vault gets a number.
  await vault(tx, "v_p_dana2", "org_a", personal("u_dana2", "2026-02-01"));
  // An ordinary vault already has this person's name.
  await vault(tx, "v_sams", "org_a", { name: "sam's VAULT" });
  await vault(tx, "v_p_sam", "org_a", personal("u_sam", "2026-03-01"));
  await insert(tx, "vault_access", {
    id: "va_sam",
    vault_id: "v_p_sam",
    user_id: "u_sam",
    role: "member",
    updated_at: NOW,
  });
  // No name at all, and a name of spaces: the start of the email.
  await vault(
    tx,
    "v_p_lee",
    "org_a",
    personal("u_lee", "2026-04-01", {
      created_by_user_id: "u_gil",
      created_by_user_email: "gil@example.com",
    }),
  );
  await vault(tx, "v_p_blank", "org_a", personal("u_blank", "2026-05-01"));
  await vault(tx, "v_p_mail", "org_a", personal("u_mail", "2026-05-02"));
  await vault(tx, "v_p_tab", "org_a", personal("u_tab", "2026-05-03"));
  await vault(tx, "v_p_long", "org_a", personal("u_long", "2026-05-04"));
  await vault(tx, "v_p_at", "org_a", personal("u_at", "2026-05-05"));
  // The same person in another organization: no clash across organizations.
  await vault(tx, "v_p_dana_b", "org_b", personal("u_dana", "2026-06-01"));

  // ── Rows of the tables and columns that are renamed ──
  await insert(tx, "agent_signups", {
    id: "signup_1",
    user_code_hash: "hash_user_code",
    poll_token_hash: "hash_poll_token",
    runtime: "claude-code",
    status: "approved",
    organization_id: "org_a",
    vault_id: "v_team",
    agent_id: "a_signup",
    expires_at: at("2030-01-01 00:00:00"),
  });
  await insert(tx, "signup_throttles", {
    key: "person:u_gil",
    window_start: at("2026-12-01 00:00:00"),
    count: 3,
  });
  await insert(tx, "item_versions", {
    id: "version_1",
    organization_id: "org_a",
    secret_id: "s_named",
    version: 1,
    config: { sql: `'{}'::jsonb` },
  });
  await insert(tx, "request_logs", {
    id: "log_1",
    vault_id: "v_team",
    agent_id: "a_live",
    method: "GET",
    host: "api.example.com",
    path: "/",
    provider: "generic",
    status: 200,
    latency_ms: 12,
    injection_count: 1,
    credential_id: "cred_a_live",
    item_ids: { sql: `ARRAY['s_named']` },
  });
  await insert(tx, "credit_usage", {
    id: "usage_1",
    organization_id: "org_a",
    vault_id: "v_team",
    agent_id: "a_live",
    period_start: at("2026-12-01 00:00:00"),
    count: 3,
    updated_at: NOW,
  });
  await insert(tx, "credit_events", {
    id: "event_1",
    organization_id: "org_a",
    vault_id: "v_team",
    agent_id: "a_live",
    period_start: at("2026-12-01 00:00:00"),
  });
  const audit = { user_id: "u_dana", user_email: "dana@example.com" };
  await insert(tx, "audit_logs", {
    id: "audit_person",
    ...audit,
    action: "create",
    service: "agent",
    status: "success",
  });
  await insert(tx, "audit_logs", {
    id: "audit_platform",
    ...audit,
    action: "update",
    service: "secret",
    status: "success",
    actor_kind: "service",
    service_actor: "retention-job",
  });

  // ── Sandboxes ──
  for (const [id, agentId] of [
    ["sandbox_agent", "a_live"],
    ["sandbox_person", "a_person"],
    ["sandbox_none", null],
  ] as const) {
    await insert(tx, "demo_sandboxes", {
      id,
      organization_id: "org_a",
      user_id: "u_dana",
      vault_id: "v_team",
      agent_id: agentId,
      agent_name: id,
      state: "running",
      ends_at: at("2030-01-01 00:00:00"),
      updated_at: NOW,
    });
  }
};

// ── Reading what the migration left ────────────────────────────────────────

interface Session {
  id: string;
  organizationId: string;
  vaultId: string;
  tokenId: string;
  secretHash: string;
  startedBy: string | null;
  via: string;
  keyId: string | null;
  expiresAt: string | null;
  ended: boolean;
}

const sessions = async (tx: Tx): Promise<Map<string, Session>> => {
  const rows = await tx.$queryRawUnsafe<Session[]>(
    `SELECT "id", "organization_id" AS "organizationId", "vault_id" AS "vaultId",
            "token_id" AS "tokenId", "secret_hash" AS "secretHash",
            "started_by_user_id" AS "startedBy", "started_via" AS "via",
            "started_by_key_id" AS "keyId", "expires_at"::text AS "expiresAt",
            ("ended_at" IS NOT NULL) AS "ended"
       FROM "agent_sessions"`,
  );
  return new Map(rows.map((row) => [row.id, row]));
};

/** What each session may use, as `secret <id>`, `app <id>` or `source <id>`. */
const access = async (tx: Tx): Promise<Record<string, string[]>> => {
  const rows = await tx.$queryRawUnsafe<{ session: string; target: string }[]>(
    `SELECT "session_id" AS "session",
            COALESCE('secret ' || "secret_id", 'app ' || "app_connection_id",
                     'source ' || "external_source_id") AS "target"
       FROM "agent_session_access"
      ORDER BY 1, 2`,
  );
  const bySession: Record<string, string[]> = {};
  for (const row of rows) (bySession[row.session] ??= []).push(row.target);
  return bySession;
};

const ids = async (tx: Tx, table: string): Promise<string[]> =>
  (
    await tx.$queryRawUnsafe<{ id: string }[]>(
      `SELECT "id" FROM "${table}" ORDER BY "id"`,
    )
  ).map((row) => row.id);

/** The names among `wanted` that the proof schema still has as tables. */
const tablesAmong = async (tx: Tx, wanted: string[]): Promise<string[]> =>
  (
    await tx.$queryRawUnsafe<{ name: string }[]>(
      `SELECT table_name::text AS "name" FROM information_schema.tables
        WHERE table_schema = $1
          AND table_name IN (${wanted.map((name) => `'${name}'`).join(", ")})
        ORDER BY 1`,
      SCHEMA,
    )
  ).map((row) => row.name);

const columnsOf = async (tx: Tx, table: string): Promise<string[]> =>
  (
    await tx.$queryRawUnsafe<{ name: string }[]>(
      `SELECT column_name::text AS "name" FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2`,
      SCHEMA,
      table,
    )
  ).map((row) => row.name);

const WORKING = [
  "a_live",
  "a_key",
  "a_signup",
  "a_connect_key",
  "a_connect_person",
  "a_connect_foreign_key",
  "a_expired",
  "a_two_kinds",
  "a_suspended",
  "a_key_ending",
  "a_key_ending_sooner",
  "a_key_ended",
  "a_side",
  "a_other",
];
const ENDED = [
  "a_revoked",
  "a_no_maker",
  "a_unattached",
  "a_wrong_profile",
  "a_no_credential",
  "a_key_revoked",
  "a_connect_revoked_key",
  "a_left",
  "a_foreign_credential",
  "a_foreign_key",
  "a_foreign_connect",
];

beforeAll(async () => {
  if (PROOF_URL) await build();
}, 180_000);

afterAll(async () => {
  if (PROOF_URL) await drop();
});

describe.skipIf(!PROOF_URL)(
  "services_agent_sessions migration",
  { timeout: 60_000 },
  () => {
    it("starts from the database as it was: agents, and no sessions", async () => {
      await onOldShape(async (tx) => {
        expect(
          await tablesAmong(tx, ["agents", "agent_sessions", "item_versions"]),
        ).toEqual(["agents", "item_versions"]);
      });
    });

    it("refuses a database where a vault was never given an access profile", async () => {
      const run = onOldShape(async (tx) => {
        await seed(tx);
        await insert(tx, "vaults", {
          id: "v_never_moved",
          name: "Old",
          slug: "old",
          organization_id: "org_a",
          updated_at: NOW,
        });
        await migrate(tx);
      });

      await expect(run).rejects.toThrow(/1 vault\(s\) have no access profile/);
    });

    it.each([
      ["a person", { user_id: "u_gil" }],
      ["a vault", theVaultProfile("v_team")],
    ] as const)(
      "refuses a database where a grant rule names %s",
      async (_who, identity) => {
        const run = onOldShape(async (tx) => {
          await seed(tx);
          // With its agent beside it: the other name alone makes it live.
          await rule(tx, {
            id: "g_odd",
            vaultId: "v_team",
            generation: 2,
            source: "grant",
            identities: [{ agent_id: "a_live" }, { ...identity }],
            targets: [theSecret("s_person")],
          });
          await migrate(tx);
        });

        await expect(run).rejects.toThrow(
          /1 grant rule\(s\) name a person, a group or a vault/,
        );
      },
    );

    describe("agents become sessions", () => {
      it("makes one session per agent, with the agent's id, and none for a person's own use", async () => {
        await migrated(async (tx) => {
          expect(await ids(tx, "agent_sessions")).toEqual(
            [...WORKING, ...ENDED].sort(),
          );
        });
      });

      it("keeps a working agent's token, end, vault and what it said of itself", async () => {
        await migrated(async (tx) => {
          const rows = await tx.$queryRawUnsafe<Record<string, unknown>[]>(
            `SELECT "organization_id", "vault_id", "name", "token_id", "secret_hash",
                    "kind", "provider", "runtime", "started_by_user_id",
                    "expires_at"::text AS "expires_at", "ended_at",
                    "last_used_at"::text AS "last_used_at",
                    "created_at"::text AS "created_at"
               FROM "agent_sessions" WHERE "id" = 'a_live'`,
          );

          expect(rows).toEqual([
            {
              organization_id: "org_a",
              vault_id: "v_team",
              name: "name of a_live",
              // The credential that works, not the older stopped one.
              token_id: "tok_a_live",
              secret_hash: "hash_a_live",
              kind: "coding",
              provider: "anthropic",
              runtime: "claude-code",
              started_by_user_id: "u_dana",
              expires_at: "2030-01-01 00:00:00",
              ended_at: null,
              last_used_at: "2026-12-01 10:00:00",
              created_at: "2026-11-01 09:00:00",
            },
          ]);
        });
      });

      it("keeps every working agent's token and leaves it not ended", async () => {
        await migrated(async (tx) => {
          const all = await sessions(tx);

          for (const id of WORKING) {
            expect(all.get(id), id).toMatchObject({
              tokenId: `tok_${id}`,
              secretHash: `hash_${id}`,
              ended: false,
            });
          }
          // Out of time already, and still so.
          expect(all.get("a_expired")?.expiresAt).toBe("2020-01-01 00:00:00");
          expect(all.get("a_key")?.expiresAt).toBeNull();
        });
      });

      it("never gives a session an end later than its key's", async () => {
        await migrated(async (tx) => {
          const all = await sessions(tx);

          // No end of its own: the key's.
          expect(all.get("a_key_ending")?.expiresAt).toBe(
            "2027-06-01 00:00:00",
          );
          // Its own end comes first: its own.
          expect(all.get("a_key_ending_sooner")?.expiresAt).toBe(
            "2027-01-01 00:00:00",
          );
          // The key's end has passed: out of time, with the day it was.
          expect(all.get("a_key_ended")?.expiresAt).toBe("2020-06-01 00:00:00");
        });
      });

      it("ends an agent whose key was revoked or whose maker left, and keeps a suspended member's", async () => {
        await migrated(async (tx) => {
          const all = await sessions(tx);

          for (const id of [
            "a_key_revoked",
            "a_connect_revoked_key",
            "a_left",
          ]) {
            expect(all.get(id), id).toMatchObject({
              tokenId: `ended_${id}`,
              ended: true,
            });
          }
          expect(all.get("a_suspended")).toMatchObject({
            tokenId: "tok_a_suspended",
            ended: false,
          });
        });
      });

      it("ends an agent that could not work, and does not copy its token", async () => {
        await migrated(async (tx) => {
          const all = await sessions(tx);

          for (const id of ENDED) {
            expect(all.get(id), id).toMatchObject({
              organizationId: "org_a",
              vaultId: "v_team",
              tokenId: `ended_${id}`,
              secretHash: `ended_${id}`,
              expiresAt: null,
              ended: true,
            });
          }
          // No old token or hash of theirs is anywhere in the table.
          const copied = await tx.$queryRawUnsafe<{ id: string }[]>(
            `SELECT "id" FROM "agent_sessions"
              WHERE "ended_at" IS NOT NULL
                AND ("token_id" LIKE 'tok\\_%' OR "secret_hash" LIKE 'hash\\_%')`,
          );
          expect(copied).toEqual([]);
        });
      });

      it("records who started it from how the agent was connected", async () => {
        await migrated(async (tx) => {
          const all = await sessions(tx);
          const started = (id: string) => {
            const row = all.get(id);
            return [row?.via, row?.startedBy, row?.keyId];
          };

          expect(started("a_live")).toEqual(["dashboard", "u_dana", null]);
          expect(started("a_signup")).toEqual(["request", "u_dana", null]);
          expect(started("a_key")).toEqual(["key", "u_dana", "key_dana"]);
          // A connect token: its maker started the session.
          expect(started("a_connect_key")).toEqual([
            "key",
            "u_dana",
            "key_dana",
          ]);
          expect(started("a_connect_person")).toEqual([
            "dashboard",
            "u_dana",
            null,
          ]);
          // The token's maker is read. The key it names is another
          // organization's, so it is not.
          expect(started("a_connect_foreign_key")).toEqual([
            "dashboard",
            "u_dana",
            null,
          ]);
          expect(started("a_other")).toEqual(["dashboard", "u_other", null]);

          // Ended ones keep what can be read of their maker.
          expect(started("a_revoked")).toEqual(["dashboard", "u_dana", null]);
          expect(started("a_key_revoked")).toEqual([
            "key",
            "u_dana",
            "key_revoked",
          ]);
          expect(started("a_connect_revoked_key")).toEqual([
            "key",
            "u_dana",
            "key_revoked",
          ]);
          expect(started("a_left")).toEqual(["dashboard", "u_left", null]);
          expect(started("a_no_maker")).toEqual(["dashboard", null, null]);
          expect(started("a_no_credential")).toEqual(["dashboard", null, null]);
          // Another organization's key or connect token is not read as
          // this one's, and its id is not kept.
          expect(started("a_foreign_key")).toEqual(["key", null, null]);
          expect(started("a_foreign_connect")).toEqual([
            "dashboard",
            null,
            null,
          ]);
        });
      });
    });

    describe("what a session may use", () => {
      const TEAM = [
        "app c_github",
        "app c_named",
        "app c_shared_team",
        "secret s_named",
        "secret s_person",
        "secret s_shared_all",
        "secret s_shared_team",
        "source src_team",
      ];

      it("is what its vault's newest published allow rules hand the vault, what is shared with it, and its password managers", async () => {
        await migrated(async (tx) => {
          const all = await access(tx);

          expect(all.a_live).toEqual(TEAM);
        });
      });

      it("is the same for every working session of a vault, the one out of time included", async () => {
        await migrated(async (tx) => {
          const all = await access(tx);

          for (const id of [
            "a_key",
            "a_signup",
            "a_connect_key",
            "a_connect_person",
            "a_connect_foreign_key",
            "a_expired",
            "a_two_kinds",
            "a_suspended",
            "a_key_ending",
            "a_key_ending_sooner",
            "a_key_ended",
          ]) {
            expect(all[id], id).toEqual(TEAM);
          }
        });
      });

      it("reads an organization's rule for the vault it names only", async () => {
        await migrated(async (tx) => {
          const all = await access(tx);

          // "Every key a vault holds itself", for the side vault's profile.
          expect(all.a_side).toEqual([
            "secret s_shared_all",
            "secret s_shared_side",
            "secret s_side_1",
            "secret s_side_2",
            "source src_side",
          ]);
          expect(all.a_live).not.toContain("secret s_unnamed");
        });
      });

      it("keeps organizations apart", async () => {
        await migrated(async (tx) => {
          const all = await access(tx);

          expect(all.a_other).toEqual([
            "secret s_b_named",
            "secret s_b_shared_all",
          ]);
          const crossed = await tx.$queryRawUnsafe<{ id: string }[]>(
            `SELECT a."id"
               FROM "agent_session_access" a
               JOIN "agent_sessions" s ON s."id" = a."session_id"
               LEFT JOIN "secrets" sec ON sec."id" = a."secret_id"
               LEFT JOIN "app_connections" conn ON conn."id" = a."app_connection_id"
               LEFT JOIN "external_sources" src ON src."id" = a."external_source_id"
               LEFT JOIN "vaults" v ON v."id" = src."vault_id"
              WHERE a."organization_id" <> s."organization_id"
                 OR COALESCE(sec."organization_id", conn."organization_id",
                             v."organization_id") <> s."organization_id"`,
          );
          expect(crossed).toEqual([]);
        });
      });

      it("gives an ended session nothing", async () => {
        await migrated(async (tx) => {
          const all = await access(tx);

          expect(Object.keys(all).sort()).toEqual([...WORKING].sort());
        });
      });
    });

    describe("rules that name an agent", () => {
      it("deletes a rule that names only agents, and takes the agent out of a mixed one", async () => {
        await migrated(async (tx) => {
          const rules = await ids(tx, "policy_rules");

          // Left as they were, they would have read as "everyone".
          expect(rules).not.toContain("r_agent_only");
          expect(rules).not.toContain("r_agent_block");
          expect(rules).toHaveLength(12);
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "user_id" FROM "policy_rule_identities"
                WHERE "rule_id" = 'r_agent_and_person'`,
            ),
          ).toEqual([{ user_id: "u_gil" }]);
          // Their targets went with them.
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "id" FROM "policy_rule_targets"
                WHERE "rule_id" IN ('r_agent_only', 'r_agent_block')`,
            ),
          ).toEqual([]);
        });
      });

      it("deletes every grant rule, the one that names nobody included, and no other rule", async () => {
        await onOldShape(async (tx) => {
          await seed(tx);
          // One agent's rule, switched off by the 3.0 move.
          await rule(tx, {
            id: "g_one_agent",
            vaultId: "v_team",
            generation: 2,
            source: "grant",
            enabled: false,
            identities: [{ agent_id: "a_live" }],
            targets: [theSecret("s_person")],
          });
          // Its agent was deleted without it. It reads as "everyone".
          await rule(tx, {
            id: "g_nobody",
            vaultId: "v_team",
            generation: 2,
            source: "grant",
            identities: [],
            targets: [theSecret("s_person")],
          });
          // A person's rule for everyone names nobody too, and stays.
          await rule(tx, {
            id: "c_everyone",
            vaultId: "v_team",
            generation: 2,
            action: "block",
            identities: [],
            targets: [theSecret("s_person")],
          });
          const before = await ids(tx, "policy_rules");
          await migrate(tx);

          const after = await ids(tx, "policy_rules");
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "id" FROM "policy_rules" WHERE "source" = 'grant'`,
            ),
          ).toEqual([]);
          expect(after).toContain("c_everyone");
          // The three it adds, less the two grants: one more than the seed
          // alone leaves, and nothing else went.
          expect(before.filter((id) => !after.includes(id)).sort()).toEqual(
            ["g_nobody", "g_one_agent", "r_agent_block", "r_agent_only"].sort(),
          );
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "id" FROM "policy_rule_targets"
                WHERE "rule_id" IN ('g_nobody', 'g_one_agent')`,
            ),
          ).toEqual([]);
        });
      });

      it("leaves no rule without someone named, and no agent column", async () => {
        await migrated(async (tx) => {
          expect(
            await tx.$queryRawUnsafe(
              `SELECT r."id" FROM "policy_rules" r
                WHERE NOT EXISTS (SELECT 1 FROM "policy_rule_identities" i
                                   WHERE i."rule_id" = r."id")`,
            ),
          ).toEqual([]);
          expect(await columnsOf(tx, "policy_rule_identities")).not.toContain(
            "agent_id",
          );
          expect(
            await tx.$queryRawUnsafe(
              `SELECT pg_get_constraintdef(c.oid) AS "def"
                 FROM pg_constraint c
                WHERE c.conname = 'policy_rule_identities_one_principal'
                  AND c.connamespace = $1::regnamespace`,
              SCHEMA,
            ),
          ).toEqual([
            {
              def: "CHECK ((num_nonnulls(user_id, group_id, access_profile_id) = 1))",
            },
          ]);
        });
      });
    });

    describe("personal vaults", () => {
      it("names each after its person, with a number when the name is taken", async () => {
        await migrated(async (tx) => {
          const rows = await tx.$queryRawUnsafe<{ id: string; name: string }[]>(
            `SELECT "id", "name" FROM "vaults" ORDER BY "id"`,
          );

          expect(
            Object.fromEntries(rows.map((row) => [row.id, row.name])),
          ).toEqual({
            v_p_dana: "Dana's vault",
            // "dana's vault" is the same name in other letters.
            v_p_dana2: "dana's vault 2",
            // An ordinary vault is called "sam's VAULT".
            v_p_sam: "Sam's vault 2",
            v_p_lee: "lee.r's vault",
            v_p_blank: "blank's vault",
            // A name that is an email address: the part before the `@`.
            v_p_mail: "pat's vault",
            // Any white space parts the words.
            v_p_tab: "Kim's vault",
            // Kept short enough that the whole name is a name a vault may
            // have: 38 of the word, and 8 for the rest.
            v_p_long: `${"N".repeat(38)}'s vault`,
            // Nothing to call it by.
            v_p_at: "Vault",
            // Another organization: nothing to clash with.
            v_p_dana_b: "Dana's vault",
            v_sams: "sam's VAULT",
            v_team: "v_team",
            v_side: "v_side",
            v_other: "v_other",
          });
          expect(await columnsOf(tx, "vaults")).not.toContain(
            "personal_user_id",
          );
        });
      });

      it("makes the person its owner and its maker", async () => {
        await migrated(async (tx) => {
          const owners = await tx.$queryRawUnsafe(
            `SELECT "vault_id", "user_id", "role" FROM "vault_access"
              ORDER BY "vault_id"`,
          );
          expect(owners).toEqual([
            { vault_id: "v_p_at", user_id: "u_at", role: "owner" },
            { vault_id: "v_p_blank", user_id: "u_blank", role: "owner" },
            { vault_id: "v_p_dana", user_id: "u_dana", role: "owner" },
            { vault_id: "v_p_dana2", user_id: "u_dana2", role: "owner" },
            { vault_id: "v_p_dana_b", user_id: "u_dana", role: "owner" },
            { vault_id: "v_p_lee", user_id: "u_lee", role: "owner" },
            { vault_id: "v_p_long", user_id: "u_long", role: "owner" },
            { vault_id: "v_p_mail", user_id: "u_mail", role: "owner" },
            // Was a member of their own vault: the one row, raised.
            { vault_id: "v_p_sam", user_id: "u_sam", role: "owner" },
            { vault_id: "v_p_tab", user_id: "u_tab", role: "owner" },
          ]);

          const makers = await tx.$queryRawUnsafe(
            `SELECT "id", "created_by_user_id" AS "by",
                    "created_by_user_email" AS "email"
               FROM "vaults" WHERE "id" IN ('v_p_dana', 'v_p_lee', 'v_team')
              ORDER BY "id"`,
          );
          expect(makers).toEqual([
            { id: "v_p_dana", by: "u_dana", email: "dana@example.com" },
            // A maker already recorded stays.
            { id: "v_p_lee", by: "u_gil", email: "gil@example.com" },
            { id: "v_team", by: null, email: null },
          ]);
        });
      });
    });

    describe("renames", () => {
      it("drops the old tables and the columns nothing reads", async () => {
        await migrated(async (tx) => {
          expect(
            await tablesAmong(tx, [
              "agents",
              "agent_credentials",
              "connect_tokens",
              "access_profile_agents",
              "data_move_origins",
              "agent_signups",
              "signup_throttles",
              "item_versions",
              "item_vault_links",
              "agent_sessions",
              "agent_session_access",
              "access_requests",
              "agent_session_requests",
              "agent_session_request_throttles",
              "service_versions",
              "service_vault_links",
            ]),
          ).toEqual([
            "access_requests",
            "agent_session_access",
            "agent_session_request_throttles",
            "agent_session_requests",
            "agent_sessions",
            "service_vault_links",
            "service_versions",
          ]);
          expect(await columnsOf(tx, "request_logs")).not.toContain(
            "credential_id",
          );
        });
      });

      it("keeps the rows of what it renames", async () => {
        await migrated(async (tx) => {
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "session_id", "service_ids", "source_ids", "session_expires_at"
                 FROM "agent_session_requests" WHERE "id" = 'signup_1'`,
            ),
          ).toEqual([
            {
              session_id: "a_signup",
              service_ids: [],
              source_ids: [],
              session_expires_at: null,
            },
          ]);
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "key", "count" FROM "agent_session_request_throttles"`,
            ),
          ).toEqual([{ key: "person:u_gil", count: 3 }]);
          // A request need not say where its agent runs.
          await tx.$executeRawUnsafe(
            `UPDATE "agent_session_requests" SET "runtime" = NULL
              WHERE "id" = 'signup_1'`,
          );
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "secret_id" FROM "service_versions" WHERE "id" = 'version_1'`,
            ),
          ).toEqual([{ secret_id: "s_named" }]);
          expect(
            await tx.$queryRawUnsafe(
              `SELECT DISTINCT "service_scope" FROM "service_vault_links"`,
            ),
          ).toEqual([{ service_scope: "organization" }]);
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "agent_session_id", "service_ids" FROM "request_logs"
                WHERE "id" = 'log_1'`,
            ),
          ).toEqual([{ agent_session_id: "a_live", service_ids: ["s_named"] }]);
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "agent_session_id" FROM "credit_usage" WHERE "id" = 'usage_1'
               UNION ALL
               SELECT "agent_session_id" FROM "credit_events" WHERE "id" = 'event_1'`,
            ),
          ).toEqual([
            { agent_session_id: "a_live" },
            { agent_session_id: "a_live" },
          ]);
        });
      });

      it("calls an audit row's subject its resource, and the platform's own actor the system", async () => {
        await migrated(async (tx) => {
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "id", "resource", "actor_kind", "system_actor"
                 FROM "audit_logs" ORDER BY "id"`,
            ),
          ).toEqual([
            {
              id: "audit_person",
              resource: "agent",
              actor_kind: "user",
              system_actor: null,
            },
            {
              id: "audit_platform",
              resource: "secret",
              actor_kind: "system",
              system_actor: "retention-job",
            },
          ]);
        });
      });

      it("points a sandbox at its session, or at nothing when its agent was not moved", async () => {
        await migrated(async (tx) => {
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "id", "agent_session_id", "agent_session_name"
                 FROM "demo_sandboxes" ORDER BY "id"`,
            ),
          ).toEqual([
            {
              id: "sandbox_agent",
              agent_session_id: "a_live",
              agent_session_name: "sandbox_agent",
            },
            {
              id: "sandbox_none",
              agent_session_id: null,
              agent_session_name: "sandbox_none",
            },
            {
              id: "sandbox_person",
              agent_session_id: null,
              agent_session_name: "sandbox_person",
            },
          ]);
        });
      });

      it("gives three columns the words the code reads them by", async () => {
        await migrated(async (tx) => {
          const renamed = async (table: string, from: string, to: string) => {
            const columns = await columnsOf(tx, table);
            expect(columns, table).toContain(to);
            expect(columns, table).not.toContain(from);
          };
          await renamed("demo_sandboxes", "agent_name", "agent_session_name");
          await renamed(
            "organizations",
            "max_agents_override",
            "max_live_sessions_override",
          );
          await renamed("llm_device_sign_ins", "item_id", "service_id");
        });
      });
    });

    describe("the new tables' keys", () => {
      const count = async (tx: Tx, where: string): Promise<number> => {
        const rows = await tx.$queryRawUnsafe<{ n: number }[]>(
          `SELECT count(*)::int AS "n" FROM "agent_session_access" WHERE ${where}`,
        );
        return rows[0]?.n ?? -1;
      };

      it("remove a session's list with the session, and a deleted service from every list", async () => {
        await migrated(async (tx) => {
          await tx.$executeRawUnsafe(
            `DELETE FROM "agent_sessions" WHERE "id" = 'a_live'`,
          );
          expect(await count(tx, `"session_id" = 'a_live'`)).toBe(0);
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "agent_session_id" FROM "demo_sandboxes"
                WHERE "id" = 'sandbox_agent'`,
            ),
          ).toEqual([{ agent_session_id: null }]);

          // Every working session of organization A but the one just deleted.
          const stillListing = WORKING.filter(
            (id) => id !== "a_live" && id !== "a_other",
          );
          expect(await count(tx, `"secret_id" = 's_shared_all'`)).toBe(
            stillListing.length,
          );
          await tx.$executeRawUnsafe(
            `DELETE FROM "secrets" WHERE "id" = 's_shared_all'`,
          );
          expect(await count(tx, `"secret_id" = 's_shared_all'`)).toBe(0);

          await tx.$executeRawUnsafe(
            `DELETE FROM "app_connections" WHERE "id" = 'c_github'`,
          );
          expect(await count(tx, `"app_connection_id" = 'c_github'`)).toBe(0);

          await tx.$executeRawUnsafe(
            `DELETE FROM "external_sources" WHERE "id" = 'src_team'`,
          );
          expect(await count(tx, `"external_source_id" = 'src_team'`)).toBe(0);
        });
      });

      it.each([
        [
          "two things",
          { secret_id: "s_unnamed", app_connection_id: "c_slack" },
        ],
        ["nothing", {}],
      ])("refuse a row that gives a session %s", async (_, targets: Row) => {
        const run = migrated((tx) =>
          insert(tx, "agent_session_access", {
            id: "bad",
            organization_id: "org_a",
            session_id: "a_live",
            ...targets,
          }),
        );

        await expect(run).rejects.toThrow(/agent_session_access_one_target/);
      });

      it("refuse a row that puts a session's list in another organization", async () => {
        const run = migrated((tx) =>
          insert(tx, "agent_session_access", {
            id: "bad",
            organization_id: "org_b",
            session_id: "a_live",
            secret_id: "s_unnamed",
          }),
        );

        await expect(run).rejects.toThrow(
          /agent_session_access_session_in_org_fkey/,
        );
      });

      /** A request a live session of the team vault could have made. */
      const request = (more: Row): Row => ({
        id: "request_1",
        organization_id: "org_a",
        vault_id: "v_team",
        session_id: "a_live",
        kind: "service",
        expires_at: at("2030-01-01 00:00:00"),
        ...more,
      });

      it("take a request for a service, for words and for time", async () => {
        await migrated(async (tx) => {
          await insert(
            tx,
            "access_requests",
            request({ id: "r_key", secret_id: "s_unnamed" }),
          );
          await insert(
            tx,
            "access_requests",
            request({ id: "r_app", app_connection_id: "c_slack" }),
          );
          await insert(
            tx,
            "access_requests",
            request({ id: "r_words", wanted: "api.example.com" }),
          );
          await insert(
            tx,
            "access_requests",
            request({ id: "r_time", kind: "time", more_seconds: 3600 }),
          );
          // A deleted service leaves its request, naming nothing.
          await tx.$executeRawUnsafe(
            `DELETE FROM "secrets" WHERE "id" = 's_unnamed'`,
          );
          expect(
            await tx.$queryRawUnsafe(
              `SELECT "id", "secret_id" FROM "access_requests" ORDER BY "id"`,
            ),
          ).toEqual([
            { id: "r_app", secret_id: null },
            { id: "r_key", secret_id: null },
            { id: "r_time", secret_id: null },
            { id: "r_words", secret_id: null },
          ]);
        });
      });

      it.each([
        [
          "on a vault that is not its session's",
          { vault_id: "v_side", wanted: "github" },
          /access_requests_session_on_vault_fkey/,
        ],
        [
          "of a kind there is not",
          { kind: "other" },
          /access_requests_kind_check/,
        ],
        [
          "in a state there is not",
          { wanted: "github", status: "done" },
          /access_requests_status_check/,
        ],
        [
          "for two services",
          { secret_id: "s_unnamed", app_connection_id: "c_slack" },
          /access_requests_one_service_check/,
        ],
        [
          "for time with no seconds",
          { kind: "time" },
          /access_requests_time_check/,
        ],
        [
          "for time with no seconds to add",
          { kind: "time", more_seconds: 0 },
          /access_requests_time_check/,
        ],
        [
          "for a service with seconds",
          { wanted: "github", more_seconds: 60 },
          /access_requests_time_check/,
        ],
        [
          "for time that names a service",
          { kind: "time", more_seconds: 60, wanted: "github" },
          /access_requests_time_names_no_service_check/,
        ],
      ])("refuse a request %s", async (_, more: Row, constraint) => {
        const run = migrated((tx) =>
          insert(tx, "access_requests", request(more)),
        );

        await expect(run).rejects.toThrow(constraint);
      });
    });
  },
);
