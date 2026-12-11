"use client";

import { Search, X } from "lucide-react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { SESSION_SEARCH_MAX } from "@/lib/api/v2-agent-sessions";

export interface SessionsSearchProps {
  value: string;
  onChange: (value: string) => void;
}

/** The session list's search field. It searches session names, on the
 *  server. */
export const SessionsSearch = ({ value, onChange }: SessionsSearchProps) => (
  <InputGroup className="bg-card w-full sm:max-w-xs">
    <InputGroupAddon>
      <Search aria-hidden="true" />
    </InputGroupAddon>
    <InputGroupInput
      type="text"
      role="searchbox"
      aria-label="Search sessions"
      placeholder="Search sessions"
      autoComplete="off"
      maxLength={SESSION_SEARCH_MAX}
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
