import type { ReactNode } from "react";
import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { shortVaultPath, vaultPath } from "@/lib/navigation";
import type { AskingSession } from "./asking-session";
import { AccountLineSkeleton } from "./account-line-skeleton";
import { AccountName } from "./account-name";
import { CLOSE_AND_TELL } from "./connect-words";
import { SameAccount, type SameAccountProps } from "./same-account";
import { SessionOffer } from "./session-offer";

export interface ConnectDoneProps {
  /** What was connected: "Gmail", or a key's name. */
  name: string;
  /** The vault it is in. Its name, once known, and its id for the link. */
  vault: { id: string; name: string | null };
  /** The vault's organization, when the caller knows it: the link then
   *  opens the vault at once. Without it, the short link finds it. */
  orgId?: string;
  /** It was there before this link: nothing new was connected. */
  already?: boolean;
  /** The accounts it is about, by name. */
  accounts?: readonly string[];
  /** The API is still asked which account it is: its line is held. */
  naming?: boolean;
  /** The person was adding an account and signed in with one the vault has.
   *  It takes the place of the lines that say what was connected. */
  sameAccount?: Pick<SameAccountProps, "account" | "loading" | "onChoose">;
  /** Where one more account of the app is connected. Left out when the
   *  organization does not allow it. */
  anotherHref?: string;
  /** What the person may want to put right first: the permissions they left
   *  out. The connect stands without it. */
  notice?: ReactNode;
  /** The page's title already says it is connected. With a session it always
   *  does. */
  titled?: boolean;
  /** The agent session the link named, when it named one. */
  session?: AskingSession;
}

/**
 * The end of a connect the person opened from an agent's link, full page:
 * what is connected where, that the tab can go, and one quiet way into the
 * vault. For the agent session that asked, one button first lets it use
 * what was connected (`SessionOffer`). Nothing counts down and nothing
 * moves on its own.
 */
export const ConnectDone = ({
  name,
  vault,
  orgId,
  already = false,
  accounts = [],
  naming = false,
  sameAccount,
  anotherHref,
  notice,
  titled = false,
  session,
}: ConnectDoneProps) => {
  const where = vault.name ? vault.name : "your vault";
  const next = (
    <>
      {notice}
      {session ? (
        <SessionOffer
          name={name}
          vaultId={vault.id}
          orgId={orgId}
          session={session}
        />
      ) : (
        <p className="text-muted-foreground text-sm text-balance">
          {CLOSE_AND_TELL}
        </p>
      )}
    </>
  );
  return (
    <div className="flex flex-col items-center gap-3 py-4 text-center">
      {sameAccount ? (
        <SameAccount appName={name} where={where} {...sameAccount}>
          {next}
        </SameAccount>
      ) : (
        <>
          <p
            role="status"
            // Not twice, when the page's title says it. A screen reader is
            // not told of a new title, so it still hears this.
            className={
              session || titled ? "sr-only" : "text-sm font-medium text-balance"
            }
          >
            {already
              ? `${name} is already in ${where}.`
              : `${name} is connected to ${where}.`}
          </p>
          {naming ? (
            <AccountLineSkeleton />
          ) : accounts.length > 0 ? (
            <ul aria-label={`${name} accounts in ${where}`}>
              {accounts.map((account, i) => (
                <li key={i}>
                  <AccountName>{account}</AccountName>
                </li>
              ))}
            </ul>
          ) : null}
          {next}
        </>
      )}
      {anotherHref ? (
        <Button asChild variant="outline" className="max-sm:min-h-11">
          <Link href={anotherHref}>Connect another account</Link>
        </Button>
      ) : null}
      <Link
        href={orgId ? vaultPath(orgId, vault.id) : shortVaultPath(vault.id)}
        className="text-muted-foreground hover:text-foreground text-xs underline decoration-foreground/20 underline-offset-2 transition-colors"
      >
        Open {where === "your vault" ? "the vault" : where}
      </Link>
    </div>
  );
};
