"use client";

import { useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { Label } from "@onecli/ui/components/label";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { Switch } from "@onecli/ui/components/switch";
import type { PermissionLevel } from "./permission-control";
import { PermissionToolRow } from "./permission-tool-row";

export interface ToolGroup {
  title: string;
  tools: { name: string; description: string; level: PermissionLevel }[];
}

/** Sample tools for the gallery, grouped as the drawer groups them today. */
export const SAMPLE_GROUPS: ToolGroup[] = [
  {
    title: "Read-only",
    tools: [
      {
        name: "list_charges",
        description: "List charges and their status",
        level: "allow",
      },
      {
        name: "get_customer",
        description: "Read one customer",
        level: "allow",
      },
    ],
  },
  {
    title: "Write / delete",
    tools: [
      {
        name: "create_refund",
        description: "Refund all or part of a charge",
        level: "ask",
      },
      {
        name: "delete_customer",
        description: "Delete a customer for good",
        level: "never",
      },
    ],
  },
];

const LEVEL_WORDS: Record<PermissionLevel, string> = {
  allow: "Always allow",
  ask: "Needs approval",
  never: "Never",
};

export interface WhatAgentsMayDoProps {
  vault: string;
  groups?: ToolGroup[];
  /** Agents may use the service at all. Off dims every row. */
  enabled?: boolean;
  /** Start with a change made, to show the Save and Cancel footer. */
  dirty?: boolean;
  saving?: boolean;
  error?: string;
  loading?: boolean;
  readOnly?: boolean;
}

/**
 * What agents may do with one service. The switch for the whole
 * service, one group menu and the rows per group, a tool search, the note
 * naming the vault, and Save and Cancel once something changed.
 */
export const WhatAgentsMayDo = ({
  vault,
  groups = SAMPLE_GROUPS,
  enabled: initialEnabled = true,
  dirty = false,
  saving = false,
  error,
  loading = false,
  readOnly = false,
}: WhatAgentsMayDoProps) => {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [levels, setLevels] = useState<Record<string, PermissionLevel>>(() =>
    Object.fromEntries(
      groups.flatMap((g) => g.tools.map((t) => [t.name, t.level])),
    ),
  );
  const [changed, setChanged] = useState(dirty);
  const [query, setQuery] = useState("");

  const set = (names: string[], level: PermissionLevel) => {
    setLevels((prev) => ({
      ...prev,
      ...Object.fromEntries(names.map((n) => [n, level])),
    }));
    setChanged(true);
  };

  const rowsOff = !enabled || readOnly || saving;

  return (
    <section
      aria-label="What agents may do"
      className="bg-card w-full max-w-xl rounded-lg border"
    >
      <header className="flex items-center gap-3 border-b px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium">What agents may do</h3>
          <p className="text-muted-foreground text-xs">
            Applies to every agent session on {vault}, on its next request.
          </p>
        </div>
        <Label className="text-muted-foreground gap-2 text-xs font-normal">
          Agent sessions may use this service
          <Switch
            checked={enabled}
            disabled={readOnly || loading}
            onCheckedChange={(on) => {
              setEnabled(on);
              setChanged(true);
            }}
          />
        </Label>
      </header>

      <div className="border-b px-3 py-2">
        <InputGroup className="h-8">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            placeholder="Find a tool"
            aria-label="Find a tool"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={loading}
          />
        </InputGroup>
      </div>

      {loading ? (
        <div className="space-y-2 p-3" aria-busy>
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center gap-4">
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-32" />
                <Skeleton className="h-3 w-48" />
              </div>
              <Skeleton className="h-8 w-24" />
            </div>
          ))}
        </div>
      ) : (
        groups.map((group) => {
          const tools = group.tools.filter((t) =>
            t.name.includes(query.trim().toLowerCase()),
          );
          if (tools.length === 0) return null;
          const values = new Set(tools.map((t) => levels[t.name]));
          const [only] = values;
          const summary =
            values.size === 1 && only ? LEVEL_WORDS[only] : "Mixed";
          return (
            <div key={group.title} className="border-b last:border-b-0">
              <div className="bg-muted/50 flex items-center justify-between px-3 py-1.5">
                <h4 className="text-muted-foreground text-xs font-medium">
                  {group.title}
                </h4>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild disabled={rowsOff}>
                    <Button variant="ghost" size="xs">
                      {summary}
                      <ChevronDown />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {(["allow", "ask", "never"] as const).map((level) => (
                      <DropdownMenuItem
                        key={level}
                        onSelect={() =>
                          set(
                            tools.map((t) => t.name),
                            level,
                          )
                        }
                      >
                        Set all to {LEVEL_WORDS[level]}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              <ul className="divide-border-soft divide-y">
                {tools.map((tool) => (
                  <PermissionToolRow
                    key={tool.name}
                    name={tool.name}
                    description={tool.description}
                    value={levels[tool.name] ?? tool.level}
                    disabled={rowsOff}
                    onValueChange={(level) => set([tool.name], level)}
                  />
                ))}
              </ul>
            </div>
          );
        })
      )}

      {readOnly ? (
        <p className="text-muted-foreground border-t px-3 py-2 text-xs">
          Only vault admins can change this.
        </p>
      ) : null}

      {changed && !readOnly ? (
        <footer className="flex items-center justify-end gap-2 border-t px-3 py-2.5">
          {error ? (
            <p
              role="alert"
              className="text-destructive-foreground mr-auto text-xs"
            >
              {error}
            </p>
          ) : null}
          <Button variant="outline" size="sm" disabled={saving}>
            Cancel
          </Button>
          <Button variant="brand" size="sm" loading={saving}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </footer>
      ) : null}
    </section>
  );
};
