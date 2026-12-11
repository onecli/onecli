"use client";

import { useId, useState } from "react";
import { Search } from "lucide-react";
import { Checkbox } from "@onecli/ui/components/checkbox";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { Skeleton } from "@onecli/ui/components/skeleton";
import type { App } from "@/lib/api/v2-apps";
import type { VaultSource } from "@/lib/api/v2-sources";
import { SessionServiceRow } from "./session-service-row";
import {
  canBePicked,
  selectedLine,
  type PickableService,
} from "./session-service-words";
import { SessionSourceRow } from "./session-source-row";
import {
  SOURCES_FAILED,
  SOURCES_HEADING,
  SOURCES_NOT_IN_ALL,
  sourceName,
} from "./session-source-words";

export interface SessionServicesFieldProps {
  /** The vault's services. `undefined` while they load. */
  services: readonly PickableService[] | undefined;
  /** The catalogue, for an app's mark. */
  apps?: readonly App[];
  /** The ids that are ticked. */
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  /** The organization's shared services could not be read: the list holds
   *  the vault's own only, and says so. */
  sharedFailed?: boolean;
  /** Where a service's permission is set. */
  serviceHref: (service: PickableService) => string;
  /**
   * The vault's paired password managers, ticked apart from the services:
   * a session reads from one only when it lists it. Left out: the picker
   * lists services alone.
   */
  sources?: {
    paired: readonly VaultSource[];
    selected: ReadonlySet<string>;
    onChange: (next: Set<string>) => void;
    /** They could not be read: none is listed, and the field says so. */
    failed?: boolean;
    /** The API refused a password manager that was ticked: its sentence,
     *  shown here. */
    problem?: string | null;
  };
  disabled?: boolean;
}

const has = (name: string, q: string): boolean =>
  q === "" || name.toLowerCase().includes(q.toLowerCase());

const matches = (service: PickableService, q: string): boolean =>
  has(service.name, q);

const SKELETON_ROWS = [0, 1, 2];

/**
 * "Services": which of the vault's services the session may use. A search
 * over the names, Select all (of what the search shows), then a row each:
 * the service as every list draws it, and what agents may do with it. A
 * service whose permission is not set, or that is off for agent sessions, can
 * still be ticked: the row says the session gets nothing from it, with the
 * way to set it. The organization's shared services are in the same list
 * with a Shared chip. One that no session can be given now is greyed, says
 * why, and cannot be ticked.
 *
 * Under the services, the vault's paired password managers, a row each
 * under their own heading. Select all never ticks one (the API's "all"
 * never takes a source), and the heading says so.
 */
export const SessionServicesField = ({
  services,
  apps,
  selected,
  onChange,
  serviceHref,
  sharedFailed,
  sources,
  disabled,
}: SessionServicesFieldProps) => {
  const labelId = useId();
  const problemId = useId();
  const allId = useId();
  const [q, setQ] = useState("");
  const shown = (services ?? []).filter((service) =>
    matches(service, q.trim()),
  );
  // Select all and the count are of what can be ticked: a shared service
  // that no session can be given now is listed, and never counted.
  const pickable = shown.filter(canBePicked);
  const shownTicked = pickable.filter((service) => selected.has(service.id));
  const allTicked =
    pickable.length > 0 && shownTicked.length === pickable.length;
  const total = (services ?? []).filter(canBePicked).length;
  const paired = sources?.paired ?? [];
  const shownSources = paired.filter((source) =>
    has(sourceName(source.provider), q.trim()),
  );

  const toggle = (id: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(id);
    else next.delete(id);
    onChange(next);
  };

  const toggleAll = (on: boolean) => {
    const next = new Set(selected);
    for (const service of pickable) {
      if (on) next.add(service.id);
      else next.delete(service.id);
    }
    onChange(next);
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <span id={labelId} className="text-sm font-medium">
          Services
        </span>
        {services && services.length > 0 ? (
          <span className="text-muted-foreground text-xs" aria-live="polite">
            {selectedLine(selected.size, total)}
          </span>
        ) : null}
      </div>
      {services === undefined ? (
        <div
          className="flex flex-col gap-3 border p-3"
          aria-busy="true"
          aria-label="Loading services"
        >
          {SKELETON_ROWS.map((row) => (
            <div key={row} className="flex items-center gap-3">
              <Skeleton className="size-4 rounded-none" />
              <Skeleton className="h-4 w-40" />
            </div>
          ))}
        </div>
      ) : services.length === 0 && paired.length === 0 ? (
        <p className="text-muted-foreground border p-3 text-sm">
          This vault has no services yet. Add one first: a session with no
          service gives an agent nothing.
        </p>
      ) : (
        <>
          <InputGroup>
            <InputGroupAddon>
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              type="text"
              role="searchbox"
              aria-label="Search services"
              placeholder="Search services"
              autoComplete="off"
              value={q}
              disabled={disabled}
              onChange={(event) => setQ(event.target.value)}
            />
          </InputGroup>
          <div
            role="group"
            aria-labelledby={labelId}
            // A refused password manager is this list's problem: a screen
            // reader hears it with the list.
            aria-describedby={sources?.problem ? problemId : undefined}
            className="flex max-h-64 min-w-0 flex-col overflow-y-auto border"
          >
            {shown.length === 0 &&
            services.length === 0 ? null : shown.length === 0 ? (
              <p className="text-muted-foreground border-b p-3 text-sm break-words last:border-b-0">
                No service has “{q.trim()}” in its name.
              </p>
            ) : (
              <>
                <div className="bg-muted/50 flex items-center border-b px-3 py-2">
                  <Checkbox
                    id={allId}
                    checked={allTicked}
                    disabled={disabled || pickable.length === 0}
                    onCheckedChange={(next) => toggleAll(next === true)}
                  />
                  <label htmlFor={allId} className="pl-3 text-sm font-medium">
                    Select all
                  </label>
                </div>
                {shown.map((service) => (
                  <SessionServiceRow
                    key={service.id}
                    service={service}
                    apps={apps}
                    checked={selected.has(service.id)}
                    disabled={disabled}
                    href={serviceHref(service)}
                    onCheckedChange={(on) => toggle(service.id, on)}
                  />
                ))}
              </>
            )}
            {sources && shownSources.length > 0 ? (
              <>
                <p className="bg-muted/50 flex flex-wrap items-baseline justify-between gap-x-3 border-b px-3 py-2 text-sm font-medium">
                  {SOURCES_HEADING}
                  <span className="text-muted-foreground text-xs font-normal">
                    {SOURCES_NOT_IN_ALL}
                  </span>
                </p>
                {shownSources.map((source) => (
                  <SessionSourceRow
                    key={source.id}
                    source={source}
                    checked={sources.selected.has(source.id)}
                    disabled={disabled}
                    onCheckedChange={(on) => {
                      const next = new Set(sources.selected);
                      if (on) next.add(source.id);
                      else next.delete(source.id);
                      sources.onChange(next);
                    }}
                  />
                ))}
              </>
            ) : null}
          </div>
        </>
      )}
      {sources?.problem ? (
        <p id={problemId} role="alert" className="text-destructive text-sm">
          {sources.problem}
        </p>
      ) : null}
      {sources?.failed ? (
        <p role="alert" className="text-muted-foreground text-xs">
          {SOURCES_FAILED}
        </p>
      ) : null}
      {sharedFailed ? (
        <p role="alert" className="text-muted-foreground text-xs">
          Could not load the services your organization shares with this vault.
          Its own are listed.
        </p>
      ) : null}
    </div>
  );
};
