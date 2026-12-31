"use client";

import { SESSION_SEARCH_MAX } from "@/lib/api/v2-agent-sessions";
import { SearchField } from "@/lib/components/search-field";

export interface SessionsSearchProps {
  value: string;
  onChange: (value: string) => void;
}

/** The session list's search field. It searches session names, on the
 *  server. */
export const SessionsSearch = ({ value, onChange }: SessionsSearchProps) => (
  <SearchField
    label="Search sessions"
    maxLength={SESSION_SEARCH_MAX}
    value={value}
    onChange={onChange}
  />
);
