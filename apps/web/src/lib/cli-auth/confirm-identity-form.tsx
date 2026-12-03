"use client";

import { useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { confirmProblem } from "@/lib/screens/keys/key-words";
import { useConfirmIdentity } from "./hooks";

export interface ConfirmIdentityFormProps {
  organizationId: string;
  /** Runs once the password checked out. */
  onConfirmed: () => void;
  /**
   * The person has no password here (they sign in through another
   * service), so the only way to confirm is a new sign-in.
   */
  onNoPassword: () => void;
}

/**
 * "Confirm it's you": a key is about to be made, so the server wants this
 * session's password again (within the last 10 minutes).
 */
export const ConfirmIdentityForm = ({
  organizationId,
  onConfirmed,
  onNoPassword,
}: ConfirmIdentityFormProps) => {
  const [password, setPassword] = useState("");
  const confirmIdentity = useConfirmIdentity();
  const problem = confirmIdentity.isError
    ? confirmProblem(confirmIdentity.error)
    : null;

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!password) return;
        confirmIdentity.mutate(
          { organizationId, password },
          {
            onSuccess: () => {
              setPassword("");
              onConfirmed();
            },
            onError: (error) => {
              if (confirmProblem(error).kind === "sign-in-again") {
                onNoPassword();
              }
            },
          },
        );
      }}
    >
      <div className="flex flex-col gap-1.5 text-left">
        <label
          htmlFor="confirm-identity-password"
          className="text-muted-foreground text-xs font-medium"
        >
          Confirm it&apos;s you
        </label>
        <Input
          id="confirm-identity-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Your password"
        />
        <p className="text-muted-foreground text-xs">
          No password?{" "}
          <Button
            type="button"
            variant="link"
            className="h-auto p-0 text-xs"
            onClick={onNoPassword}
          >
            Sign in again instead
          </Button>
        </p>
      </div>

      {problem?.kind === "retry" && (
        <p role="alert" className="text-destructive text-sm">
          {problem.message}
        </p>
      )}

      <Button
        type="submit"
        variant="brand"
        size="lg"
        className="w-full text-base"
        loading={confirmIdentity.isPending}
        disabled={!password}
      >
        {confirmIdentity.isPending ? "Checking…" : "Confirm and connect"}
      </Button>
    </form>
  );
};
