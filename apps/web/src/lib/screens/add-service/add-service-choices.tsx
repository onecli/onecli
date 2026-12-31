"use client";

import { useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { Tabs, TabsContent, TabsTrigger } from "@onecli/ui/components/tabs";
import { cn } from "@onecli/ui/lib/utils";
import { SlidingTabsList } from "@/lib/components/sliding-tabs-list";
import { appById, useApps } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import type { NewKey } from "@/lib/api/v2-services";
import { AddServiceFooter } from "./add-service-footer";
import {
  LLM_PROVIDER_TILES,
  isLlmProvider,
  type AddServiceProblem,
  type AddServiceStart,
} from "./add-service-words";
import { ApiKeyForm } from "./api-key-form";
import { AppGrid, inAppGridView, type AppGridView } from "./app-grid";
import { LlmKeyForm, type LlmSignIn } from "./llm-key-form";
import type { OwnAppLink } from "./own-app-links";

export interface AddServiceChoicesProps {
  /** The vault the service goes into, for the apps it may connect and the
   *  secret managers a key may read from. Left out for a service that
   *  goes to no vault. */
  vaultId?: string;
  /** A key is on its way: nothing else can be sent. */
  pending: boolean;
  /** Why the last key was refused, drawn on the form that sent it. */
  problem: AddServiceProblem | null;
  /** Connect was pressed on a picked app. Called inside the press, so a
   *  window opened here is let through by the browser. */
  onConnectApp: (app: App) => void;
  onAddKey: (key: NewKey) => void;
  /** Something changed: the last refusal is about the old choice. */
  onEdit: () => void;
  onCancel: () => void;
  /** The settings page of an app's OAuth app, for a person who may see it. */
  ownAppLink?: (appId: string) => OwnAppLink | null;
  /** Signing in with a provider's plan, where the destination takes it. */
  signIn?: LlmSignIn;
  /** What a link asked for: its app starts picked, or its host starts in
   *  the API key form. */
  start?: AddServiceStart;
}

const KINDS = [
  { value: "all", label: "All services" },
  { value: "api_key", label: "API key" },
  { value: "llm_key", label: "LLM key" },
  { value: "database", label: "Database" },
] as const;

type Kind = (typeof KINDS)[number]["value"];

const isKind = (value: string): value is Kind =>
  KINDS.some((kind) => kind.value === value);

/**
 * One tab's panel: a column whose form fills it, its last row, the footer,
 * at its foot. From `sm` up every panel is as tall as the tallest one (a
 * full page of tiles, four rows of four), so the dialog does not jump
 * between tabs. A phone scrolls anyway.
 */
const PANEL =
  "flex flex-col pt-2 sm:min-h-[512px] [&>form]:flex [&>form]:flex-1 [&>form]:flex-col [&>div:first-child]:flex [&>div:first-child]:flex-1 [&>div:first-child]:flex-col";

/**
 * What can be added, in four tabs. All services opens first and lists
 * every tile at once: the LLM providers, the apps and the databases. An
 * app has no tab but that one. Then an API key, an LLM key, and the
 * databases alone: a database is an app of the catalogue that an agent
 * reaches with a database client. An LLM provider's tile connects nothing:
 * a press on it opens the LLM key tab. Where a service goes and what
 * happens next are the screen's.
 */
export const AddServiceChoices = ({
  vaultId,
  pending,
  problem,
  onConnectApp,
  onAddKey,
  onEdit,
  onCancel,
  ownAppLink,
  signIn,
  start,
}: AddServiceChoicesProps) => {
  const startHost = start && "host" in start ? start.host : null;
  const startApp = start && "app" in start ? start.app : null;
  /** The tab the person opened. Null until they open one: the tab is
   *  then the one the link asked for. */
  const [opened, setOpened] = useState<Kind | null>(null);
  /** The tile the person has pressed; Connect takes it to its sign-in. */
  const [pressed, setPressed] = useState<App | null>(null);
  // The grid's own list (one cached read). The link's app is looked for
  // only when that list has it and the vault may connect it, the same rule
  // the grid draws by. One that still needs its OAuth app is found (its
  // tile says so) and not picked: there is nothing to connect yet.
  const apps = useApps({ vaultId, enabled: startApp !== null });
  const listed = appById(apps.data, startApp);
  const asked = listed?.available ? listed : null;
  const picked = pressed ?? (asked?.setup === "ready" ? asked : null);
  // All services, unless a link asked for a key's tab or named a
  // database: an app is on All services.
  const kind: Kind =
    opened ??
    (startHost || (start && "kind" in start && start.kind === "api_key")
      ? "api_key"
      : start && "llm" in start
        ? "llm_key"
        : asked?.database
          ? "database"
          : "all");
  const openTab = (next: Kind) => {
    setOpened(next);
    onEdit();
  };

  /** One view of the catalogue: all of it, or the databases. */
  const catalogue = (view: AppGridView) => {
    // A pick belongs to the tabs its tile is on.
    const pickedHere = picked && inAppGridView(picked, view) ? picked : null;
    // The link's app is searched for on the tab the link opens.
    const askedHere =
      asked && asked.database === (view === "database") ? asked : null;
    return (
      <>
        <AppGrid
          // Drawn again once the link's app is known, with its name in the
          // search: its tile is then on the first page.
          key={askedHere?.id ?? "all"}
          initialQuery={askedHere?.name ?? ""}
          view={view}
          extra={view === "all" ? LLM_PROVIDER_TILES : undefined}
          vaultId={vaultId}
          picked={pickedHere}
          // A provider's tile is the way to its tab.
          onPick={(app) =>
            isLlmProvider(app.id) ? openTab("llm_key") : setPressed(app)
          }
          // A double click is the pick and Connect in one.
          onConfirm={(app) =>
            isLlmProvider(app.id) ? openTab("llm_key") : onConnectApp(app)
          }
          ownAppLink={ownAppLink}
        />
        <AddServiceFooter
          pending={false}
          problem={null}
          onCancel={onCancel}
          action={
            <Button
              type="button"
              variant="brand"
              disabled={pickedHere === null}
              onClick={() => {
                if (pickedHere) onConnectApp(pickedHere);
              }}
            >
              Connect
            </Button>
          }
        />
      </>
    );
  };

  return (
    <Tabs
      value={kind}
      onValueChange={(next) => {
        if (!isKind(next) || pending) return;
        openTab(next);
      }}
      className="gap-4"
    >
      <SlidingTabsList
        aria-label="What to add"
        active={kind}
        // Every tab is as wide as the others, in words alone; the marker
        // runs under the one that is open.
        className="gap-0 [&_[data-slot=tabs-trigger]]:h-11 [&_[data-slot=tabs-trigger]]:flex-1 [&_[data-slot=tabs-trigger]]:justify-center [&_[data-slot=tabs-trigger]]:text-sm"
      >
        {KINDS.map(({ value, label }) => (
          <TabsTrigger key={value} value={value} disabled={pending}>
            {label}
          </TabsTrigger>
        ))}
      </SlidingTabsList>
      {/* Every panel is the same height (the tallest one's), so the dialog
          does not jump between tabs; each footer sits at the foot of its
          panel. */}
      <TabsContent value="all" className={PANEL}>
        {catalogue("all")}
      </TabsContent>
      {/* Both forms stay mounted, so a look at another tab does not throw
          away what was typed. */}
      <TabsContent
        value="api_key"
        forceMount
        className={cn(PANEL, "data-[state=inactive]:hidden")}
      >
        <ApiKeyForm
          vaultId={vaultId}
          pending={pending}
          problem={kind === "api_key" ? problem : null}
          onSubmit={onAddKey}
          onEdit={onEdit}
          onCancel={onCancel}
          initialHost={startHost ?? undefined}
        />
      </TabsContent>
      <TabsContent
        value="llm_key"
        forceMount
        className={cn(PANEL, "data-[state=inactive]:hidden")}
      >
        <LlmKeyForm
          vaultId={vaultId}
          pending={pending}
          problem={kind === "llm_key" ? problem : null}
          onSubmit={onAddKey}
          signIn={signIn}
          onEdit={onEdit}
          onCancel={onCancel}
        />
      </TabsContent>
      <TabsContent value="database" className={PANEL}>
        {catalogue("database")}
      </TabsContent>
    </Tabs>
  );
};
