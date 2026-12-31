"use client";

import { DropdownMenuItem } from "@onecli/ui/components/dropdown-menu";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useServicePermissions } from "@/hooks/use-services";
import { ALWAYS_ALLOW_NOTE, alwaysAllowLabel } from "./activity-words";
import type { AlwaysAllowable } from "./always-allowable";

export interface AlwaysAllowItemProps {
  /** A waiting request that names the tool it uses and its service. */
  approval: AlwaysAllowable;
  /** No answer can be given now. */
  disabled: boolean;
  onSelect: () => void;
}

/**
 * Always allow, as a line of the menu beside Approve: let this request
 * through, and set the tool it uses to Always allow on its service. It
 * names the tool, read from the service's permissions once the menu opens.
 * While that read is on its way a bar holds the line's place, so its words
 * do not change under the pointer. With no name to give it says "this
 * tool". The API decides again: a refusal is said in a toast.
 */
export const AlwaysAllowItem = ({
  approval,
  disabled,
  onSelect,
}: AlwaysAllowItemProps) => {
  const permissions = useServicePermissions(approval.serviceId);
  const toolName = permissions.data?.tools.find(
    (tool) => tool.tool === approval.tool,
  )?.name;
  return (
    <DropdownMenuItem
      className="flex-col items-start gap-0.5"
      disabled={disabled || permissions.isPending}
      onSelect={onSelect}
    >
      {permissions.isPending ? (
        <Skeleton
          className="my-0.5 h-4 w-40"
          role="status"
          aria-label="Loading Always allow"
        />
      ) : (
        <span className="font-medium wrap-anywhere">
          {alwaysAllowLabel(toolName)}
        </span>
      )}
      <span className="text-muted-foreground text-xs">{ALWAYS_ALLOW_NOTE}</span>
    </DropdownMenuItem>
  );
};
