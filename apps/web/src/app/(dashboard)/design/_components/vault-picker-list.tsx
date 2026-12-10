"use client";

import { Check, Lock } from "lucide-react";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@onecli/ui/components/command";
import { cn } from "@onecli/ui/lib/utils";

export interface VaultOption {
  id: string;
  name: string;
  services: number;
  private?: boolean;
}

export const SAMPLE_VAULTS: VaultOption[] = [
  { id: "private", name: "Private", services: 4, private: true },
  { id: "engineering", name: "Engineering", services: 12 },
  { id: "staging", name: "Staging", services: 3 },
  { id: "finance", name: "Finance", services: 7 },
];

export interface VaultPickerListProps {
  vaults?: VaultOption[];
  selected?: string;
  onSelect?: (id: string) => void;
  className?: string;
}

/**
 * The searchable vault list of the combobox recipe (Popover + Command).
 * Shown open in the gallery; in a screen it sits inside a PopoverContent.
 */
export const VaultPickerList = ({
  vaults = SAMPLE_VAULTS,
  selected,
  onSelect,
  className,
}: VaultPickerListProps) => (
  <Command className={cn("rounded-lg border", className)}>
    <CommandInput placeholder="Find a vault" />
    <CommandList>
      <CommandEmpty>No vault matches.</CommandEmpty>
      <CommandGroup>
        {vaults.map((vault) => (
          <CommandItem
            key={vault.id}
            value={vault.name}
            onSelect={() => onSelect?.(vault.id)}
          >
            <span
              aria-hidden
              className="bg-brand-wash text-brand-ink flex size-6 items-center justify-center rounded-md text-xs font-semibold"
            >
              {vault.private ? <Lock className="size-3" /> : vault.name[0]}
            </span>
            <span className="flex-1 truncate">{vault.name}</span>
            <span className="text-muted-foreground text-xs">
              {vault.services} services
            </span>
            <Check
              className={cn(
                "size-4",
                selected === vault.id ? "opacity-100" : "opacity-0",
              )}
            />
          </CommandItem>
        ))}
      </CommandGroup>
    </CommandList>
  </Command>
);
