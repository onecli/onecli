"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Lock, Search } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@onecli/ui/components/command";
import { Kbd } from "@onecli/ui/components/kbd";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { useVaultPicker } from "@/hooks/use-vaults";
import { vaultPath } from "@/lib/navigation";
import { screensNavRows, usageNavRow } from "./screens-nav";
import { useOpenVaultId } from "./use-open-vault";

/** ⌘K on a Mac, Ctrl+K elsewhere. Chrome and Firefox use Ctrl+K for the
 *  address bar's search; a page may claim it, and this one does only when
 *  it opens the dialog. The sidebar's own shortcut is ⌘B, so no clash. */
export const isSearchShortcut = (event: KeyboardEvent): boolean =>
  event.key.toLowerCase() === "k" &&
  (event.metaKey || event.ctrlKey) &&
  !event.altKey &&
  !event.shiftKey;

/** A field that owns its keys: text inputs, textareas, selects, and
 *  contenteditable regions. */
const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.closest("input, textarea, select, [contenteditable='true']") !==
      null);

export interface ScreensSearchProps {
  orgId: string;
}

/**
 * The top bar's Search button with its ⌘K hint, and the dialog it opens:
 * the open vault's pages, and the vaults whose name matches (`/v2/vaults?q=`). Services are
 * not searched yet: `/v2` has no search across vaults.
 */
export const ScreensSearch = ({ orgId }: ScreensSearchProps) => {
  const router = useRouter();
  const vaultId = useOpenVaultId(orgId);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const vaults = useVaultPicker(q.trim(), { enabled: open });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Claim the key only when it opens the dialog: while it is open the
      // browser keeps its own Ctrl+K.
      // Never take it from a field the user is typing in.
      if (open || isTyping(event.target) || !isSearchShortcut(event)) return;
      event.preventDefault();
      setOpen(true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const go = (href: string) => {
    setOpen(false);
    setQ("");
    router.push(href);
  };

  const pages = [...screensNavRows(orgId, vaultId), usageNavRow(orgId)];
  const found = vaults.data?.data ?? [];

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Search"
            aria-keyshortcuts="Meta+K Control+K"
            onClick={() => setOpen(true)}
            className="text-muted-foreground shrink-0"
          >
            <Search aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="flex items-center gap-2">
          Search
          <Kbd>⌘K</Kbd>
        </TooltipContent>
      </Tooltip>
      <CommandDialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQ("");
        }}
        title="Search"
        description="Search pages and vaults"
      >
        <CommandInput
          placeholder="Search pages and vaults…"
          value={q}
          onValueChange={setQ}
        />
        <CommandList>
          <CommandEmpty>
            {vaults.isError
              ? "Could not search vaults. Close and try again."
              : "Nothing found."}
          </CommandEmpty>
          <CommandGroup heading="Pages">
            {pages.map((page) => (
              <CommandItem
                key={page.id}
                value={`${page.title} page-${page.id}`}
                onSelect={() => go(page.href)}
              >
                <page.icon aria-hidden="true" />
                {page.title}
              </CommandItem>
            ))}
          </CommandGroup>
          {found.length > 0 && (
            <CommandGroup heading="Vaults">
              {found.map((vault) => (
                <CommandItem
                  key={vault.id}
                  value={`${vault.name} vault-${vault.id}`}
                  onSelect={() => go(vaultPath(orgId, vault.id))}
                >
                  <Lock aria-hidden="true" />
                  {vault.name}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
        </CommandList>
      </CommandDialog>
    </>
  );
};
