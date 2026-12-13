"use client";

import { useId, useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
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
import { cn } from "@onecli/ui/lib/utils";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { useDebouncedSearch } from "@/hooks/use-debounced-search";
import { useVaultPicker } from "@/hooks/use-vaults";
import type { Vault } from "@/lib/api/v2-vaults";
import {
  sharedNameIds,
  vaultSecondLine,
} from "@/lib/screens/vaults/shared-names";

/** A picked vault: what its field shows, and its image when the vault
 *  came from a read that has it. Its colour is null only where the
 *  screen does not know it (a muted tile). */
export type PickedVault = Pick<Vault, "id" | "name"> & {
  color: Vault["color"] | null;
} & Partial<Pick<Vault, "logoUrl">>;

export interface VaultPickerProps {
  /** The id of the label that names the field ("To"). */
  labelledBy: string;
  value: PickedVault | null;
  onChange: (vault: PickedVault) => void;
  /** A vault to leave out: the one the service is already in. */
  exclude?: string;
  /** The words on the field while no vault is picked. */
  placeholder?: string;
  disabled?: boolean;
  /**
   * A first choice that picks no vault ("All vaults", for a filter). The
   * field shows its label while no vault is picked, and it is offered
   * until a search is typed.
   */
  anyChoice?: { label: string; onPick: () => void };
  /** Classes for the field, to size it where it sits. */
  className?: string;
}

/** The longest `q` that `GET /v2/vaults` takes. */
const SEARCH_MAX = 100;

/** The value of the `anyChoice` row in the list: never a vault's id. */
const ANY = "vault-picker:any";

/**
 * Pick one vault. The list is the API's own search (`GET /v2/vaults?q=`),
 * its first results only: an organization may have hundreds of vaults, and
 * typing finds the rest. Nothing is filtered in the browser.
 */
export const VaultPicker = ({
  labelledBy,
  value,
  onChange,
  exclude,
  placeholder = "Pick a vault",
  disabled = false,
  anyChoice,
  className,
}: VaultPickerProps) => {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState("");
  const [typed, type] = useDebouncedSearch({
    committed: asked,
    normalize: (text) => text.trim().slice(0, SEARCH_MAX),
    commit: setAsked,
  });
  const [active, setActive] = useState("");
  const listId = useId();

  const vaults = useVaultPicker(asked, { enabled: open });
  const options = vaults.data?.data.filter((vault) => vault.id !== exclude);
  const shared = sharedNameIds(options ?? []);
  // A search is for finding a vault: the choice of none waits until the
  // field is empty again, so Enter picks what was typed for.
  const offerAny = anyChoice !== undefined && typed === "";
  const choices = [
    ...(offerAny ? [ANY] : []),
    ...(options ?? []).map((vault) => vault.id),
  ];
  // The option the arrow keys are on. A search replaces the list, and the
  // option that was active may not be in the answer: the first one is then,
  // so Enter always picks something the person can see.
  const activeId = choices.includes(active) ? active : (choices[0] ?? "");
  const shownName = value?.name ?? anyChoice?.label;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        // Each opening starts from the whole list.
        if (!next) type("");
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-labelledby={labelledBy}
          disabled={disabled}
          className={cn(
            "h-10 w-full justify-between gap-2 font-normal",
            className,
          )}
        >
          {value ? (
            <VaultTile
              name={value.name}
              logoUrl={value.logoUrl}
              color={value.color}
              size="sm"
            />
          ) : null}
          <span
            className={cn(
              "flex-1 truncate text-left",
              shownName === undefined && "text-muted-foreground",
            )}
          >
            {shownName ?? placeholder}
          </span>
          <ChevronsUpDown
            aria-hidden="true"
            className="text-muted-foreground"
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-0" align="start" aria-label="Vaults">
        {/* The input takes its name from `label`: cmdk points it there. */}
        <Command
          shouldFilter={false}
          label="Find a vault"
          value={activeId}
          onValueChange={setActive}
        >
          <CommandInput
            placeholder="Find a vault"
            value={typed}
            onValueChange={type}
          />
          <CommandList id={listId} aria-busy={vaults.isFetching}>
            {vaults.isError ? (
              <div role="alert" className="grid gap-2 p-3 text-sm">
                Could not load your vaults.
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void vaults.refetch()}
                >
                  Try again
                </Button>
              </div>
            ) : options === undefined ? (
              <p className="text-muted-foreground p-3 text-sm">
                Loading vaults…
              </p>
            ) : (
              <>
                <CommandEmpty>No vault matches.</CommandEmpty>
                {offerAny ? (
                  <CommandGroup>
                    <CommandItem
                      value={ANY}
                      onSelect={() => {
                        anyChoice.onPick();
                        setOpen(false);
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {anyChoice.label}
                      </span>
                      <Check
                        aria-hidden="true"
                        className={cn(
                          "size-4",
                          value === null ? "opacity-100" : "opacity-0",
                        )}
                      />
                    </CommandItem>
                  </CommandGroup>
                ) : null}
                {options.length > 0 ? (
                  <CommandGroup>
                    {options.map((vault) => {
                      const second = vaultSecondLine(vault, shared);
                      return (
                        <CommandItem
                          key={vault.id}
                          // The id, not the name: two vaults may share one.
                          value={vault.id}
                          onSelect={() => {
                            onChange({
                              id: vault.id,
                              name: vault.name,
                              logoUrl: vault.logoUrl,
                              color: vault.color,
                            });
                            setOpen(false);
                            type("");
                          }}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{vault.name}</span>
                            {second !== null ? (
                              <span className="text-muted-foreground block truncate font-mono text-xs">
                                {second}
                              </span>
                            ) : null}
                          </span>
                          <Check
                            aria-hidden="true"
                            className={cn(
                              "size-4",
                              value?.id === vault.id
                                ? "opacity-100"
                                : "opacity-0",
                            )}
                          />
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ) : null}
                {vaults.data?.nextCursor ? (
                  <p className="text-muted-foreground border-t px-3 py-2 text-xs">
                    Type to find a vault that is not listed.
                  </p>
                ) : null}
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
};
