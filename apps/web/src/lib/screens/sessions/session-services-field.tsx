"use client";

import { useId, useState } from "react";
import { Search } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import { SessionServiceRow } from "./session-service-row";
import {
  PICKER_SEARCH_FROM,
  canBePicked,
  type PickableService,
} from "./session-service-words";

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
  /** Why the form cannot go on with this list as it is (nothing ticked),
   *  under it. */
  problem?: string | null;
  /** Where a service's permission is set. */
  serviceHref: (service: PickableService) => string;
  disabled?: boolean;
}

const has = (name: string, q: string): boolean =>
  q === "" || name.toLowerCase().includes(q.toLowerCase());

/** A row is found by both of its words: "gmail" finds a Gmail account the
 *  row names by its app, and "ada@" finds it by the account. */
const matches = (
  service: PickableService,
  q: string,
  apps: readonly App[] | undefined,
): boolean =>
  has(service.name, q) ||
  (service.kind === "app" && has(appById(apps, service.app)?.name ?? "", q));

const SKELETON_ROWS = [0, 1, 2];

/**
 * "Services": which of the vault's services the session may use. A row
 * each: the service as a person picks it (`SessionServiceRow`), and a word
 * on its permission only when agents may not use all of it. Select all
 * (of what the search shows) sits beside the heading, and a search only
 * comes once the list is long. A service whose permission is not set, or
 * that is off for agent sessions, can still be ticked: the row says the
 * session gets nothing from it, with the way to set it. The
 * organization's shared services are in the same list with a Shared chip.
 * One that no session can be given now is greyed, says why, and cannot be
 * ticked.
 */
export const SessionServicesField = ({
  services,
  apps,
  selected,
  onChange,
  serviceHref,
  sharedFailed,
  problem = null,
  disabled,
}: SessionServicesFieldProps) => {
  const labelId = useId();
  const problemId = useId();
  const [q, setQ] = useState("");
  // A short list is read at a glance: the search comes with a long one.
  const searchable = (services?.length ?? 0) >= PICKER_SEARCH_FROM;
  const query = searchable ? q.trim() : "";
  const shown = (services ?? []).filter((service) =>
    matches(service, query, apps),
  );
  // Select all is of what can be ticked: a shared service that no session
  // can be given now is listed, and never ticked.
  const pickable = shown.filter(canBePicked);
  const allTicked =
    pickable.length > 0 &&
    pickable.every((service) => selected.has(service.id));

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
      {/* On a phone Select all's 44px target reaches past the row: the
          margin keeps it off the search under it. */}
      <div className="flex min-h-5 items-baseline justify-between gap-3 max-sm:mb-1.5">
        <span id={labelId} className="text-sm font-medium">
          Services
        </span>
        <span className="flex items-baseline gap-3">
          {/* A long list scrolls, and a search hides rows: the count keeps
              what is ticked in view. A short one shows it at a glance. */}
          {searchable ? (
            <span
              className="text-muted-foreground text-xs tabular-nums"
              aria-live="polite"
            >
              {selected.size > 0 ? `${String(selected.size)} selected` : ""}
            </span>
          ) : null}
          {pickable.length > 1 ? (
            <Button
              type="button"
              variant="link"
              // A 44px target on a phone, in the space the row already has.
              className="h-auto p-0 text-xs max-sm:-my-3.5 max-sm:-mr-2 max-sm:h-11 max-sm:px-2"
              disabled={disabled}
              onClick={() => toggleAll(!allTicked)}
            >
              {allTicked ? "Clear" : "Select all"}
            </Button>
          ) : null}
        </span>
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
      ) : services.length === 0 ? (
        <p className="text-muted-foreground border p-3 text-sm">
          This vault has no services yet. Add one first: a session with no
          service gives an agent nothing.
        </p>
      ) : (
        <>
          {searchable ? (
            <InputGroup className="max-sm:h-auto">
              <InputGroupAddon>
                <Search aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                type="text"
                role="searchbox"
                aria-label="Search services"
                placeholder="Search services"
                className="max-sm:h-11"
                autoComplete="off"
                value={q}
                disabled={disabled}
                onChange={(event) => setQ(event.target.value)}
              />
            </InputGroup>
          ) : null}
          <div
            role="group"
            aria-labelledby={labelId}
            // What is wrong with the list (nothing ticked) is the list's
            // problem: a screen reader hears it with the list.
            aria-describedby={problem ? problemId : undefined}
            // Five and a half rows: the half row says the list scrolls.
            className="flex max-h-68 min-w-0 flex-col overflow-y-auto border"
          >
            {shown.length === 0 ? (
              <p className="text-muted-foreground border-b p-3 text-sm break-words last:border-b-0">
                No service has “{query}” in its name.
              </p>
            ) : (
              shown.map((service) => (
                <SessionServiceRow
                  key={service.id}
                  service={service}
                  apps={apps}
                  checked={selected.has(service.id)}
                  disabled={disabled}
                  href={serviceHref(service)}
                  onCheckedChange={(on) => toggle(service.id, on)}
                />
              ))
            )}
          </div>
        </>
      )}
      {problem ? (
        <p id={problemId} role="alert" className="text-destructive text-sm">
          {problem}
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
