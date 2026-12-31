"use client";

import { useId, useRef, useState } from "react";
import { ChevronDown, X } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandList,
} from "@onecli/ui/components/command";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@onecli/ui/components/popover";
import { cn } from "@onecli/ui/lib/utils";
import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import {
  PICKER_SEARCH_FROM,
  pickerLines,
  type PickableService,
} from "../session-service-words";
import { ServiceChip } from "./service-chip";
import { ServiceOption } from "./service-option";

/** How many chips the field shows before it counts the rest. */
const FIELD_CHIPS = 6;

export interface ServicesPickerProps {
  /** The field's button, for a label to point at. */
  id: string;
  /** The id of the words that name the field ("Claude Code can use"). */
  labelledBy: string;
  /** Every service a session could be given: the vault's own, then the
   *  shared ones. */
  services: readonly PickableService[];
  /** The catalogue, for an app's mark and name. */
  apps: readonly App[] | undefined;
  /** What the session gets now, as chips. */
  gets: readonly PickableService[];
  /** The ids of the vault's own that are picked. */
  selected: ReadonlySet<string>;
  /** The ids picked now. Every service's id, the shared ones too: the
   *  session gets every one. */
  onChange: (next: ReadonlySet<string>) => void;
  /** The organization's shared services could not be read: the list
   *  holds the vault's own alone, and says so. */
  sharedFailed: boolean;
  /** "Every service" can be chosen. When not, a shared one is shown and
   *  cannot be ticked: only every service brings it. */
  canPickAll: boolean;
  /** The id of the words under the field that say what is wrong with it
   *  (nothing is picked). Null: nothing is. */
  problemId: string | null;
}

/** A search finds a service by a word it holds, as typed. */
const filter = (_value: string, search: string, keywords?: string[]): number =>
  (keywords ?? []).some((word) =>
    word.toLowerCase().includes(search.trim().toLowerCase()),
  )
    ? 1
    : 0;

/**
 * What a session gets, as a field of chips: each of the vault's own ends
 * in an x, and the x at the end takes them all out. A click anywhere on
 * the field opens the list under it, at its width, to pick and unpick
 * with the pointer or the keys (arrows, then Enter or Space), searched
 * once the list is long. Each pick shows in the chips, and in the command
 * or the prompt, at once.
 */
export const ServicesPicker = ({
  id,
  labelledBy,
  services,
  apps,
  gets,
  selected,
  onChange,
  sharedFailed,
  canPickAll,
  problemId,
}: ServicesPickerProps) => {
  const summaryId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const searchable = services.length >= PICKER_SEARCH_FROM;
  const shown = gets.slice(0, FIELD_CHIPS);
  const rest = gets.length - shown.length;
  const got = new Set(gets.map((service) => service.id));
  const removable = gets.some((service) => service.shared === undefined);
  const nameOf = (service: PickableService) =>
    pickerLines(
      service,
      service.kind === "app" ? appById(apps, service.app) : null,
    ).title;

  const toggle = (service: PickableService) => {
    // A shared one comes only with every service: picking it picks every
    // one, and taking it out names the vault's own alone.
    if (service.shared !== undefined) {
      if (!canPickAll) return;
      onChange(
        got.has(service.id)
          ? new Set(selected)
          : new Set(services.map((one) => one.id)),
      );
      return;
    }
    const next = new Set(selected);
    if (next.has(service.id)) next.delete(service.id);
    else next.add(service.id);
    onChange(next);
  };
  // The x that was pressed is gone with its chip: the keyboard goes back
  // to the field, never to the page under the dialog.
  const remove = (ids: readonly string[]) => {
    const next = new Set(selected);
    for (const id of ids) next.delete(id);
    onChange(next);
    triggerRef.current?.focus();
  };

  return (
    // Modal: inside the dialog, a list that is not would not scroll with
    // the wheel.
    <Popover
      modal
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        // Each opening starts from the whole list.
        if (!next) setQ("");
      }}
    >
      <PopoverAnchor asChild>
        <div
          className={cn(
            "bg-card dark:bg-input/20 relative flex min-h-9 w-full min-w-0 items-start gap-1 border p-1 transition-[color,border-color,box-shadow]",
            // What is wrong outweighs where the keyboard is: the field
            // stays red while it is focused or open.
            problemId !== null
              ? "border-destructive ring-destructive/20 dark:ring-destructive/40 has-[[data-slot=services-trigger]:focus-visible]:ring-[3px]"
              : "border-input hover:border-foreground/20 has-[[data-slot=services-trigger]:focus-visible]:border-brand/60 has-[[data-slot=services-trigger]:focus-visible]:ring-brand/15 has-[[data-slot=services-trigger]:focus-visible]:ring-[3px]",
            open &&
              (problemId !== null
                ? "ring-[3px]"
                : "border-brand/60 ring-brand/15 ring-[3px]"),
          )}
        >
          {/* The whole field is the button: the chips lie over it and let
              a click through, all but their x. */}
          <PopoverTrigger asChild>
            <button
              ref={triggerRef}
              id={id}
              type="button"
              data-slot="services-trigger"
              aria-labelledby={`${labelledBy} ${summaryId}`}
              aria-describedby={problemId ?? undefined}
              className="absolute inset-0 outline-none"
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown") return;
                event.preventDefault();
                setOpen(true);
              }}
            >
              <span id={summaryId} className="sr-only">
                {gets.length === 0 ? "nothing" : gets.map(nameOf).join(", ")}
              </span>
            </button>
          </PopoverTrigger>
          <span className="pointer-events-none relative flex min-w-0 flex-1 flex-wrap items-center gap-1 [&_button]:pointer-events-auto">
            {shown.map((service) => (
              <ServiceChip
                key={service.id}
                service={service}
                apps={apps}
                className="h-7"
                onRemove={
                  // A shared one comes with every service, never alone.
                  service.shared === undefined
                    ? () => remove([service.id])
                    : undefined
                }
              />
            ))}
            {rest > 0 ? (
              <span className="text-muted-foreground px-1 text-xs leading-7">
                +{rest}
              </span>
            ) : null}
            {gets.length === 0 ? (
              <span className="text-muted-foreground px-1.5 text-sm leading-7">
                Pick services
              </span>
            ) : null}
          </span>
          <span className="pointer-events-none relative flex h-7 shrink-0 items-center [&_button]:pointer-events-auto">
            {removable ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Remove all"
                className="text-muted-foreground"
                onClick={() => remove([...selected])}
              >
                <X aria-hidden="true" className="size-3.5" />
              </Button>
            ) : null}
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "text-muted-foreground mx-1 size-4 transition-transform",
                open && "rotate-180",
              )}
            />
          </span>
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        aria-label="Choose services"
        className="flex max-h-(--radix-popover-content-available-height) w-(--radix-popover-trigger-width) flex-col overflow-hidden p-0"
        onOpenAutoFocus={(event) => {
          // The search when there is one, else the list itself: the
          // arrows then move through it, and Enter or Space picks.
          const content = event.currentTarget;
          if (!(content instanceof HTMLElement)) return;
          const first = content.querySelector<HTMLElement>(
            "[cmdk-input], [cmdk-list]",
          );
          if (!first) return;
          event.preventDefault();
          first.focus();
        }}
      >
        <Command
          loop
          // The search's name: cmdk points the input at it.
          label="Search services"
          filter={filter}
          className="min-h-0 flex-1"
          onKeyDown={(event) => {
            // Space picks, as in any list of choices: in the search it is
            // a space.
            if (event.key !== " " || event.target instanceof HTMLInputElement)
              return;
            event.preventDefault();
            event.currentTarget
              .querySelector<HTMLElement>('[cmdk-item][data-selected="true"]')
              ?.click();
          }}
        >
          {searchable ? (
            <CommandInput
              placeholder="Search services"
              value={q}
              onValueChange={setQ}
            />
          ) : null}
          {/* cmdk names the list by `label`, over any aria-label. */}
          <CommandList label="Services" className="max-h-68 p-1 outline-none">
            <CommandEmpty className="text-muted-foreground px-3 py-4 text-sm break-words">
              No service has &ldquo;{q.trim()}&rdquo; in its name.
            </CommandEmpty>
            {services.map((service) => (
              <ServiceOption
                key={service.id}
                service={service}
                apps={apps}
                checked={got.has(service.id)}
                disabled={service.shared !== undefined && !canPickAll}
                onToggle={() => toggle(service)}
              />
            ))}
          </CommandList>
          {sharedFailed ? (
            <p className="text-muted-foreground border-t px-3 py-2 text-xs">
              Could not load the services shared with this vault.
            </p>
          ) : null}
        </Command>
      </PopoverContent>
    </Popover>
  );
};
