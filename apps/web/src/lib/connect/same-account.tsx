import type { ReactNode } from "react";
import { Button } from "@onecli/ui/components/button";
import { AccountLineSkeleton } from "./account-line-skeleton";
import { AccountName } from "./account-name";

export interface SameAccountProps {
  /** "Gmail". */
  appName: string;
  /** What it was to be added to: a vault's name, or the organization. */
  where: string;
  /** The account signed in with, once the API vouches for it. Null when it
   *  does not, or while it is asked (`loading`). */
  account: string | null;
  loading: boolean;
  /** Opens the app's sign-in again. */
  onChoose: () => void;
  /** What else the page says of that account, under its name. */
  children?: ReactNode;
}

/**
 * A person set out to add an account and signed in with one that was there.
 * The page's title says so, so this only names the account and goes back to
 * choose a different one. A screen reader is not told of the title, so it
 * hears the whole sentence once the name is known.
 */
export const SameAccount = ({
  appName,
  where,
  account,
  loading,
  onChoose,
  children,
}: SameAccountProps) => (
  <>
    <div
      role="status"
      aria-busy={loading}
      className="text-sm text-balance wrap-anywhere"
    >
      {loading ? (
        <AccountLineSkeleton />
      ) : account !== null ? (
        <>
          <AccountName>{account}</AccountName>
          <span className="sr-only">
            {" "}
            is already in {where}, so nothing was added.
          </span>
        </>
      ) : (
        `Nothing was added to ${where}.`
      )}
    </div>
    {children}
    <Button
      type="button"
      variant="outline"
      className="max-sm:min-h-11"
      onClick={onChoose}
    >
      Choose a different account
    </Button>
    <p className="text-muted-foreground text-xs text-balance">
      If {appName} does not ask which account, sign out of it first.
    </p>
  </>
);
