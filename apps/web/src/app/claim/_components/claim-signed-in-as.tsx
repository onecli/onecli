"use client";

import { useMe } from "@/hooks/use-me";

/**
 * Who the agent's machine would act as: the address signed in. A sign-up
 * bound to an address only answers to that one, so the person sees which
 * of theirs this is. A failed read only hides the line.
 */
export const ClaimSignedInAs = () => {
  const email = useMe().data?.user.email;
  if (!email) return null;
  return (
    <p className="text-muted-foreground text-xs wrap-anywhere">
      Signed in as{" "}
      <span className="text-foreground font-medium" translate="no">
        {email}
      </span>
    </p>
  );
};
