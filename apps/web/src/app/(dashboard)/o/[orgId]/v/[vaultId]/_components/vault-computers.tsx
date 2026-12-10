"use client";

import { useId } from "react";
import { Button } from "@onecli/ui/components/button";
import { useVaultComputers } from "@/hooks/use-identities";
import { IDENTITIES_PAGE_SIZE } from "@/lib/api/v2-identities";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { DeadPage } from "@/lib/screens/dead-page";
import { Computers } from "@/lib/screens/identities/computers";
import { isDeadCursor, requestIdOf } from "@/lib/screens/refusals";
import { TrailPager } from "@/lib/screens/trail-pager";

export interface VaultComputersProps {
  vaultId: string;
  /** `?computers=`: the page of the list, or null for the first. */
  cursor: string | null;
  /** The URL of this list at another page. */
  hrefOf: (cursor: string | null) => string;
}

/**
 * "Computers of people who can use this vault": what `onecli login` made
 * for each of them. A computer belongs to its person, so a row has its
 * menu only for that person and an organization admin (the API's
 * `canChange`). Whoever manages the vault sees the list and takes a
 * computer off the vault by taking its person off. Not drawn while the
 * vault has none.
 */
export const VaultComputers = ({
  vaultId,
  cursor,
  hrefOf,
}: VaultComputersProps) => {
  const headingId = useId();
  const computers = useVaultComputers(vaultId, cursor);
  const rows = computers.data?.data;
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink = isDeadCursor(cursor, computers.error);

  // A failed read says so at any page: a later one must not wait for ever.
  if (computers.isError && !deadLink)
    return (
      <p role="alert" className="text-destructive text-sm">
        Could not load the computers of this vault&rsquo;s people.{" "}
        <Button
          variant="link"
          className="h-auto p-0"
          disabled={computers.isFetching}
          onClick={() => void computers.refetch()}
        >
          Try again
        </Button>
        <RequestIdLine requestId={requestIdOf(computers.error)} />
      </p>
    );
  // Nothing to say until there is one: no heading over an empty list, and
  // none that appears and goes while the first answer is on its way.
  if (cursor === null && (rows === undefined || rows.length === 0)) return null;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={headingId} className="text-base font-medium">
          Computers of people who can use this vault
        </h2>
        <p className="text-muted-foreground text-sm">
          A person&rsquo;s computer signs in with{" "}
          <code className="text-foreground font-mono text-xs" translate="no">
            onecli login
          </code>{" "}
          and starts agent sessions on the vaults that person can use. To take
          one off this vault, take its person off.
        </p>
      </div>
      {deadLink || rows?.length === 0 ? (
        <DeadPage firstHref={hrefOf(null)} />
      ) : (
        <>
          <Computers
            computers={rows}
            stale={computers.isPlaceholderData}
            showOwner
          />
          {rows ? (
            <TrailPager
              noun="computers"
              listKey={vaultId}
              pageSize={IDENTITIES_PAGE_SIZE}
              cursor={cursor}
              rows={rows.length}
              nextCursor={computers.data?.nextCursor ?? null}
              stale={computers.isPlaceholderData}
              hrefOf={hrefOf}
            />
          ) : null}
        </>
      )}
    </section>
  );
};
