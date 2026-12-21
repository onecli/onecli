"use client";

import { useState } from "react";
import { useVerifySignup } from "@/hooks/use-signup-claim";
import { useWrongCodeLock } from "@/hooks/use-wrong-code-lock";
import { refusalText } from "@/lib/api/v2-client";
import type { SignupClaim } from "@/lib/api/v2-signups";
import { CodeEntryForm } from "@/lib/components/code-entry-form";
import { isNotFound } from "@/lib/screens/refusals";
import { NO_SUCH_CODE } from "./claim-words";

export interface ClaimCodeFormProps {
  onFound: (signup: SignupClaim, code: string) => void;
}

/**
 * The step of a person who came by the mailed link, which holds no token:
 * they type the code their agent shows. The API finds the sign-up bound to
 * the address they signed in with, counts a wrong code, and locks the
 * field after too many.
 */
export const ClaimCodeForm = ({ onFound }: ClaimCodeFormProps) => {
  const [code, setCode] = useState("");
  const verify = useVerifySignup();
  // Too many wrong codes: the API says how long to wait.
  const { locked, lockFrom } = useWrongCodeLock();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const typed = code.trim();
    if (typed === "" || locked) return;
    verify.mutate(typed, {
      onSuccess: (signup) => onFound(signup, typed),
      onError: lockFrom,
    });
  };

  return (
    <CodeEntryForm
      label="Enter the code your agent shows"
      code={code}
      onCodeChange={setCode}
      onSubmit={submit}
      problem={
        // One sentence for every code that finds nothing: wrong, claimed,
        // over, or bound to another address. The page does not say which.
        verify.isError
          ? isNotFound(verify.error)
            ? NO_SUCH_CODE
            : refusalText(verify.error)
          : null
      }
      pending={verify.isPending}
      locked={locked}
    />
  );
};
