import { cn } from "@onecli/ui/lib/utils";
import { PermissionControl, type PermissionLevel } from "./permission-control";

export interface PermissionToolRowProps {
  name: string;
  description: string;
  value: PermissionLevel;
  onValueChange?: (value: PermissionLevel) => void;
  disabled?: boolean;
}

/** One tool: its name, a short line, and the three-way control. */
export const PermissionToolRow = ({
  name,
  description,
  value,
  onValueChange,
  disabled = false,
}: PermissionToolRowProps) => (
  <li
    className={cn(
      "flex items-center gap-4 px-3 py-2.5",
      disabled && "opacity-50",
    )}
  >
    <div className="min-w-0 flex-1">
      <p className="truncate font-mono text-[13px]">{name}</p>
      <p className="text-muted-foreground truncate text-xs">{description}</p>
    </div>
    <PermissionControl
      label={name}
      value={value}
      onValueChange={onValueChange}
      disabled={disabled}
    />
  </li>
);
