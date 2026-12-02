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
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@onecli/ui/components/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { useVaultPicker } from "@/hooks/use-vaults";
import { vaultPath } from "@/lib/navigation";
import { screensNavRows } from "./screens-nav";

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
  /** `box` (the default): a Search field with its ⌘K hint, a row of its
   *  own. `icon`: a square button for a row it shares, the hint in its
   *  tooltip. */
  variant?: "box" | "icon";
}

/**
 * The sidebar's Search control with its ⌘K hint, and the dialog it opens:
 * the pages, and the vaults whose name matches (`/v2/vaults?q=`). Items are
 * not searched yet: `/v2` has no search across vaults.
 */
export const ScreensSearch = ({
  orgId,
  variant = "box",
}: ScreensSearchProps) => {
  const router = useRouter();
  const { setOpenMobile } = useSidebar();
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
    setOpenMobile(false);
    router.push(href);
  };

  const pages = screensNavRows(orgId);
  const found = vaults.data?.data ?? [];

  return (
    <>
      {variant === "icon" ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Search"
              aria-keyshortcuts="Meta+K Control+K"
              onClick={() => setOpen(true)}
              className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground shrink-0"
            >
              <Search aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="flex items-center gap-2">
            Search
            <Kbd>⌘K</Kbd>
          </TooltipContent>
        </Tooltip>
      ) : (
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              tooltip="Search"
              onClick={() => setOpen(true)}
              className="bg-background border-sidebar-border text-muted-foreground border"
            >
              <Search aria-hidden="true" />
              <span className="flex-1">Search</span>
              <Kbd className="bg-transparent group-data-[collapsible=icon]:hidden">
                ⌘K
              </Kbd>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      )}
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
