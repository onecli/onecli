"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { SettingsLine } from "@/lib/screens/settings/settings-line";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useOrgRules } from "@/hooks/use-v2-org-rules";
import { useVaultNames } from "@/hooks/use-v2-activity";
import type { OrgRule } from "@/lib/api/v2-org-rules";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ConfirmRuleChange, type RuleChange } from "./confirm-rule-change";
import { OrgRulesTable } from "./org-rules-table";
import { RuleDialog } from "./rule-dialog";

/** Which dialog is open: none, a new rule, or one rule's edit. */
type Editing = { rule: OrgRule | null; key: number } | null;

/**
 * Settings > Organization > Rules, on `/v2/org/rules`. Who may see it is
 * the API's answer: a person it refuses sees "not found", the same as an
 * id that does not exist.
 */
export const OrgRulesPage = () => {
  const rules = useOrgRules();
  const vaults = useVaultNames();
  const vaultNames = new Map(
    (vaults.data ?? []).map(({ id, name }) => [id, name]),
  );
  const [editing, setEditing] = useState<Editing>(null);
  const [change, setChange] = useState<RuleChange | null>(null);
  // A new key per open, so each dialog starts from its own rule.
  const [opened, setOpened] = useState(0);

  const open = (rule: OrgRule | null) => {
    setOpened((n) => n + 1);
    setEditing({ rule, key: opened + 1 });
  };

  if (rules.isError && isNotYours(rules.error)) return <ScreenNotFound />;

  const newRule = (
    <Button onClick={() => open(null)}>
      <Plus aria-hidden="true" />
      New rule
    </Button>
  );

  const body = () => {
    if (rules.isPending)
      return (
        <div className="flex flex-col gap-2" aria-busy="true">
          <span className="sr-only">Loading the rules</span>
          {[0, 1, 2].map((n) => (
            <Skeleton key={n} className="h-12 w-full" />
          ))}
        </div>
      );
    if (rules.isError)
      return (
        <ScreenError
          title="Could not load the rules"
          requestId={requestIdOf(rules.error)}
          onRetry={() => void rules.refetch()}
          retrying={rules.isFetching}
        />
      );
    if (rules.data.data.length === 0)
      return (
        <Empty className="bg-card rounded-lg border">
          <EmptyHeader>
            <EmptyTitle>No organization rules</EmptyTitle>
            <EmptyDescription>
              Each service&apos;s permission decides on its own.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>{newRule}</EmptyContent>
        </Empty>
      );
    return (
      <div className="flex flex-col gap-2">
        <OrgRulesTable
          vaultNames={vaultNames}
          rules={rules.data.data}
          onEdit={(rule) => open(rule)}
          onChange={setChange}
        />
        <p className="text-muted-foreground text-xs">
          Changes apply on each agent&apos;s next request.
        </p>
      </div>
    );
  };

  return (
    <div className="flex flex-1 flex-col gap-6">
      <SettingsLine
        action={rules.isSuccess && rules.data.data.length > 0 ? newRule : null}
      >
        Rules on top of every vault&apos;s permissions. The strictest one wins:
        a rule can block or ask, never allow more.
      </SettingsLine>
      {body()}
      {editing ? (
        <RuleDialog
          key={editing.key}
          rule={editing.rule}
          open
          onOpenChange={(next) => {
            if (!next) setEditing(null);
          }}
          onSave={(rule, body) => setChange({ kind: "save", rule, body })}
        />
      ) : null}
      <ConfirmRuleChange
        change={change}
        vaultNames={vaultNames}
        onClose={() => setChange(null)}
      />
    </div>
  );
};
