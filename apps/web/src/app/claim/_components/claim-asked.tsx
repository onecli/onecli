import type { App } from "@/lib/api/v2-apps";
import type { SignupClaim } from "@/lib/api/v2-signups";
import { ClaimDetails } from "./claim-details";
import { CODE_NOT_YOURS, CODE_QUESTION } from "./claim-words";

export interface ClaimAskedProps {
  signup: SignupClaim;
  /** The catalogue, once the person is signed in: an asked app then shows
   *  its name and mark. */
  apps?: readonly App[];
  /** The person typed the code themselves: there is nothing to compare. */
  typed?: boolean;
}

/**
 * What is asked, shown before any sign-in, kept to what a person needs at
 * a glance: the code to hold against the one their agent shows, and what
 * to do when it is not the same. Everything the agent says of itself waits
 * folded under it (`ClaimDetails`).
 */
export const ClaimAsked = ({
  signup,
  apps,
  typed = false,
}: ClaimAskedProps) => (
  <div className="flex min-w-0 flex-col">
    {typed ? null : (
      // The one thing here that ties this page to the person's own agent:
      // a link sent by someone else shows another code.
      <div className="flex flex-col items-center gap-3 border-b px-5 py-6 text-center">
        <p className="text-sm font-medium text-balance">{CODE_QUESTION}</p>
        <p
          className="font-mono text-3xl font-semibold tracking-[0.2em] break-all ps-[0.2em]"
          translate="no"
        >
          {signup.code}
        </p>
        <p className="text-muted-foreground text-xs text-balance">
          {CODE_NOT_YOURS}
        </p>
      </div>
    )}
    <ClaimDetails signup={signup} apps={apps} />
  </div>
);
