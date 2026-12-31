import type { MissingPermission } from "@onecli/api/apps/missing-permissions";
import { PermissionNames } from "./permission-names";

export interface MissingPermissionsNoticeProps {
  /** What the app asked for and was not allowed: at least one. */
  permissions: MissingPermission[];
  /** What it was allowed, to read beside what is missing. */
  allowed?: MissingPermission[];
}

/**
 * The note after a sign-in that allowed only part of what was asked for:
 * what was allowed (a green tick), then what is missing (a red cross), each
 * one to a line, and nothing more. The connection works, so it is a plain
 * note and not a warning. What to do next is the screen's own buttons,
 * under the note.
 */
export const MissingPermissionsNotice = ({
  permissions,
  allowed = [],
}: MissingPermissionsNoticeProps) => (
  <div role="status" className="divide-y border bg-muted/40 text-left">
    {allowed.length > 0 ? (
      <PermissionNames label="Allowed" permissions={allowed} given />
    ) : null}
    <PermissionNames label="Missing" permissions={permissions} given={false} />
  </div>
);
