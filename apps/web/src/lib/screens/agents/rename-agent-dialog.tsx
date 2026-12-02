"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { useRenameAgent } from "@/hooks/use-connected-agents";
import type { ConnectedAgent } from "@/lib/api/v2-agents";
import { V2ApiError } from "@/lib/api/v2-client";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";

export interface RenameAgentDialogProps {
  agent: Pick<ConnectedAgent, "id" | "name">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

/** The API's longest agent name. */
export const AGENT_NAME_MAX = 64;

/** Why a name cannot be saved, or null when it can. The API checks the
 *  same rule, and its answer wins. */
export const agentNameProblem = (raw: string): string | null => {
  const name = raw.trim();
  if (name === "") return "Give the agent a name.";
  if (name.length > AGENT_NAME_MAX)
    return `Use at most ${AGENT_NAME_MAX} characters.`;
  // Control characters: the API refuses them too.
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code < 0xa0))
      return "Use letters, digits, spaces and punctuation only.";
  }
  return null;
};

const refusalWords = (error: unknown): string =>
  isNotYours(error)
    ? "This agent is no longer here, or you can no longer manage it."
    : error instanceof V2ApiError &&
        (error.status === 409 || error.status === 422)
      ? error.message
      : "Could not rename the agent. Try again.";

/** "Rename agent", from the agent's page. A taken name (409) and a
 *  name the API refuses (422) show the API's own words. */
export const RenameAgentDialog = ({
  agent,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: RenameAgentDialogProps) => {
  const rename = useRenameAgent();
  const [name, setName] = useState(agent.name);
  const [invalid, setInvalid] = useState<string | null>(null);
  const fieldId = useId();
  const errorId = useId();
  const error = invalid ?? (rename.isError ? refusalWords(rename.error) : null);
  const requestId = rename.isError ? requestIdOf(rename.error) : null;

  const close = (next: boolean) => {
    if (rename.isPending) return;
    if (!next) {
      rename.reset();
      setInvalid(null);
    } else {
      setName(agent.name);
    }
    onOpenChange(next);
  };

  const submit = () => {
    if (rename.isPending) return;
    const found = agentNameProblem(name);
    setInvalid(found);
    if (found) return;
    const next = name.trim();
    if (next === agent.name) return close(false);
    rename
      .mutateAsync({ id: agent.id, name: next })
      .then(() => {
        rename.reset();
        onOpenChange(false);
      })
      .catch(() => undefined);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Rename agent</DialogTitle>
          <DialogDescription>
            The agent stays connected. Only its name in OneCLI changes.
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor={fieldId}>Name</Label>
            <Input
              id={fieldId}
              value={name}
              maxLength={AGENT_NAME_MAX}
              autoComplete="off"
              aria-invalid={error !== null}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => {
                setName(event.target.value);
                setInvalid(null);
                rename.reset();
              }}
            />
            {error ? (
              <p id={errorId} role="alert" className="text-destructive text-sm">
                {error}
                <RequestIdLine requestId={requestId} />
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={rename.isPending}
              onClick={() => close(false)}
            >
              Cancel
            </Button>
            <Button type="submit" loading={rename.isPending}>
              {rename.isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
