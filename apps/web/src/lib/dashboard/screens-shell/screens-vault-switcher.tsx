"use client";

import { useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Check, ChevronsUpDown, LayoutGrid, Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@onecli/ui/components/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@onecli/ui/components/popover";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { useMe } from "@/hooks/use-me";
import { useVault, useVaultPicker } from "@/hooks/use-vaults";
import {
  screensOrgId,
  screensVaultPage,
  vaultPath,
  vaultsPath,
} from "@/lib/navigation";
import { AttentionMark } from "@/lib/components/attention-mark";
import { NewVaultDialog } from "@/lib/screens/vaults/new-vault-dialog";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { useOpenVaultId } from "./use-open-vault";

export interface ScreensVaultSwitcherProps {
  orgId: string;
}

/**
 * The top bar's vault switcher: the open vault, and a list of the person's
 * vaults with a search (on the server, so a person in many vaults finds
 * any of them), All vaults and New vault. Picking a vault keeps the page
 * the person is on: Services of one vault opens Services of the next.
 *
 * Drawn on the organization's own pages only: elsewhere (`/account`) the
 * API client names no organization, and the reads would be the wrong ones.
 * It asks only once `/v2/me` has said the URL's organization is the
 * person's: for a stranger the page shows "Not found", and the switcher
 * must not ask for that organization's vaults at all.
 */
export const ScreensVaultSwitcher = ({ orgId }: ScreensVaultSwitcherProps) => {
  const router = useRouter();
  const pathname = usePathname();
  const me = useMe();
  const mine =
    screensOrgId(pathname) === orgId &&
    (me.data?.organizations.some((org) => org.id === orgId) ?? false);
  const openId = useOpenVaultId(orgId);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);
  const current = useVault(openId ?? "", {
    enabled: mine && openId !== null,
  });
  const vaults = useVaultPicker(q.trim(), { enabled: mine && open });

  if (!mine) return null;
  // The open vault before its first read: its place, not "Choose a vault".
  if (openId !== null && current.isPending) {
    return (
      <div aria-busy="true">
        <span className="sr-only">Loading the open vault</span>
        <Skeleton className="h-7 w-15 sm:w-28" />
      </div>
    );
  }

  const go = (href: string) => {
    setOpen(false);
    setQ("");
    router.push(href);
  };
  const page = screensVaultPage(pathname) ?? "";
  const found = vaults.data?.data ?? [];
  const name = current.data?.name ?? null;

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQ("");
        }}
      >
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            role="combobox"
            aria-expanded={open}
            // A combobox takes no name from its content: named by what it
            // shows, then what it opens.
            aria-label={`${name ?? "Choose a vault"}, switch vault`}
            // As wide as its name up to 16rem, and the first thing in the
            // bar to give way.
            className="touch-reach max-w-64 min-w-0 shrink gap-2 px-2"
          >
            {current.data ? (
              <VaultTile
                name={current.data.name}
                logoUrl={current.data.logoUrl}
                color={current.data.color}
                size="sm"
              />
            ) : null}
            {/* On a phone an open vault's tile stands for its name, which
                stays in the button's name. "Choose a vault" has no tile,
                so it stays. Elsewhere a long name is cut on a narrow
                screen, and its title holds the rest. */}
            <span
              className={cn(
                "min-w-0 truncate",
                current.data && "max-sm:sr-only",
              )}
              title={name ?? undefined}
            >
              {name ?? "Choose a vault"}
            </span>
            <ChevronsUpDown
              aria-hidden="true"
              className="text-muted-foreground"
            />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          aria-label="Switch vault"
          className="w-64 p-0"
        >
          {/* The server searches: the list is never filtered here. */}
          <Command shouldFilter={false}>
            <CommandInput
              placeholder="Search vaults…"
              value={q}
              onValueChange={setQ}
            />
            <CommandList>
              <CommandEmpty>
                {vaults.isError
                  ? "Could not load your vaults. Close and try again."
                  : vaults.isPending
                    ? "Loading vaults…"
                    : "No vault found."}
              </CommandEmpty>
              {found.length > 0 ? (
                <CommandGroup heading="Your vaults">
                  {found.map((vault) => (
                    <CommandItem
                      key={vault.id}
                      value={vault.id}
                      onSelect={() => go(vaultPath(orgId, vault.id, page))}
                    >
                      <VaultTile
                        name={vault.name}
                        logoUrl={vault.logoUrl}
                        color={vault.color}
                        size="sm"
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {vault.name}
                      </span>
                      {vault.needsAttention ? (
                        <>
                          <AttentionMark />
                          <span className="sr-only">
                            , an app needs a new sign-in
                          </span>
                        </>
                      ) : null}
                      {vault.id === openId ? (
                        <>
                          <Check aria-hidden="true" />
                          <span className="sr-only">, open now</span>
                        </>
                      ) : null}
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {/* A rule of its own: a separator is no child of a listbox. */}
              <CommandGroup forceMount className="border-t">
                <CommandItem
                  forceMount
                  value="all-vaults"
                  onSelect={() => go(vaultsPath(orgId))}
                >
                  <LayoutGrid aria-hidden="true" />
                  All vaults
                </CommandItem>
                <CommandItem
                  forceMount
                  value="new-vault"
                  onSelect={() => {
                    setOpen(false);
                    setQ("");
                    setCreating(true);
                  }}
                >
                  <Plus aria-hidden="true" />
                  New vault
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      <NewVaultDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(vault) => router.push(vaultPath(orgId, vault.id))}
      />
    </>
  );
};
