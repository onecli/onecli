"use client";

import { Check } from "lucide-react";
import { CommandItem } from "@onecli/ui/components/command";
import { cn } from "@onecli/ui/lib/utils";
import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import { PermissionSummary } from "@/lib/screens/services/permission-summary";
import { ServiceTile } from "@/lib/screens/services/service-tile";
import { pickerLines, type PickableService } from "../session-service-words";

/** What a shared service's row says: the command and the prompt name the
 *  vault's own, and only every service brings the rest. Picking it picks
 *  every one. */
export const SHARED_OPTION_LINE = "Shared. Comes only with every service.";

export interface ServiceOptionProps {
  service: PickableService;
  /** The catalogue, for an app's mark and name. */
  apps: readonly App[] | undefined;
  /** The session gets it. */
  checked: boolean;
  /** It cannot be ticked now. */
  disabled?: boolean;
  onToggle: () => void;
}

/**
 * One service in the services picker's list: its mark, what a person picks
 * it by over which one it is (`pickerLines`), a word on its permission
 * only when agents may not use all of it, and a check when the session
 * gets it. A shared one is checked while every service is: picking it
 * picks every one, and taking it out names the vault's own alone.
 */
export const ServiceOption = ({
  service,
  apps,
  checked,
  disabled = false,
  onToggle,
}: ServiceOptionProps) => {
  const app = service.kind === "app" ? appById(apps, service.app) : null;
  const { title, detail } = pickerLines(service, app);
  const shared = service.shared !== undefined;
  const second = shared ? SHARED_OPTION_LINE : detail;
  return (
    <CommandItem
      value={service.id}
      // A search finds it by either of its words: "gmail" by its app,
      // "ada@" by its account.
      keywords={[title, service.name]}
      aria-checked={checked}
      disabled={disabled}
      onSelect={onToggle}
      className="gap-3 py-2"
    >
      <ServiceTile service={service} app={app} className="size-8" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium" title={title}>
          {title}
        </span>
        {second ? (
          <span className="text-muted-foreground truncate text-[13px]">
            {second}
          </span>
        ) : null}
      </span>
      <PermissionSummary summary={service.permissionSummary} brief />
      <Check
        aria-hidden="true"
        className={cn("text-foreground size-4", !checked && "invisible")}
      />
    </CommandItem>
  );
};
