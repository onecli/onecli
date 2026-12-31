"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@onecli/ui/components/alert-dialog";
import { PendingLabel } from "@/lib/components/pending-label";
import { useDeleteOrgRule, useUpdateOrgRule } from "@/hooks/use-v2-org-rules";
import type { OrgRule, OrgRuleUpdate } from "@/lib/api/v2-org-rules";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { appliesTo } from "./rule-words";
import { ruleWriteProblem, type RuleWrite } from "./rule-writes";

/** A change to a rule that alters access, waiting to be confirmed. */
export type RuleChange =
  | { kind: "switch"; rule: OrgRule; enabled: boolean }
  | { kind: "save"; rule: OrgRule; body: OrgRuleUpdate }
  | { kind: "delete"; rule: OrgRule };

/** "Every vault" reads "every vault" mid-sentence; a vault name stays. */
const coversOf = (words: string) =>
  words.startsWith("Every vault") ? `e${words.slice(1)}` : words;

/** The title and sentence of each confirm. Each names the rule and whom it covers. */
export const changeWords = (
  change: RuleChange,
  vaultNames: ReadonlyMap<string, string> = new Map(),
): { title: string; body: string; action: string; busy: string } => {
  const covers = coversOf(appliesTo(change.rule, vaultNames));
  const name = change.rule.name;
  switch (change.kind) {
    case "switch":
      return change.enabled
        ? {
            title: `Switch on ${name}?`,
            body: `It applies to ${covers} again, from each agent's next request.`,
            action: "Switch on",
            busy: "Switching on…",
          }
        : {
            title: `Switch off ${name}?`,
            body: `It stops applying to ${covers} from each agent's next request. Each service's permission still decides.`,
            action: "Switch off",
            busy: "Switching off…",
          };
    case "save":
      return {
        title: `Save ${name}?`,
        body: `The change applies to ${covers} from each agent's next request.`,
        action: "Save",
        busy: "Saving…",
      };
    case "delete":
      return {
        title: `Delete ${name}?`,
        body: `It stops applying to ${covers} from each agent's next request. This cannot be undone.`,
        action: "Delete",
        busy: "Deleting…",
      };
  }
};

export interface ConfirmRuleChangeProps {
  change: RuleChange | null;
  /** Vault names by id, so the confirm names the vaults it covers. */
  vaultNames: ReadonlyMap<string, string>;
  onClose: () => void;
}

/** Every access change waits here until the person confirms it. */
export const ConfirmRuleChange = ({
  change,
  vaultNames,
  onClose,
}: ConfirmRuleChangeProps) => {
  const updateRule = useUpdateOrgRule();
  const deleteRule = useDeleteOrgRule();
  const pending = updateRule.isPending || deleteRule.isPending;
  const failed = change?.kind === "delete" ? deleteRule : updateRule;
  const write: RuleWrite = change?.kind ?? "save";
  const problem = failed.isError ? ruleWriteProblem(failed.error, write) : null;
  const words = change ? changeWords(change, vaultNames) : null;

  const close = (open: boolean) => {
    if (open || pending) return;
    updateRule.reset();
    deleteRule.reset();
    onClose();
  };

  // The button is disabled while a write is out: one click, one write.
  const confirm = () => {
    if (!change || pending) return;
    const sent =
      change.kind === "delete"
        ? deleteRule.mutateAsync(change.rule.id)
        : updateRule.mutateAsync({
            id: change.rule.id,
            body:
              change.kind === "switch"
                ? { enabled: change.enabled }
                : change.body,
          });
    sent
      .then(() => {
        updateRule.reset();
        deleteRule.reset();
        onClose();
      })
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={change !== null} onOpenChange={close}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{words?.title}</AlertDialogTitle>
          <AlertDialogDescription>{words?.body}</AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant={change?.kind === "delete" ? "destructive" : "default"}
            disabled={pending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={pending}
              busy={words?.busy ?? ""}
              idle={words?.action}
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
