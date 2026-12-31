import type { MissingPermission } from "@onecli/api/apps/missing-permissions";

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

/** `GET /v1/org/membership`: whether the caller is an org admin (always true
 * where roles aren't enforced). Display only; admin routes re-check. */
export interface OrgMembership {
  isAdmin: boolean;
}
