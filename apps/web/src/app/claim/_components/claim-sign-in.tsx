"use client";

import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { parkReturn } from "@/lib/auth/post-auth-return";
import { CLAIM_PATH } from "@/lib/navigation";

export interface ClaimSignInProps {
  /** What to do before signing in. None: the card above says enough. */
  note?: string;
}

/**
 * The step for a person who is not signed in: sign in or sign up the
 * normal way, and come back to this page. Only the page's path is parked
 * for the return. The link's token never goes with it.
 */
export const ClaimSignIn = ({ note }: ClaimSignInProps) => (
  <div className="flex flex-col gap-3 p-5">
    {note ? <p className="text-sm text-balance">{note}</p> : null}
    <Button asChild variant="brand" className="h-10 w-full max-sm:h-11">
      <Link href="/auth/login" onClick={() => parkReturn(CLAIM_PATH)}>
        Sign in to continue
      </Link>
    </Button>
    <p className="text-muted-foreground text-center text-xs text-balance">
      New to OneCLI? You can create an account on the next page.
    </p>
  </div>
);
