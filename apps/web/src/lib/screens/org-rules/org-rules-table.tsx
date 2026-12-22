"use client";

import { Ban, Check, Hand, MoreHorizontal } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import { Switch } from "@onecli/ui/components/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import type { OrgRule } from "@/lib/api/v2-org-rules";
import type { RuleChange } from "./confirm-rule-change";
import {
  DOES_LABEL,
  appliesTo,
  doesOf,
  limitText,
  targetsText,
} from "./rule-words";

const DOES_ICON = { allow: Check, ask: Hand, never: Ban } as const;

export interface OrgRulesTableProps {
  rules: OrgRule[];
  /** Vault names by id, for "Applies to". */
  vaultNames: ReadonlyMap<string, string>;
  onEdit: (rule: OrgRule) => void;
  /** A switch or a delete: confirmed before anything is sent. */
  onChange: (change: RuleChange) => void;
}

/** The organization's rules, first read first, as the API orders them. */
export const OrgRulesTable = ({
  rules,
  vaultNames,
  onEdit,
  onChange,
}: OrgRulesTableProps) => (
  <div className="bg-card rounded-lg border">
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="pl-4">Rule</TableHead>
          <TableHead>Applies to</TableHead>
          <TableHead>Does</TableHead>
          <TableHead>Limit</TableHead>
          <TableHead>On</TableHead>
          <TableHead className="w-12 pr-4">
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rules.map((rule) => {
          const does = doesOf(rule);
          const Icon = DOES_ICON[does];
          return (
            <TableRow
              key={rule.id}
              className={rule.enabled ? undefined : "opacity-60"}
            >
              <TableCell className="max-w-72 pl-4">
                <span className="block truncate font-medium" title={rule.name}>
                  {rule.name}
                </span>
                <span className="text-muted-foreground block truncate font-mono text-xs">
                  {targetsText(rule)}
                </span>
              </TableCell>
              <TableCell className="max-w-56 truncate text-sm">
                {appliesTo(rule, vaultNames)}
              </TableCell>
              <TableCell>
                <Badge variant={does}>
                  <Icon aria-hidden="true" />
                  {DOES_LABEL[does]}
                </Badge>
              </TableCell>
              <TableCell className="text-sm tabular-nums">
                {limitText(rule) ?? (
                  <span className="text-muted-foreground">None</span>
                )}
              </TableCell>
              <TableCell>
                <Switch
                  checked={rule.enabled}
                  aria-label={`${rule.name} on`}
                  onCheckedChange={(enabled) =>
                    onChange({ kind: "switch", rule, enabled })
                  }
                />
              </TableCell>
              <TableCell className="pr-4 text-right">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Actions for ${rule.name}`}
                    >
                      <MoreHorizontal aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => onEdit(rule)}>
                      Edit
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => onChange({ kind: "delete", rule })}
                    >
                      Delete
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  </div>
);
