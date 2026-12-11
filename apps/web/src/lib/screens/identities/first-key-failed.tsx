"use client";

import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { RequestIdLine } from "@/lib/components/request-id-line";
import type { KeyProblem } from "@/lib/screens/keys/key-words";

export interface FirstKeyFailedProps {
  /** The identity that was made. */
  name: string;
  /** Its page, where "New auth key" does the same. */
  href: string;
  /** Why its auth key was not made. */
  problem: KeyProblem;
  retrying: boolean;
  /** Null when trying again cannot work: the step then only points to the
   *  identity's page. */
  onRetry: (() => void) | null;
  onClose: () => void;
}

/**
 * "New identity" when the identity was made and its first auth key was
 * not. The identity is kept: Try again makes only the key. While it
 * runs the link to the page is off, as leaving then would make a key
 * nobody is shown.
 */
export const FirstKeyFailed = ({
  name,
  href,
  problem,
  retrying,
  onRetry,
  onClose,
}: FirstKeyFailedProps) => (
  <div className="flex min-w-0 flex-col gap-5">
    <p role="alert" className="text-sm">
      <span className="font-medium wrap-anywhere">{name}</span> was made, but
      its auth key was not.{" "}
      <span className="text-destructive">{problem.message}</span>
      <RequestIdLine requestId={problem.requestId} />
    </p>
    <p className="text-muted-foreground text-sm">
      It is in the list with no auth key. You can also make one later, on its
      page.
    </p>
    <DialogFooter>
      {retrying ? (
        <Button type="button" variant="outline" disabled>
          Open its page
        </Button>
      ) : (
        <Button asChild variant={onRetry ? "outline" : "default"}>
          <Link href={href} onClick={onClose}>
            Open its page
          </Link>
        </Button>
      )}
      {onRetry ? (
        <Button type="button" loading={retrying} onClick={onRetry}>
          {retrying ? "Trying…" : "Try again"}
        </Button>
      ) : null}
    </DialogFooter>
  </div>
);
