"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { useVerifySignup } from "@/hooks/use-agent-signup";
import { refusalText, type AgentSignup } from "@/lib/api/v2-agent-signups";

export interface CodeFormProps {
  organizationId: string;
  onFound: (signup: AgentSignup, userCode: string) => void;
}

/** The first step: type the code the agent showed. */
export const CodeForm = ({ organizationId, onFound }: CodeFormProps) => {
  const [code, setCode] = useState("");
  const fieldId = useId();
  const errorId = useId();
  const verify = useVerifySignup();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const userCode = code.trim();
    if (userCode === "") return;
    verify.mutate(
      { userCode, organizationId },
      { onSuccess: (signup) => onFound(signup, userCode) },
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
            {refusalText(verify.error)}
          </p>
        ) : null}
      </div>
      <Button
        className="self-end max-sm:h-11 max-sm:w-full"
        type="submit"
        loading={verify.isPending}
        disabled={code.trim() === ""}
      >
        {verify.isPending ? "Checking…" : "Continue"}
      </Button>
    </form>
  );
};
