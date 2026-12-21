"use client";

import { Check, Circle, LoaderCircle } from "lucide-react";

export interface SignInStatusProps {
  /** The CLI's sign-in is there. Null until the first check answers, so
   *  the page never asks to approve a sign-in that is already done. */
  signedIn: boolean | null;
  /** The page stopped asking (left alone for 10 minutes). */
  timedOut: boolean;
  isError: boolean;
}

/**
 * The first-run page's one line: whether the CLI has signed in, followed
 * until it has. What comes after (a service, an agent session) is the
 * vault's own Get started card.
 */
export const SignInStatus = ({
  signedIn,
  timedOut,
  isError,
}: SignInStatusProps) => {
  const done = signedIn === true;
  return (
    <section
      aria-label="Connection progress"
      aria-live="polite"
      aria-atomic="true"
      className="flex flex-col gap-3"
    >
      <div className="flex items-start gap-3 border px-4 py-3">
        <span
          aria-hidden="true"
          className="flex size-5 shrink-0 items-center justify-center"
        >
          {done ? (
            <Check className="text-brand-ink size-4" />
          ) : timedOut ? (
            <Circle className="text-muted-foreground size-4" />
          ) : (
            <LoaderCircle className="text-brand-ink size-4 animate-spin motion-reduce:animate-none" />
          )}
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium">
            {done
              ? "Signed in from your terminal"
              : timedOut
                ? "Not signed in yet"
                : "Waiting for the CLI to sign in"}
          </p>
          {/* Asked for only once a check found none. */}
          {signedIn === false ? (
            <p className="text-muted-foreground mt-0.5 text-xs break-words">
              Approve the link{" "}
              <code className="text-foreground font-mono" translate="no">
                onecli login
              </code>{" "}
              shows.
            </p>
          ) : null}
        </div>
      </div>
      {/* "Still trying" only while it is: a page left alone has stopped. */}
      {isError && !timedOut ? (
        <p role="status" className="text-muted-foreground text-xs">
          Could not check just now. Still trying.
        </p>
      ) : null}
    </section>
  );
};
