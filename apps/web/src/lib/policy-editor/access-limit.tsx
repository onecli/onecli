"use client";

import dynamic from "next/dynamic";
import type { Connection } from "@/lib/api";
import { limitConfigs } from "@/lib/access-limits";
import { scopeEditor } from "@private/scope-editor";

export interface AccessLimitFieldsProps {
  /** The single connection this rule targets (one limit per connection). */
  connection: Connection;
  /** The rule's access limit (object `conditions`), or null = all. */
  policy: Record<string, unknown> | null;
  onChange: (policy: Record<string, unknown> | null) => void;
  /** Summary-only presentation (no Manage): org-granted rows, in-flight saves. */
  readOnly?: boolean;
  /** The ORG's boundary for this (agent, connection): how far the organization
   * allows the credential to reach. The selection here narrows within it
   * (resources outside are shown but not selectable), and what the gateway
   * enforces is the overlap of the two. */
  orgPolicy?: Record<string, unknown> | null;
}

// Loaded on demand so the provider pickers (GitHub repos, Dropbox folders +
// their hooks) stay out of every chunk that does not render them. The answer
// below comes from an import-free seam, so reading it loads nothing.
const ScopeFields = dynamic(
  () => import("@private/scoping").then((m) => m.ScopeFields),
  { ssr: false },
);

/**
 * A connection's access limit (GitHub repositories / Dropbox folders on its
 * injected credential). A build with the private editor renders it; otherwise
 * a hint matching the API's 422 is shown.
 */
export const AccessLimitFields = (props: AccessLimitFieldsProps) => {
  if (scopeEditor()) return <ScopeFields {...props} />;

  const { connection, readOnly = false } = props;
  const meta = (connection.metadata as Record<string, unknown> | null) ?? {};
  const config = limitConfigs.get(connection.provider);
  if (!config?.isSupported(meta) || readOnly) return null;
  return (
    <p className="text-muted-foreground rounded-md border border-dashed px-3 py-2 text-xs">
      Access limits (limit this connection to specific repositories or folders)
      are available on OneCLI Cloud.
    </p>
  );
};
