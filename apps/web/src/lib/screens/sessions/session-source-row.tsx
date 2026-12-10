"use client";

import { useId } from "react";
import { Checkbox } from "@onecli/ui/components/checkbox";
import type { VaultSource } from "@/lib/api/v2-sources";
import { AppIcon } from "@/lib/screens/add-service/app-icon";
import {
  SOURCE_BY_KEYS,
  SOURCE_HOLDS,
  sourceIcon,
  sourceName,
} from "./session-source-words";

export interface SessionSourceRowProps {
  source: Pick<VaultSource, "id" | "provider" | "sessionsCanList">;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}

/**
 * One of the vault's paired password managers in the picker: its tick,
 * its name and what a session gets with it. The API says which kind it is
 * (`sessionsCanList`). One a session reads from only when it lists it is
 * a row to tick like a service, which "Select all" never ticks. One that
 * is used through keys that point at it has no tick, since ticking it
 * would give nothing: its row says how it is used.
 */
export const SessionSourceRow = ({
  source,
  checked,
  disabled,
  onCheckedChange,
}: SessionSourceRowProps) => {
  const id = useId();
  const icon = sourceIcon(source.provider);
  if (!source.sessionsCanList)
    return (
      <div className="flex min-w-0 items-center gap-3 border-b px-3 py-2 last:border-b-0">
        {/* The width of a tick, so the names line up. */}
        <span className="size-4 shrink-0" aria-hidden="true" />
        {icon ? <AppIcon icon={icon} /> : null}
        <p className="min-w-0 text-sm break-words">
          <span className="font-medium">{sourceName(source.provider)}</span>
          <span className="text-muted-foreground">: {SOURCE_BY_KEYS}</span>
        </p>
      </div>
    );
  return (
    <div className="flex min-w-0 items-center border-b px-3 py-2 last:border-b-0">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
      />
      <label
        htmlFor={id}
        className="flex min-w-0 flex-1 items-center gap-3 pl-3"
      >
        {icon ? <AppIcon icon={icon} /> : null}
        <span className="min-w-0 text-sm break-words">
          <span className="font-medium">{sourceName(source.provider)}</span>
          <span className="text-muted-foreground">: {SOURCE_HOLDS}</span>
        </span>
      </label>
    </div>
  );
};
