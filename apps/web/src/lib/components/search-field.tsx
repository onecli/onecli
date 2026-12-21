"use client";

import { Search, X } from "lucide-react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";

export interface SearchFieldProps {
  /** The field's name, and the words in it while it is empty: "Search
   *  sessions". */
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** The longest search the list takes. */
  maxLength: number;
}

/**
 * A list's search field: what is typed goes to the list, which asks its
 * API once typing rests (`useDebouncedSearch`). It has a button that
 * clears it, and is as wide as the place it is given. As tall as a button
 * and a filter, which it stands on one line with.
 */
export const SearchField = ({
  label,
  value,
  onChange,
  maxLength,
}: SearchFieldProps) => (
  <InputGroup className="bg-card h-8 w-full">
    <InputGroupAddon>
      <Search aria-hidden="true" />
    </InputGroupAddon>
    <InputGroupInput
      type="text"
      role="searchbox"
      aria-label={label}
      placeholder={label}
      autoComplete="off"
      maxLength={maxLength}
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
