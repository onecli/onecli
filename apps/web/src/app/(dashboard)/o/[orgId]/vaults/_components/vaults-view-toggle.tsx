"use client";

import { LayoutGrid, List } from "lucide-react";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";

export const VAULT_VIEWS = ["grid", "list"] as const;
export type VaultView = (typeof VAULT_VIEWS)[number];

/** `?view=` as the page reads it: the grid unless it says list. */
export const vaultViewFrom = (raw: string | null): VaultView =>
  raw === "list" ? "list" : "grid";

export interface VaultsViewToggleProps {
  value: VaultView;
  onChange: (view: VaultView) => void;
}

/** Grid or list. One is always on: a click on the one that is on does nothing. */
export const VaultsViewToggle = ({
  value,
  onChange,
}: VaultsViewToggleProps) => (
  <ToggleGroup
    type="single"
    variant="outline"
    size="sm"
    aria-label="Show vaults as"
    value={value}
    onValueChange={(next) => {
      if (next === "grid" || next === "list") onChange(next);
    }}
  >
    <ToggleGroupItem value="grid" aria-label="Grid">
      <LayoutGrid aria-hidden="true" />
    </ToggleGroupItem>
    <ToggleGroupItem value="list" aria-label="List">
      <List aria-hidden="true" />
    </ToggleGroupItem>
  </ToggleGroup>
);
