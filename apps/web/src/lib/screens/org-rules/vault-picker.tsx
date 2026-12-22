"use client";

import { useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Checkbox } from "@onecli/ui/components/checkbox";
import { Input } from "@onecli/ui/components/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@onecli/ui/components/popover";
import { cn } from "@onecli/ui/lib/utils";
import type { Named } from "@/lib/api/v2-usage";

export interface VaultPickerProps {
  /** The vaults to offer, by name. */
  vaults: Named[];
  value: string[];
  onChange: (next: string[]) => void;
  loading?: boolean;
  failed?: boolean;
  invalid?: boolean;
}

/** "Chosen vaults": a searchable checkbox list of the organization's vaults. */
export const VaultPicker = ({
  vaults,
  value,
  onChange,
  loading = false,
  failed = false,
  invalid = false,
}: VaultPickerProps) => {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const chosen = new Set(value);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle
      ? vaults.filter((v) => v.name.toLowerCase().includes(needle))
      : vaults;
  }, [q, vaults]);

  const label =
    value.length === 0
      ? "Choose vaults"
      : value.length === 1
        ? (vaults.find((v) => v.id === value[0])?.name ?? "1 vault")
        : `${value.length} vaults`;

  const toggle = (id: string) =>
    onChange(chosen.has(id) ? value.filter((v) => v !== id) : [...value, id]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          aria-label="Vaults"
          aria-invalid={invalid ? true : undefined}
          className={cn(
            "w-full justify-between font-normal",
            invalid && "border-destructive",
          )}
        >
          {label}
          <ChevronDown aria-hidden="true" className="opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-2">
        <Input
          placeholder="Search vaults"
          aria-label="Search vaults"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="mb-2"
        />
        {loading ? (
          <p className="text-muted-foreground p-2 text-sm">Loading vaults…</p>
        ) : failed ? (
          <p className="text-destructive p-2 text-sm">
            Could not load the vaults. Close and try again.
          </p>
        ) : shown.length === 0 ? (
          <p className="text-muted-foreground p-2 text-sm">No vault matches.</p>
        ) : (
          <ul className="max-h-60 overflow-y-auto">
            {shown.map((vault) => (
              <li key={vault.id}>
                <label className="hover:bg-accent flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm">
                  <Checkbox
                    checked={chosen.has(vault.id)}
                    onCheckedChange={() => toggle(vault.id)}
                  />
                  <span className="truncate">{vault.name}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
};
