"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { V2ApiError } from "@/lib/api/v2-client";
import { useWrongCodeLock } from "@/hooks/use-wrong-code-lock";
import { useVerifySessionRequest } from "@/hooks/use-agent-session-request";
import {
  refusalText,
  type AgentSessionRequest,
} from "@/lib/api/v2-agent-session-requests";
import { NO_SUCH_CODE } from "./start-session-words";

export interface CodeFormProps {
  organizationId: string;
  /** The code the link carried, already checked for its shape. "": none. */
  initialCode?: string;
  onFound: (request: AgentSessionRequest, userCode: string) => void;
}

/**
 * The first step: type the code the agent showed. A code the link carried
 * is in the field already, and is still only sent when the person presses
 * Continue: opening a link never looks a code up by itself.
 */
export const CodeForm = ({
  organizationId,
  initialCode = "",
  onFound,
}: CodeFormProps) => {
  const [code, setCode] = useState(initialCode);
  const fieldId = useId();
  const errorId = useId();
  const verify = useVerifySessionRequest();
  // Too many wrong codes: the API says how long to wait.
  const { locked, lockFrom } = useWrongCodeLock();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const userCode = code.trim();
    if (userCode === "" || locked) return;
    verify.mutate(
      { userCode, organizationId },
      {
        onSuccess: (request) => onFound(request, userCode),
        onError: lockFrom,
      },
    );
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <Label htmlFor={fieldId}>Code</Label>
        <Input
          id={fieldId}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="KTRM-DQWX"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={32}
          aria-invalid={verify.isError}
          aria-describedby={verify.isError ? errorId : undefined}
          className="h-11 font-mono text-base tracking-widest uppercase"
        />
        {verify.isError ? (
          <p id={errorId} role="alert" className="text-sm text-destructive">
            {/* One sentence for every code that finds nothing: wrong, over,
                answered or never made. The page does not say which. Only
                the agent can make a new one. */}
            {verify.error instanceof V2ApiError && verify.error.status === 404
              ? NO_SUCH_CODE
              : refusalText(verify.error)}
          </p>
        ) : null}
      </div>
      <Button
        className="self-end max-sm:h-11 max-sm:w-full"
        type="submit"
        loading={verify.isPending}
        disabled={code.trim() === "" || locked}
      >
        {verify.isPending ? "Checking…" : "Continue"}
      </Button>
    </form>
  );
};
