"use client";

import { useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { useAuth } from "@/providers/auth-provider";
import { parkReturn } from "@/lib/auth/post-auth-return";

export interface SignInAgainProps {
  /** The code of the link to come back to. */
  code: string;
}

/**
 * The "confirm it's you" of a sign-in with no password to check here (the
 * hosted sign-in, or a Google account on a self-hosted server): sign out,
 * sign in fresh, and come back to this same link to confirm.
 */
export const SignInAgain = ({ code }: SignInAgainProps) => {
  const { signOut } = useAuth();
  const [leaving, setLeaving] = useState(false);
  const [failed, setFailed] = useState(false);

  return (
    <div className="space-y-4">
      <p className="text-muted-foreground text-sm">
        Connecting a terminal needs a sign-in from the last 10 minutes. You will
        come back here to confirm.
      </p>
      {failed && (
        <p role="alert" className="text-destructive text-sm">
          Could not sign you out. Try again.
        </p>
      )}
      <Button
        variant="brand"
        size="lg"
        className="w-full text-base"
        loading={leaving}
        onClick={() => {
          setLeaving(true);
          setFailed(false);
          // The next sign-in comes back to this link, not to the dashboard.
          parkReturn("/auth/cli", new URLSearchParams({ code }));
          // Signing out navigates away, so the button stays busy on success.
          signOut().catch(() => {
            setLeaving(false);
            setFailed(true);
          });
        }}
      >
        {leaving ? "Signing out…" : "Sign in again to confirm"}
      </Button>
    </div>
  );
};
