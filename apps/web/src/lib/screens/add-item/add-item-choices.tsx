"use client";

import { useState } from "react";
import { KeyRound, Plug, Sparkles } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Tabs, TabsContent, TabsTrigger } from "@onecli/ui/components/tabs";
import { cn } from "@onecli/ui/lib/utils";
import { SlidingTabsList } from "@/lib/components/sliding-tabs-list";
import type { App } from "@/lib/api/v2-apps";
import type { NewKey } from "@/lib/api/v2-items";
import { AddItemFooter } from "./add-item-footer";
import type { AddItemProblem } from "./add-item-words";
import { ApiKeyForm } from "./api-key-form";
import { AppGrid } from "./app-grid";
import { LlmKeyForm, type LlmSignIn } from "./llm-key-form";
import type { OwnAppLink } from "./own-app-links";

export interface AddItemChoicesProps {
  /** The vault the item goes into, for the apps it may connect. Left out
   *  for an item that goes to no vault. */
  vaultId?: string;
  /** A key is on its way: nothing else can be sent. */
  pending: boolean;
  /** Why the last key was refused, drawn on the form that sent it. */
  problem: AddItemProblem | null;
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
}

const KINDS = [
  { value: "app", label: "Connected app", icon: Plug },
  { value: "api_key", label: "API key", icon: KeyRound },
  { value: "llm_key", label: "LLM key", icon: Sparkles },
] as const;

type Kind = (typeof KINDS)[number]["value"];

const isKind = (value: string): value is Kind =>
  KINDS.some((kind) => kind.value === value);

/**
 * One tab's panel: a column whose form fills it, its last row, the footer,
 * at its foot. From `sm` up every panel is as tall as the tallest one (a
 * full page of apps, four rows of four), so the dialog does not jump
 * between tabs. A phone scrolls anyway.
 */
const PANEL =
  "flex flex-col pt-2 sm:min-h-[552px] [&>form]:flex [&>form]:flex-1 [&>form]:flex-col [&>div:first-child]:flex [&>div:first-child]:flex-1 [&>div:first-child]:flex-col";

/**
 * What can be added: an app from the catalogue, an API key or an LLM key,
 * one tab each. Where it goes and what happens next are the screen's.
 */
export const AddItemChoices = ({
  vaultId,
  pending,
  problem,
  onConnectApp,
  onAddKey,
  onEdit,
  onCancel,
  ownAppLink,
  signIn,
}: AddItemChoicesProps) => {
  const [kind, setKind] = useState<Kind>("app");
  /** The tile the person has pressed; Connect takes it to its sign-in. */
  const [picked, setPicked] = useState<App | null>(null);

  return (
    <Tabs
      value={kind}
      onValueChange={(next) => {
        if (!isKind(next) || pending) return;
        setKind(next);
        onEdit();
      }}
      className="gap-4"
    >
      <SlidingTabsList
        aria-label="What to add"
        active={kind}
        // Three tabs across the whole width, each as wide as the others;
        // the marker runs under the one that is open.
        className="w-full gap-0 [&_[data-slot=tabs-trigger]]:h-11 [&_[data-slot=tabs-trigger]]:flex-1 [&_[data-slot=tabs-trigger]]:justify-center [&_[data-slot=tabs-trigger]]:text-sm"
      >
        {KINDS.map(({ value, label, icon: Icon }) => (
          <TabsTrigger
            key={value}
            value={value}
            disabled={pending}
            className="gap-2"
          >
            {/* A phone has no room for the marks beside the words. */}
            <Icon className="hidden size-4 sm:block" aria-hidden="true" />
            {label}
          </TabsTrigger>
        ))}
      </SlidingTabsList>
      {/* Every panel is the same height (the tallest one's), so the dialog
          does not jump between tabs; each footer sits at the foot of its
          panel. */}
      <TabsContent value="app" className={PANEL}>
        <AppGrid
          vaultId={vaultId}
          picked={picked}
          onPick={setPicked}
          ownAppLink={ownAppLink}
        />
        <AddItemFooter
          pending={false}
          problem={null}
          onCancel={onCancel}
          action={
            <Button
              type="button"
              variant="brand"
              disabled={picked === null}
              onClick={() => {
                if (picked) onConnectApp(picked);
              }}
            >
              Connect
            </Button>
          }
        />
      </TabsContent>
      {/* Both forms stay mounted, so a look at another tab does not throw
          away what was typed. */}
      <TabsContent
        value="api_key"
        forceMount
        className={cn(PANEL, "data-[state=inactive]:hidden")}
      >
        <ApiKeyForm
          pending={pending}
          problem={kind === "api_key" ? problem : null}
          onSubmit={onAddKey}
          onEdit={onEdit}
          onCancel={onCancel}
        />
      </TabsContent>
      <TabsContent
        value="llm_key"
        forceMount
        className={cn(PANEL, "data-[state=inactive]:hidden")}
      >
        <LlmKeyForm
          pending={pending}
          problem={kind === "llm_key" ? problem : null}
          onSubmit={onAddKey}
          signIn={signIn}
          onEdit={onEdit}
          onCancel={onCancel}
        />
      </TabsContent>
    </Tabs>
  );
};
