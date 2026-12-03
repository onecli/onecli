"use client";

import { Search, X } from "lucide-react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { AGENT_SEARCH_MAX } from "@/lib/api/v2-agents";

export interface AgentsSearchProps {
  value: string;
  onChange: (value: string) => void;
}

/** The agent list's search field. It searches agent names, on the server. */
export const AgentsSearch = ({ value, onChange }: AgentsSearchProps) => (
  <InputGroup className="bg-card w-full sm:max-w-xs">
    <InputGroupAddon>
      <Search aria-hidden="true" />
    </InputGroupAddon>
    <InputGroupInput
      type="text"
      role="searchbox"
      aria-label="Search agents"
      placeholder="Search agents"
      autoComplete="off"
      maxLength={AGENT_SEARCH_MAX}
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
