import type { UnlistedChoice } from "@onecli/api/validations/grants";
import type { MissingPermission } from "@onecli/api/apps/missing-permissions";
import type { DashboardCapabilities } from "@onecli/api/lib/build-capabilities";

export interface AgentDetail {
  id: string;
  name: string;
  identifier: string;
  createdAt: string;
  /** Newest gateway request inside the server's bounded lookback window — the
   * Install page's verify signal. Null when the agent has none in-window. */
  recentRequestAt: string | null;
  /** The avatar's public (key-fenced) URL, or null for the default mark. */
  imageUrl?: string | null;
}

export interface DropboxFolder {
  id: string;
  name: string;
  pathLower: string;
  pathDisplay: string;
}

/** Mirrors packages/api/src/private/services/google-drive-folder-service.ts. */
export interface GoogleDriveFolder {
  id: string;
  name: string;
  /** `shared` = a folder someone else shared with the account ("Shared with
   * me"), listed at the top level. */
  kind: "folder" | "sharedDrive" | "shared";
  /** Direct children; null when the count couldn't be taken. */
  subfolderCount: number | null;
  fileCount: number | null;
  /** Only the first page of children was counted: the counts are lower
   * bounds (show "<n>+"). */
  countCapped: boolean;
}

export interface Secret {
  id: string;
  name: string;
  type: string;
  typeLabel: string;
  valueSource: string;
  opRef: string | null;
  keepersecurityRef: string | null;
  hostPattern: string;
  pathPattern: string | null;
  injectionConfig: unknown;
  metadata: Record<string, unknown> | null;
  scope: string | null;
  createdAt: string;
  /** Latest injected inference or model-list call to the key's host failed
   * with a status that indicts the key itself (401/403 auth, 402 payment,
   * 429 limits). Cleared once a newer such call lands with any other status,
   * and never older than the key's last write. LLM keys only. */
  lastError: { status: number; at: string } | null;
}

export interface CreatedSecret {
  id: string;
  name: string;
  type: string;
  hostPattern: string;
  pathPattern: string | null;
  createdAt: string;
  preview: string;
  /** Agents the new workspace LLM key was auto-attached to: only the agents
   * that could reach no LLM key at all. Always empty for a custom secret
   * (the user picks its agents) and for an org-level secret. */
  attachedAgents: string[];
}

/** What a SecretDialog save produced: the secret it CREATED (the dialog's
 * `onSaved` argument), so the caller can act on exactly it. */
export interface SavedSecret {
  id: string;
  name: string;
}

export interface Connection {
  id: string;
  provider: string;
  label: string | null;
  status: string;
  scopes: string[];
  scope: string | null;
  metadata: unknown;
  connectedAt: string;
  /** Set when the provider refused the saved login: reconnect to clear it. */
  reauthRequiredAt?: string | null;
  /** Requested permissions the user didn't grant on the consent screen.
   * Reconnecting and allowing them clears it. */
  missingPermissions?: MissingPermission[];
  /** Built on another connection's grant (a shared GitHub App installation). */
  sourceConnectionId?: string | null;
}

// A workspace row as returned by the workspace CRUD routes (rename / create).
export interface Workspace {
  id: string;
  name: string | null;
  slug: string | null;
  createdAt: string;
}

export interface ResourceCounts {
  agents: number;
  apps: number;
  llms: number;
  secrets: number;
}

export interface CreateSecretInput {
  name: string;
  type: string;
  value?: string;
  valueSource?: "inline" | "onepassword" | "keepersecurity";
  opRef?: string;
  keepersecurityRef?: string;
  keepersecurityDisplay?: { record: string; field: string; folder?: string };
  opDisplay?: { vault: string; item: string; field: string };
  hostPattern: string;
  pathPattern?: string;
  injectionConfig?: unknown;
}

// ── Org directory (groups, members) ──

/** Cursor envelope shared by every directory-scale list. */
export interface DirectoryPage<T> {
  data: T[];
  nextCursor: string | null;
}

export interface DirectoryListParams {
  limit?: number;
  cursor?: string;
  q?: string;
}

export interface OrgMemberListRow {
  userId: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  joinedAt: string;
}

// ── Shared policy identity/condition shapes ──────────────────────────────────
// Used by the editor's PolicyRuleV2. Workspace rules target a specific agent or
// "any" (empty); org rules target directory identities (user / user-group).
// Conditions are body-contains.

export type ProjectionIdentity =
  | { type: "agent"; id: string }
  | { type: "user"; id: string }
  | { type: "group"; id: string };

export interface ProjectionCondition {
  target: string;
  operator: string;
  value: string;
}

// ── Editable policy rules (policy_rules) ─────────────────────────────────────
// The editor's data (GET /rules → PolicyRuleDto): rows carry an `id` (for
// PATCH/DELETE), `enabled`, and are single-scope. Targets can be
// app/connection/secret/network — the dialog authors all four (an app target
// with no tools is the "All connections" whole-app shape; specific connections
// become `connection` targets).
export type PolicyRuleTarget =
  | {
      kind: "app";
      provider: string;
      // Named tools → the exact tool fan-out; EMPTY → the whole app (its
      // catalog hosts — permit on allow / block on block).
      tools: string[];
      // "All connections at a level" injection scope; null = no injection.
      // Injection-only — never affects matching.
      connectionScope: "organization" | "workspace" | null;
    }
  // Injects the connection and matches its provider's app — narrowed to `tools`
  // when set, else the whole app (empty = today's whole-app behavior).
  | { kind: "connection"; connectionId: string; tools: string[] }
  | {
      kind: "secret";
      // Step 8: a specific `secretId`, OR a `secretScope` ("all secrets at a
      // level") — exactly one is set.
      secretId: string | null;
      secretScope: "organization" | "workspace" | null;
    }
  | {
      kind: "network";
      hostPattern: string;
      pathPattern: string | null;
      method: string | null;
    };

export type PolicyRuleSource =
  | "custom"
  | "app_permission"
  | "blocklist"
  | "default"
  // Injection-only rules materialized from the equipment model (step 8); the
  // editor hides them (managed via the agent access UI).
  | "equipment"
  // Attach-model grant stacks (step 2): compiled by the grants API; rendered
  // as labeled, revocable derived rows until the workspace rules table retires.
  | "grant";

export interface PolicyRuleV2 {
  id: string;
  scope: "organization" | "workspace";
  status: "draft" | "published";
  generation: number;
  priority: number;
  enabled: boolean;
  isDefault: boolean;
  /** Generation-stable identity (the row `id` regenerates on every publish).
   * Empty on a virtual default. */
  logicalId: string;
  source: PolicyRuleSource;
  name: string;
  description: string | null;
  action: "allow" | "block";
  rateLimit: number | null;
  rateLimitWindow: "minute" | "hour" | "day" | null;
  requireApproval: boolean;
  conditions: ProjectionCondition[] | null;
  identities: ProjectionIdentity[];
  targets: PolicyRuleTarget[];
  createdAt: string;
}

// ── Attach-model grants (plans/project-attach-model.md, step 2) ─────────────
// Hand-mirrored from packages/api/src/services/grants-service.ts.

/** A grant's session policy ("Resources"): which repositories/folders the
 * connection's injected credential may reach. One strict axis per provider. */
export type GrantResources =
  | { repositories: string[] }
  | { folders: string[] }
  | { driveFolders: string[] };

export interface AgentGrantConnection {
  connectionId: string;
  provider: string;
  label: string | null;
  scope: "workspace" | "organization";
  access: "full" | "custom";
  allow: string[];
  ask: string[];
  /** Requests the catalog does not describe: GET/HEAD and the rest. */
  otherReads: UnlistedChoice;
  otherWrites: UnlistedChoice;
  /** Null = unrestricted. */
  resources: GrantResources | null;
}

export interface AgentGrantSecret {
  secretId: string;
  name: string;
  type: string;
  scope: "workspace" | "organization";
}

export interface AgentGrants {
  agentId: string;
  /** "all" = the agent still injects the whole fenced pool (pre-flip). */
  mode: "all" | "grants";
  connections: AgentGrantConnection[];
  secrets: AgentGrantSecret[];
}

/** One agent's standing on one secret: a row of the custom connection's
 * "choose agents" window (`GET /v1/secrets/:id/agents`). Hand-mirrored from
 * grants-service.ts. */
export interface SecretAgentAccessEntry {
  agentId: string;
  name: string;
  /** A workspace grant (the switch's own state): detachable. */
  granted: boolean;
  /** Injected by an ORG rule with no workspace grant: on, and locked. */
  orgGranted: boolean;
}

export interface SecretAgentAccess {
  secretId: string;
  agents: SecretAgentAccessEntry[];
}

export interface ConnectionGrants {
  connectionId: string;
  agents: {
    agentId: string;
    access: "full" | "custom";
    allow: string[];
    ask: string[];
    otherReads: UnlistedChoice;
    otherWrites: UnlistedChoice;
    /** Null = unrestricted. */
    resources: GrantResources | null;
  }[];
}

/** What a customized grant does with requests its catalog does not
 * describe ("All other reads" / "All other writes"). */
export type { UnlistedChoice };

/** `resources` is tri-state: ABSENT = preserve what the stack carries, NULL =
 * clear, OBJECT = set (server-validated per provider + edition). */
export type ConnectionGrantInput =
  | { access: "full"; resources?: GrantResources | null }
  /** The attach toggles: the server writes the product default for the
   * provider (`defaultConnectionGrant`: read tools allowed, writes needing
   * approval, requests outside the tool list needing approval unless the
   * catalog was checked safe for reads; full access for an app with no tool
   * list). */
  | { access: "default"; resources?: GrantResources | null }
  | {
      access: "custom";
      allow: string[];
      ask: string[];
      /** Absent = keep what the grant says (the provider's default on a
       * first customization: needs approval; never for AWS). */
      otherReads?: UnlistedChoice;
      otherWrites?: UnlistedChoice;
      resources?: GrantResources | null;
    };

/** `GET /v1/org/membership`: whether the caller is an org admin (always true
 * where roles aren't enforced). Display only; admin routes re-check. */
export interface OrgMembership {
  isAdmin: boolean;
}

/** Runtime instance metadata (`GET /v1/instance`), the browser's only
 * source of truth for the edition and for whether this deployment has the
 * private features (`entitled`), which the API build decides. */
export interface InstanceInfo {
  edition: "cloud" | "onprem";
  entitled: boolean;
  /** What the dashboard shows and offers, named per behaviour. */
  capabilities: DashboardCapabilities;
  version: string;
}
