"use client";

import { Check, X } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import type { MissingPermission } from "@onecli/api/apps/missing-permissions";

export interface PermissionNamesProps {
  /** What the names are: "Allowed", "Missing". */
  label: string;
  permissions: MissingPermission[];
  /** A green tick beside each name, or a red cross. */
  given: boolean;
}

/**
 * One part of the note after a partial sign-in: a label, then the app's own
 * names for its permissions, one to a line, each with a mark.
 */
export const PermissionNames = ({
  label,
  permissions,
  given,
}: PermissionNamesProps) => {
  // The label says which list this is: the mark only repeats it in color.
  const Mark = given ? Check : X;
  return (
    <div className="px-4 py-3">
      <p className="text-muted-foreground text-xs">{label}:</p>
      <ul className="mt-1 space-y-0.5 text-sm font-medium">
        {permissions.map((permission) => (
          <li key={permission.scope} className="flex items-center gap-2">
            <Mark
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0",
                given ? "text-brand" : "text-destructive",
              )}
              strokeWidth={2.5}
            />
            {permission.name}
          </li>
        ))}
      </ul>
    </div>
  );
};
