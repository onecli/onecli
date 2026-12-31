"use client";

import { Search, X } from "lucide-react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";

/** The longest `q` that `GET /v2/vaults` takes. */
export const VAULT_SEARCH_MAX = 100;

export interface VaultsSearchProps {
  value: string;
  onChange: (value: string) => void;
}

/** The list's search field. It searches vault and service names, on the server. */
export const VaultsSearch = ({ value, onChange }: VaultsSearchProps) => (
  <InputGroup className="bg-card w-full sm:max-w-xs">
    <InputGroupAddon>
      <Search aria-hidden="true" />
    </InputGroupAddon>
    <InputGroupInput
      // Not `type="search"`: that adds the browser's own clear button
      // beside ours.
      type="text"
      role="searchbox"
      aria-label="Search vaults and services"
      placeholder="Search vaults and services"
      autoComplete="off"
      maxLength={VAULT_SEARCH_MAX}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
    {value ? (
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          size="icon-xs"
          aria-label="Clear search"
          onClick={() => onChange("")}
        >
          <X aria-hidden="true" />
        </InputGroupButton>
      </InputGroupAddon>
    ) : null}
  </InputGroup>
);
