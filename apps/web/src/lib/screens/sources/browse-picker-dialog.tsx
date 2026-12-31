"use client";

import { useEffect, useId, useRef, useState } from "react";
import { AlertCircle, CornerDownLeft, type LucideIcon } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { useDebouncedSearch } from "@/hooks/use-debounced-search";
import { useSourceEntries } from "@/hooks/use-sources";
import type { SourceEntry } from "@/lib/api/v2-sources";
import { AppMark } from "@/lib/components/app-mark";
import { CutTextTip } from "@/lib/components/cut-text-tip";
import type { SourcePickerProps } from "./source-picker-props";
import { SourcePath, type Crumb } from "./source-path";
import {
  SOURCE_PROVIDER_INFO,
  type SourceProviderId,
} from "./source-providers";
import { entriesProblem } from "./source-words";

/** One level of a secret manager, as a person drills through it. */
export interface BrowseLevel {
  /** What the level lists: "vaults". */
  noun: string;
  /** One of them, as the path names the step: "vault". */
  part: string;
  /** Said when the level holds nothing. */
  empty: string;
}

export interface BrowsePickerDialogProps extends SourcePickerProps {
  provider: SourceProviderId;
  title: string;
  /** What to pick, for a screen reader: "Pick a vault, an item and a field." */
  description: string;
  /** The levels from the top down. The last one holds what is picked. */
  levels: readonly [BrowseLevel, ...BrowseLevel[]];
  /** What the path opens with (`op://`), when its parts spell a reference. */
  scheme?: string;
  /** The glyph of a row. */
  iconOf: (entry: SourceEntry) => LucideIcon;
}

/** A row's shape, for an entry and for its place while the level loads. */
const ROW_CLASS = "flex items-center gap-2.5 px-2.5 py-2 text-sm";

/** Typed text to the search the API takes. */
const searchOf = (text: string): string => text.trim().slice(0, 253);

/**
 * Picks one value of a secret manager by drilling through its levels. The
 * path fills in as the person goes, each filled part a way back. The
 * search is the API's. Names only: no value is ever read here. The
 * reference stored is made of ids, so a rename in the secret manager does
 * not break the key, and the names are kept to show it.
 */
export const BrowsePickerDialog = ({
  vaultId,
  source,
  open,
  onOpenChange,
  onPick,
  provider,
  title,
  description,
  levels,
  scheme,
  iconOf,
}: BrowsePickerDialogProps) => {
  const listId = useId();
  const [trail, setTrail] = useState<Crumb[]>([]);
  const [search, setSearch] = useState("");
  const [active, setActive] = useState(0);
  const find = (next: string) => {
    setSearch(next);
    setActive(0);
  };
  const [typed, type] = useDebouncedSearch({
    committed: search,
    normalize: searchOf,
    commit: find,
  });

  const step = levels[Math.min(trail.length, levels.length - 1)] ?? levels[0];
  const entries = useSourceEntries(
    vaultId,
    source.id,
    { parent: trail.at(-1)?.id ?? null, search },
    { enabled: open },
  );
  const rows = entries.data?.pages.flatMap((page) => page.data) ?? [];
  // The rows of the search before stay while the next one is typed and
  // loads, only to be seen: none is lit, opened or picked. When it found
  // nothing there is nothing to keep: the new one is only loading.
  const wanted = searchOf(typed);
  const stale = entries.isPlaceholderData || wanted !== search;
  const loading =
    entries.isPending || (entries.isPlaceholderData && rows.length === 0);
  const listRef = useRef<HTMLUListElement>(null);

  // The lit row stays in sight as the arrow keys move it down a long list.
  useEffect(() => {
    listRef.current?.children
      .item(active)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const light = (index: number) => {
    if (!stale) setActive(index);
  };

  const goTo = (next: Crumb[]) => {
    setTrail(next);
    setSearch("");
    type("");
    setActive(0);
  };

  const choose = (entry: SourceEntry) => {
    if (stale) return;
    if (entry.kind !== "field") {
      goTo([...trail, { id: entry.id, name: entry.name }]);
      return;
    }
    if (!entry.ref) return;
    onPick({
      provider,
      ref: entry.ref,
      label: [...trail.map((crumb) => crumb.name), entry.name],
    });
  };

  const close = (next: boolean) => {
    // Each opening starts at the top.
    if (!next) goTo([]);
    onOpenChange(next);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const by = event.key === "ArrowDown" ? 1 : -1;
      light(Math.max(Math.min(active + by, rows.length - 1), 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      // Enter asks at once for what is typed, then takes a row of it.
      const row = rows[active];
      if (wanted !== search) find(wanted);
      else if (row) choose(row);
    } else if (event.key === "Backspace" && typed === "" && trail.length) {
      event.preventDefault();
      goTo(trail.slice(0, -1));
    }
  };

  const optionId = (index: number) => `${listId}-${String(index)}`;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
        <DialogHeader className="gap-3 border-b px-4 py-3.5 text-left">
          <div className="flex items-center gap-2.5">
            <AppMark icon={SOURCE_PROVIDER_INFO[provider].icon} size={20} />
            <DialogTitle className="text-sm font-semibold">{title}</DialogTitle>
          </div>
          <DialogDescription className="sr-only">
            {description}
          </DialogDescription>
          <SourcePath
            scheme={scheme}
            parts={levels.map((level) => level.part)}
            trail={trail}
            onBack={goTo}
          />
        </DialogHeader>

        <div className="px-4 pt-3 pb-2">
          <Input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={rows[active] ? optionId(active) : undefined}
            aria-label={`Search ${step.noun}`}
            value={typed}
            onChange={(event) => type(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={`Search ${step.noun}`}
            autoComplete="off"
            spellCheck={false}
            className="h-9"
          />
        </div>

        {/* One height for every state, so the dialog never moves as rows load. */}
        <div className="h-72 overflow-y-auto overscroll-contain px-1.5 pb-2">
          {loading ? (
            <div role="status" aria-label="Loading">
              {["w-28", "w-20", "w-36", "w-16"].map((width) => (
                <div key={width} className={ROW_CLASS}>
                  <Skeleton className="size-3.5 shrink-0" />
                  <span className="flex h-lh items-center">
                    <Skeleton className={cn("h-3.5", width)} />
                  </span>
                </div>
              ))}
            </div>
          ) : entries.isError ? (
            <div
              role="alert"
              className="flex flex-col items-start gap-3 px-2.5 py-6 text-sm"
            >
              <span className="text-destructive flex gap-2">
                <AlertCircle aria-hidden="true" className="mt-0.5 size-4" />
                {entriesProblem(source.provider, entries.error)}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={entries.isFetching}
                onClick={() => void entries.refetch()}
              >
                Try again
              </Button>
            </div>
          ) : rows.length === 0 ? (
            <p
              role="status"
              className="text-muted-foreground px-2.5 py-6 text-sm"
            >
              {search ? (
                <>
                  Nothing matches{" "}
                  <span className="text-foreground font-mono">{search}</span>.
                </>
              ) : (
                step.empty
              )}
            </p>
          ) : (
            <ul
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label={step.noun}
              aria-busy={stale}
              className={cn("transition-opacity", stale && "opacity-60")}
            >
              {rows.map((row, index) => {
                const Icon = iconOf(row);
                const on = index === active;
                return (
                  <li
                    key={row.id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={on}
                    aria-disabled={stale}
                    onClick={() => choose(row)}
                    onMouseMove={() => light(index)}
                    className={cn(
                      ROW_CLASS,
                      stale ? "cursor-default" : "cursor-pointer",
                      on && "bg-brand/5",
                    )}
                  >
                    <Icon
                      aria-hidden="true"
                      className={cn(
                        "size-3.5 shrink-0",
                        on ? "text-brand" : "text-muted-foreground",
                      )}
                    />
                    <CutTextTip text={row.name}>
                      <span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere">
                        {row.name}
                      </span>
                    </CutTextTip>
                    {row.kind === "field" ? (
                      <CornerDownLeft
                        aria-hidden="true"
                        className={cn(
                          "text-brand size-3.5 shrink-0",
                          !on && "invisible",
                        )}
                      />
                    ) : (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "text-brand font-mono",
                          !on && "invisible",
                        )}
                      >
                        /
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {entries.hasNextPage ? (
            <Button
              variant="ghost"
              size="sm"
              className="mt-1 w-full"
              disabled={stale}
              loading={entries.isFetchingNextPage}
              onClick={() => void entries.fetchNextPage()}
            >
              Show more
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
};
