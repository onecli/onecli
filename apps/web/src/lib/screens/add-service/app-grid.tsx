"use client";

import { useId, useState } from "react";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useApps } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import { RequestAppSlot } from "@/lib/components/request-app-slot";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { APPS_PER_PAGE, appsPage } from "./add-service-words";
import { AppTile } from "./app-tile";
import type { OwnAppLink } from "./own-app-links";

export interface AppGridProps {
  /** The vault the app goes into: the organization may limit its apps.
   *  Left out for an app that goes to no vault, which may be any app. */
  vaultId?: string;
  /** The app the person has picked, if any; the tile is drawn picked. */
  picked?: App | null;
  onPick: (app: App) => void;
  disabled?: boolean;
  /** The settings page of an app's OAuth app, for a person who may see it. */
  ownAppLink?: (appId: string) => OwnAppLink | null;
  /** What the search starts with (a link named an app). */
  initialQuery?: string;
}

const GRID = "grid gap-3 sm:grid-cols-2 md:grid-cols-4";
const PLACEHOLDERS = Array.from({ length: APPS_PER_PAGE }, (_, n) => n);

/**
 * The apps that can be connected: search by name, sixteen at a time, the
 * popular ones first, and a tile to ask for one that is missing. The whole
 * list is one short answer of the API, so the search and the pages are
 * worked out here.
 */
export const AppGrid = ({
  vaultId,
  picked = null,
  onPick,
  disabled = false,
  ownAppLink,
  initialQuery = "",
}: AppGridProps) => {
  const apps = useApps({ vaultId });
  const [query, setQuery] = useState(initialQuery);
  const [page, setPage] = useState(1);
  const countId = useId();

  // The loaded grid's shape: the search, a page of tiles and the pager
  // row, so nothing moves when the apps arrive.
  if (apps.isPending)
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <span className="sr-only">Loading apps</span>
        <Skeleton className="h-9 rounded-md" />
        <div className={GRID}>
          {PLACEHOLDERS.map((n) => (
            <Skeleton key={n} className="h-[58px] rounded-lg" />
          ))}
        </div>
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-9 w-20 rounded-md" />
        </div>
      </div>
    );

  if (apps.isError)
    return (
      <ScreenError
        title="Could not load the apps"
        requestId={requestIdOf(apps.error)}
        onRetry={() => void apps.refetch()}
        retrying={apps.isFetching}
      />
    );

  // An app the organization does not let this vault connect is not offered.
  const shown = appsPage(
    apps.data.filter((app) => app.available),
    query,
    page,
  );
  const asked = query.trim();

  return (
    <div className="flex flex-col gap-3">
      <InputGroup>
        <InputGroupAddon>
          <Search aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          placeholder="Search apps"
          aria-label="Find an app"
          aria-describedby={countId}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(1);
          }}
        />
      </InputGroup>

      {shown.total === 0 ? (
        <p className="text-sm">No app matches. Request it:</p>
      ) : null}

      <ul className={GRID}>
        {shown.apps.map((app) => (
          <li key={app.id}>
            <AppTile
              app={app}
              picked={picked?.id === app.id}
              onPick={onPick}
              disabled={disabled}
              setupHref={ownAppLink?.(app.id)?.href}
            />
          </li>
        ))}
        {/* Asking for a missing app is always the last tile of the list,
            as in each edition today: hosted opens its request dialog, the
            public build links to the issue form. */}
        {shown.page === shown.pages ? (
          <li>
            <RequestAppSlot initialName={asked || undefined} />
          </li>
        ) : null}
      </ul>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p
          id={countId}
          aria-live="polite"
          className="text-muted-foreground text-sm"
        >
          {shown.total === 0
            ? "No apps"
            : `${(shown.page - 1) * APPS_PER_PAGE + 1}\u2013${Math.min(shown.page * APPS_PER_PAGE, shown.total)} of ${shown.total} ${shown.total === 1 ? "app" : "apps"}`}
        </p>
        {shown.pages > 1 ? (
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="icon-lg"
              aria-label="Previous page of apps"
              disabled={shown.page <= 1}
              onClick={() => setPage(shown.page - 1)}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
            <Button
              variant="outline"
              size="icon-lg"
              aria-label="Next page of apps"
              disabled={shown.page >= shown.pages}
              onClick={() => setPage(shown.page + 1)}
            >
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
};
