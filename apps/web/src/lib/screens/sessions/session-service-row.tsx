"use client";

import { useId } from "react";
import Link from "next/link";
import { Checkbox } from "@onecli/ui/components/checkbox";
import { cn } from "@onecli/ui/lib/utils";
import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { PermissionSummary } from "@/lib/screens/services/permission-summary";
import { ServiceTags } from "@/lib/screens/services/service-tags";
import { ServiceTile } from "@/lib/screens/services/service-tile";
import { SharedChip } from "@/lib/screens/services/shared-chip";
import {
  canBePicked,
  givesNothingLine,
  givesNothingLink,
  notUsableLine,
  pickerLines,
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
 * One service in the picker: its tick, its mark, what a person picks it
 * by and which one it is (`pickerLines`), and a word on its permission
 * only when agents may not use all of it. When the session would get
 * nothing from it, the row says so and links to where that is set.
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
  const app = service.kind === "app" ? appById(apps, service.app) : null;
  const { title, detail } = pickerLines(service, app);
  return (
    <div className="flex flex-col gap-1 border-b px-3 py-2 last:border-b-0">
      <div className="flex min-w-0 items-center gap-3">
        <Checkbox
          id={id}
          checked={pickable && checked}
          disabled={disabled || !pickable}
          aria-describedby={nothing || !pickable ? noteId : undefined}
          onCheckedChange={(next) => onCheckedChange(next === true)}
        />
        {/* The label is the whole row: a click anywhere on it ticks. */}
        <label
          htmlFor={id}
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer items-center gap-3",
            !pickable && "cursor-default opacity-60",
          )}
        >
          <ServiceTile service={service} app={app} className="size-8" />
          {/* What a person picks it by, then which one it is, greyed:
              beside it from `sm` up, under it on a phone, where one line
              would leave no room for the account that tells two
              connections of one app apart. */}
          <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-2">
            <span className="flex min-w-0 items-center gap-2 sm:max-w-[60%] sm:shrink-0">
              <span
                className="min-w-0 truncate text-sm font-medium"
                title={title}
              >
                {title}
              </span>
              <ServiceTags service={service} hideKind />
              {service.shared ? <SharedChip /> : null}
            </span>
            {detail ? (
              <span
                className="text-muted-foreground min-w-0 truncate text-xs sm:text-sm"
                title={detail}
              >
                {detail}
              </span>
            ) : null}
          </span>
          <PermissionSummary summary={service.permissionSummary} brief />
        </label>
      </div>
      {!pickable ? (
        <p id={noteId} className="text-muted-foreground pl-[4.5rem] text-xs">
          {notUsableLine(service)}
        </p>
      ) : null}
      {nothing ? (
        <p id={noteId} className="text-muted-foreground pl-[4.5rem] text-xs">
          {nothing}{" "}
          {/* In a new tab: the row sits in a dialog or on the code page,
              and following the link here would lose what was chosen. */}
          <Link
            href={href}
            target="_blank"
            rel="noopener"
            className={cn(TEXT_LINK_CLASS, "font-medium")}
          >
            {givesNothingLink(service.permissionSummary)}
            <span className="sr-only"> (opens in a new tab)</span>
          </Link>
        </p>
      ) : null}
    </div>
  );
};
