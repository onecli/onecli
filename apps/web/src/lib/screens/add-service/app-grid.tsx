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
import { pageRange } from "@/lib/screens/page-trail";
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
  /** A tile was double clicked: connect its app at once. */
  onConfirm?: (app: App) => void;
  disabled?: boolean;
  /** The settings page of an app's OAuth app, for a person who may see it. */
  ownAppLink?: (appId: string) => OwnAppLink | null;
  /** What the search starts with (a link named an app). */
  initialQuery?: string;
  /** Which of the catalogue the grid lists: all of it (the All services
   *  tab), or the databases alone. */
  view?: AppGridView;
  /** Tiles that lead the grid and are no app of the catalogue: the LLM
   *  providers, on All services. A press on one is `onPick`'s to handle. */
  extra?: readonly App[];
}

export type AppGridView = "all" | "database";

/** The grid's words for what it lists. */
const NOUNS = {
  all: { one: "service", many: "services", an: "a service" },
  database: { one: "database", many: "databases", an: "a database" },
} as const;

/** The app that stands for any remote MCP server. */
const ANY_MCP_SERVER = "remote-mcp";

/** Whether an app of the catalogue is in a view. */
export const inAppGridView = (app: App, view: AppGridView): boolean =>
  view === "all" || app.database;

/** Every row is as tall as a tile at its fullest: a name of two lines with
 *  "Needs setup" under it. So the tiles are one size, and a page of apps is
 *  as tall whatever its names. */
const GRID = "grid auto-rows-[5rem] gap-3 sm:grid-cols-2 md:grid-cols-4";
const PLACEHOLDERS = Array.from({ length: APPS_PER_PAGE + 1 }, (_, n) => n);

/**
 * The apps that can be connected: search by name, fifteen at a time, the
 * leading ones first, after a tile to ask for one that is missing. The whole
 * list is one short answer of the API, so the search and the pages are
 * worked out here. A database is an app of the same list that also has a
 * tab of its own, so the grid draws all of the list or its databases.
 */
export const AppGrid = ({
  vaultId,
  picked = null,
  onPick,
  onConfirm,
  disabled = false,
  ownAppLink,
  initialQuery = "",
  view = "all",
  extra = [],
}: AppGridProps) => {
  const apps = useApps({ vaultId });
  const noun = NOUNS[view];
  const [query, setQuery] = useState(initialQuery);
  const [page, setPage] = useState(1);
  const countId = useId();

  // The loaded grid's shape: the search, a page of tiles and the pager
  // row, so nothing moves when the apps arrive.
  if (apps.isPending)
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <span className="sr-only">Loading {noun.many}</span>
        <Skeleton className="h-9 rounded-md" />
        <div className={GRID}>
          {PLACEHOLDERS.map((n) => (
            <Skeleton key={n} className="rounded-lg" />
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
        title={`Could not load the ${noun.many}`}
        requestId={requestIdOf(apps.error)}
        onRetry={() => void apps.refetch()}
        retrying={apps.isFetching}
      />
    );

  // An app the organization does not let this vault connect is not offered.
  const offered = apps.data.filter(
    (app) => app.available && inAppGridView(app, view),
  );
  const shown = appsPage(
    [
      ...extra,
      // "MCP server" stands for any server, not one app: it leads the grid,
      // where a person looking for a server no tile names will find it.
      ...offered.filter((app) => app.id === ANY_MCP_SERVER),
      ...offered.filter((app) => app.id !== ANY_MCP_SERVER),
    ],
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
          placeholder={`Search ${noun.many}`}
          aria-label={`Find ${noun.an}`}
          aria-describedby={countId}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(1);
          }}
        />
      </InputGroup>

      {shown.total === 0 ? (
        <p className="text-sm">No {noun.one} matches. Request it:</p>
      ) : null}

      <ul className={GRID}>
        {/* Asking for a missing app is the first tile of every page, so it
            is found without walking to the last one: hosted opens its
            request dialog, the public build links to the issue form. */}
        <li className="min-h-0">
          <RequestAppSlot initialName={asked || undefined} />
        </li>
        {shown.apps.map((app) => (
          <li key={app.id} className="min-h-0">
            <AppTile
              app={app}
              picked={picked?.id === app.id}
              onPick={onPick}
              onConfirm={onConfirm}
              disabled={disabled}
              setupHref={ownAppLink?.(app.id)?.href}
            />
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p
          id={countId}
          aria-live="polite"
          className="text-muted-foreground text-sm"
        >
          {shown.total === 0
            ? `No ${noun.many}`
            : // "1 to 15 of 77 services", as every list's pager says a range.
              `${pageRange(shown.page, APPS_PER_PAGE, shown.apps.length)} of ${shown.total} ${shown.total === 1 ? noun.one : noun.many}`}
        </p>
        {shown.pages > 1 ? (
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="icon-lg"
              aria-label={`Previous page of ${noun.many}`}
              disabled={shown.page <= 1}
              onClick={() => setPage(shown.page - 1)}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
            <Button
              variant="outline"
              size="icon-lg"
              aria-label={`Next page of ${noun.many}`}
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
