"use client";

import { Fragment, useEffect, useId, useRef, useState } from "react";
import {
  AlertCircle,
  Box,
  CornerDownLeft,
  CreditCard,
  Database,
  KeyRound,
  Link,
  type LucideIcon,
  Mail,
  Phone,
  Server,
  StickyNote,
  Terminal,
  Type,
  UserRound,
} from "lucide-react";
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
import type { SourcePickerProps } from "./source-picker-props";
import { SOURCE_PROVIDER_INFO } from "./source-providers";
import { entriesProblem } from "./source-words";

const STEPS = [
  {
    noun: "records",
    empty: "No records. Share one with the Secrets Manager application.",
  },
  { noun: "fields", empty: "This record has no fields a key can read." },
] as const;

// The row's glyph follows the record type and the field type (Keeper's
// words), so the list reads at a glance.
const ICONS: Record<string, LucideIcon> = {
  login: UserRound,
  password: KeyRound,
  secret: KeyRound,
  pinCode: KeyRound,
  databaseCredentials: Database,
  serverCredentials: Server,
  sshKeys: Terminal,
  keyPair: Terminal,
  encryptedNotes: StickyNote,
  note: StickyNote,
  bankCard: CreditCard,
  paymentCard: CreditCard,
  email: Mail,
  url: Link,
  phone: Phone,
  text: Type,
  multiline: Type,
};

/** The first word of an entry's detail is its record or field type. */
const iconOf = (entry: SourceEntry): LucideIcon => {
  const kind = entry.detail?.split(/[\s·]+/)[0] ?? "";
  return ICONS[kind] ?? (entry.kind === "field" ? Type : Box);
};

/**
 * Picks a Keeper field by drilling record, then field. The `keeper://`
 * path fills in as the person goes, the record a way back. The search is
 * the API's. Names only: no value is ever read here. The reference stored
 * holds the record's uid, so a rename in Keeper does not break the key,
 * and the names are kept to show it.
 */
export const KeeperSecurityPickerDialog = ({
  vaultId,
  source,
  open,
  onOpenChange,
  onPick,
}: SourcePickerProps) => {
  const listId = useId();
  const [trail, setTrail] = useState<Crumb[]>([]);
  const [search, setSearch] = useState("");
  const [active, setActive] = useState(0);
  const [typed, type] = useDebouncedSearch({
    committed: search,
    normalize: (text) => text.trim().slice(0, 253),
    commit: (next) => {
      setSearch(next);
      setActive(0);
    },
  });

  const step = STEPS[trail.length] ?? STEPS[1];
  const entries = useSourceEntries(
    vaultId,
    source.id,
    { parent: trail.at(-1)?.id ?? null, search },
    { enabled: open },
  );
  const rows = entries.data?.pages.flatMap((page) => page.data) ?? [];
  const listRef = useRef<HTMLUListElement>(null);

  // The lit row stays in sight as the arrow keys move it down a long list.
  useEffect(() => {
    listRef.current?.children
      .item(active)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const goTo = (next: Crumb[]) => {
    setTrail(next);
    setSearch("");
    type("");
    setActive(0);
  };

  const choose = (entry: SourceEntry) => {
    if (entry.kind !== "field") {
      goTo([...trail, { id: entry.id, name: entry.name }]);
      return;
    }
    if (!entry.ref) return;
    onPick({
      provider: "keepersecurity",
      ref: entry.ref,
      label: [...trail.map((crumb) => crumb.name), entry.name],
    });
  };

  const close = (next: boolean) => {
    // Each opening starts at the record list.
    if (!next) goTo([]);
    onOpenChange(next);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const by = event.key === "ArrowDown" ? 1 : -1;
      setActive((now) => Math.min(Math.max(now + by, 0), rows.length - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[active];
      if (row) choose(row);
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
            <AppMark
              icon={SOURCE_PROVIDER_INFO.keepersecurity.icon}
              size={20}
            />
            <DialogTitle className="text-sm font-semibold">
              Use a Keeper field
            </DialogTitle>
          </div>
          <DialogDescription className="sr-only">
            Pick a record and a field.
          </DialogDescription>
          <KeeperPath trail={trail} onBack={goTo} />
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

        <div className="min-h-[7rem] flex-1 overflow-y-auto px-1.5 pb-2 sm:max-h-[18rem]">
          {entries.isPending ? (
            <div role="status" aria-label="Loading" className="py-1">
              {["w-28", "w-20", "w-36", "w-16"].map((width) => (
                <div key={width} className="flex items-center gap-2.5 p-2.5">
                  <Skeleton className="size-3.5 shrink-0" />
                  <Skeleton className={cn("h-3.5", width)} />
                </div>
              ))}
            </div>
          ) : entries.isError ? (
            <div
              role="alert"
              className="flex flex-col items-start gap-3 px-3 py-6 text-sm"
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
            <p className="text-muted-foreground px-3 py-6 text-sm">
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
            <ul ref={listRef} id={listId} role="listbox" aria-label={step.noun}>
              {rows.map((row, index) => {
                const Icon = iconOf(row);
                const on = index === active;
                return (
                  <li
                    key={row.id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={on}
                    onClick={() => choose(row)}
                    onMouseMove={() => setActive(index)}
                    className={cn(
                      "flex cursor-pointer items-center gap-2.5 px-2.5 py-2 text-sm",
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
                    <span className="min-w-0 flex-1 truncate">{row.name}</span>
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

/** One step down: a Keeper record. */
interface Crumb {
  id: string;
  name: string;
}

const PARTS = ["record", "field"] as const;

/**
 * The `keeper://record/field` path being made, in mono. The record, once
 * picked, is a button back to the record list; the part being picked is
 * underlined.
 */
const KeeperPath = ({
  trail,
  onBack,
}: {
  trail: readonly Crumb[];
  onBack: (trail: Crumb[]) => void;
}) => (
  <nav
    aria-label="Path"
    className="bg-muted/40 flex items-center gap-1 overflow-hidden px-2.5 py-1.5 font-mono text-[13px]"
  >
    <span className="text-muted-foreground shrink-0">keeper://</span>
    {PARTS.map((part, index) => {
      const crumb = trail[index];
      return (
        <Fragment key={part}>
          {index > 0 ? (
            <span aria-hidden="true" className="text-muted-foreground/50">
              /
            </span>
          ) : null}
          {crumb ? (
            <button
              type="button"
              onClick={() => onBack(trail.slice(0, index))}
              className="hover:text-brand focus-visible:ring-ring/30 max-w-[10rem] truncate outline-none focus-visible:ring-[3px]"
            >
              {crumb.name}
            </button>
          ) : (
            <span
              aria-current={index === trail.length ? "step" : undefined}
              className={cn(
                "shrink-0",
                index === trail.length
                  ? "text-foreground border-brand border-b font-medium"
                  : "text-muted-foreground",
              )}
            >
              {part}
            </span>
          )}
        </Fragment>
      );
    })}
  </nav>
);
