"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { useConfirmItsYou } from "@/hooks/use-keys";
import { confirmProblem } from "./key-words";

export interface ConfirmItsYouProps {
  /**
   * True when this sign-in has a password the server can check. False
   * skips the field: the only way to confirm is to sign in again.
   */
  canCheckPassword: boolean;
  /** The key is being made, after the password checked out. */
  busy: boolean;
  /** The password checked out. */
  onConfirmed: () => void;
  /** The person chose to sign in again. */
  onSignInAgain: () => void;
  onBack: () => void;
}

/**
 * "Confirm it's you", the step between "Create key" and the key when the
 * server wants proof that the person is still the one at the keyboard.
 */
export const ConfirmItsYou = ({
  canCheckPassword,
  busy,
  onConfirmed,
  onSignInAgain,
  onBack,
}: ConfirmItsYouProps) => {
  const [password, setPassword] = useState("");
  const confirmItsYou = useConfirmItsYou();
  const fieldId = useId();
  const errorId = useId();
  const outcome = confirmItsYou.isError
    ? confirmProblem(confirmItsYou.error)
    : null;
  const error = outcome?.kind === "retry" ? outcome.message : null;
  const pending = confirmItsYou.isPending || busy;

  // No password to check: this sign-in has none, or this person has none
  // (they sign in through another service). A new sign-in confirms it's
  // them, on every server.
  if (!canCheckPassword || outcome?.kind === "sign-in-again")
    return (
      <div className="flex flex-col gap-5">
        <p className="text-muted-foreground text-sm">
          Making a key needs a sign-in from the last 10 minutes. Sign in again,
          then come back to API keys: the name and choices you made are kept in
          this tab.
        </p>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onBack}>
            Back
          </Button>
          <Button type="button" onClick={onSignInAgain}>
            Sign in again
          </Button>
        </DialogFooter>
      </div>
    );

  return (
    <form
      noValidate
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!password || pending) return;
        confirmItsYou
          .mutateAsync(password)
          .then(() => {
            setPassword("");
            confirmItsYou.reset();
            onConfirmed();
          })
          // The refusal is drawn from `confirmItsYou.error` above.
          .catch(() => setPassword(""));
      }}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor={fieldId}>Your password</Label>
        <Input
          id={fieldId}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
            if (confirmItsYou.isError) confirmItsYou.reset();
          }}
          autoFocus
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
        />
        {error ? (
          <p id={errorId} role="alert" className="text-destructive text-sm">
            {error}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onBack}
          disabled={pending}
        >
          Back
        </Button>
        <Button type="submit" loading={pending} disabled={!password && !busy}>
          {busy
            ? "Creating…"
            : confirmItsYou.isPending
              ? "Checking…"
              : "Confirm"}
        </Button>
      </DialogFooter>
    </form>
  );
};
