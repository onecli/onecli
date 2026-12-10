"use client";

import { useId } from "react";
import Link from "next/link";
import { Checkbox } from "@onecli/ui/components/checkbox";
import { cn } from "@onecli/ui/lib/utils";
import type { App } from "@/lib/api/v2-apps";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { PermissionSummary } from "@/lib/screens/services/permission-summary";
import { ServiceName } from "@/lib/screens/services/service-name";
import { SharedChip } from "@/lib/screens/services/shared-chip";
import {
  canBePicked,
  givesNothingLine,
  notUsableLine,
  type PickableService,
} from "./session-service-words";

export interface SessionServiceRowProps {
  service: PickableService;
  apps?: readonly App[];
  checked: boolean;
  disabled?: boolean;
  /** Where its permission is set. */
  href: string;
  onCheckedChange: (checked: boolean) => void;
}

/**
 * One service in the picker: its tick, the service as every list draws
 * it, and what agents may do with it. When the session would get nothing
 * from it, the row says so and links to where that is set.
 */
export const SessionServiceRow = ({
  service,
  apps,
  checked,
  disabled,
  href,
  onCheckedChange,
}: SessionServiceRowProps) => {
  const id = useId();
  const noteId = useId();
  const pickable = canBePicked(service);
  const nothing = pickable ? givesNothingLine(service.permissionSummary) : null;
  return (
    <div className="flex flex-col gap-1.5 border-b px-3 py-2 last:border-b-0">
      <div className="flex min-w-0 items-center">
        <Checkbox
          id={id}
          checked={pickable && checked}
          disabled={disabled || !pickable}
          aria-describedby={nothing || !pickable ? noteId : undefined}
          onCheckedChange={(next) => onCheckedChange(next === true)}
        />
        {/* The label is the whole row up to the permission: a click
            anywhere on the service ticks it. */}
        <label
          htmlFor={id}
          className={cn(
            "flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1 pl-3",
            !pickable && "opacity-60",
          )}
        >
          <ServiceName service={service} apps={apps}>
            {service.shared ? <SharedChip /> : null}
          </ServiceName>
          {/* Where the two do not fit on one line (a phone), the level
              goes under the name, whole. */}
          <span className="max-w-full shrink-0 sm:max-w-[45%]">
            <PermissionSummary summary={service.permissionSummary} />
          </span>
        </label>
      </div>
      {!pickable ? (
        <p id={noteId} className="text-muted-foreground pl-7 text-xs">
          {notUsableLine(service)}
        </p>
      ) : null}
      {nothing ? (
        <p id={noteId} className="text-muted-foreground pl-7 text-xs">
          {nothing}{" "}
          {/* In a new tab: the row sits in a dialog or on the code page,
              and following the link here would lose what was chosen. */}
          <Link
            href={href}
            target="_blank"
            rel="noopener"
            className={cn(TEXT_LINK_CLASS, "font-medium")}
          >
            Set its permission
            <span className="sr-only"> (opens in a new tab)</span>
          </Link>
        </p>
      ) : null}
    </div>
  );
};
