"use client";

import { useId } from "react";
import { Button } from "@onecli/ui/components/button";
import { useOwnComputers } from "@/hooks/use-identities";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { ShowMore } from "@/lib/components/show-more";
import { Computers } from "@/lib/screens/identities/computers";
import { requestIdOf } from "@/lib/screens/refusals";

/**
 * "Your computers", under the person's API keys: what `onecli login` made
 * for them in this organization (`GET /v2/computers`). Each is theirs to
 * pause, turn on and remove. Not drawn while they have none.
 */
export const OwnComputers = () => {
  const headingId = useId();
  const computers = useOwnComputers();
  const rows = computers.data?.pages.flatMap((page) => page.data);

  // Nothing to say until there is one: no heading over an empty list, and
  // none that appears and goes while the first answer is on its way.
  if (rows === undefined || rows.length === 0)
    return computers.isError ? (
      <p role="alert" className="text-destructive text-sm">
        Could not load your computers.{" "}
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
    ) : null;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h2 id={headingId} className="text-base font-medium">
          Your computers
        </h2>
        <p className="text-muted-foreground text-sm">
          A computer signs in with{" "}
          <code className="text-foreground font-mono text-xs" translate="no">
            onecli login
          </code>
          . It can start agent sessions on the vaults you can use, and nothing
          else.
        </p>
      </div>
      <Computers computers={rows} showOwner={false} />
      <ShowMore
        noun="computers"
        hasMore={computers.hasNextPage}
        loading={computers.isFetchingNextPage}
        failed={computers.isFetchNextPageError}
        onMore={() => void computers.fetchNextPage()}
      />
    </section>
  );
};
