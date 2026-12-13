"use client";

import { useId, useState } from "react";
import { ArrowRight, ChevronsUpDown } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@onecli/ui/components/popover";
import { cn } from "@onecli/ui/lib/utils";
import { SAMPLE_VAULTS, VaultPickerList } from "./vault-picker-list";

export interface MoveFieldsProps {
  from: string;
  /** The vault picked, by id. Unset leaves Move disabled. */
  to?: string;
  moving?: boolean;
  error?: string;
  onCancel?: () => void;
}

/**
 * The move form under the title: From (read only), To (a searchable
 * vault picker without the service's own vault), an error line, then Cancel
 * and a button that names the target vault.
 */
export const MoveFields = ({
  from,
  to: initialTo,
  moving = false,
  error,
  onCancel,
}: MoveFieldsProps) => {
  const [to, setTo] = useState(initialTo);
  const [open, setOpen] = useState(false);
  const toLabelId = useId();
  const options = SAMPLE_VAULTS.filter((v) => v.name !== from);
  const target = options.find((v) => v.id === to);

  return (
    <>
      <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
        <div className="grid gap-1.5">
          <span className="text-muted-foreground text-xs font-medium">
            From
          </span>
          <div className="bg-muted text-muted-foreground flex h-8 items-center rounded-md border px-3 text-sm">
            {from}
          </div>
        </div>
        <ArrowRight aria-hidden className="text-muted-foreground mb-2 size-4" />
        <div className="grid gap-1.5">
          <span
            id={toLabelId}
            className="text-muted-foreground text-xs font-medium"
          >
            To
          </span>
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                role="combobox"
                aria-expanded={open}
                aria-labelledby={toLabelId}
                disabled={moving}
                className="justify-between font-normal"
              >
                <span className={cn(!target && "text-muted-foreground")}>
                  {target?.name ?? "Pick a vault"}
                </span>
                <ChevronsUpDown className="text-muted-foreground" />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-64 p-0" align="start">
              <VaultPickerList
                vaults={options}
                selected={to}
                className="border-0"
                onSelect={(id) => {
                  setTo(id);
                  setOpen(false);
                }}
              />
            </PopoverContent>
          </Popover>
        </div>
      </div>

      {error ? (
        <p role="alert" className="text-destructive-foreground text-sm">
          {error}
        </p>
      ) : null}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" disabled={moving} onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="brand" disabled={!target} loading={moving}>
          {moving ? "Moving..." : target ? `Move to ${target.name}` : "Move"}
        </Button>
      </div>
    </>
  );
};
