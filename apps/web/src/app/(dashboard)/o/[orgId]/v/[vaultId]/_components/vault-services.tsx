"use client";

import { useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import { useVaultServices } from "@/hooks/use-services";
import { SERVICES_PAGE_SIZE } from "@/lib/api/v2-services";
import { vaultPath } from "@/lib/navigation";
import { ListPager } from "@/lib/screens/list-pager";
import {
  FIRST_PAGE_TRAIL,
  pagePlace,
  pageRange,
  trailAfterNext,
  type PageTrail,
} from "@/lib/screens/page-trail";
import { isDeadCursor, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ServicesTable } from "./services-table";

export interface VaultServicesProps {
  orgId: string;
  vaultId: string;
  /** The vault's name, for the permissions sheet. */
  vaultName?: string | null;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
  /** Opens Add service, from the button that was pressed. */
  onAddService: (from: HTMLElement) => void;
}

/**
 * A vault's Services: the apps and keys in it, newest first, a page
 * at a time. The page is in the URL, so a reload and a shared link show
 * the same rows.
 */
export const VaultServices = ({
  orgId,
  vaultId,
  vaultName = null,
  cursor,
  onAddService,
}: VaultServicesProps) => {
  const services = useVaultServices(vaultId, cursor);

  // The cursors walked through in this visit, per vault.
  const [walked, setWalked] = useState<{ vaultId: string; trail: PageTrail }>({
    vaultId,
    trail: FIRST_PAGE_TRAIL,
  });
  const trail = walked.vaultId === vaultId ? walked.trail : FIRST_PAGE_TRAIL;
  const place = pagePlace(trail, cursor);

  const firstHref = vaultPath(orgId, vaultId, "services");
  const rows = services.data?.data;
  const nextCursor = services.data?.nextCursor ?? null;
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink = isDeadCursor(cursor, services.error);

  if (services.isError && !deadLink)
    return (
      <ScreenError
        title="Could not load this vault's services"
        requestId={requestIdOf(services.error)}
        onRetry={() => void services.refetch()}
        retrying={services.isFetching}
      />
    );

  if (deadLink || (rows?.length === 0 && cursor !== null))
    return (
      <Empty className="bg-card rounded-lg border">
        <EmptyHeader>
          <EmptyTitle>Nothing on this page</EmptyTitle>
          <EmptyDescription>
            This link points to a page of the list that is no longer there.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button asChild variant="outline">
            <Link href={firstHref}>Go to the first page</Link>
          </Button>
        </EmptyContent>
      </Empty>
    );

  if (rows?.length === 0)
    return (
      <Empty className="bg-card rounded-lg border">
        <EmptyHeader>
          <EmptyTitle>No services yet</EmptyTitle>
          <EmptyDescription>
            Add a connected app, an API key or an LLM key. Agent sessions on
            this vault can use it at once.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            variant="brand"
            onClick={(event) => onAddService(event.currentTarget)}
          >
            <Plus aria-hidden="true" />
            Add service
          </Button>
        </EmptyContent>
      </Empty>
    );

  return (
    <div className="flex flex-col gap-4">
      <ServicesTable
        orgId={orgId}
        services={rows}
        stale={services.isPlaceholderData}
        vaultName={vaultName}
      />
      {rows && (cursor !== null || nextCursor !== null) ? (
        <ListPager
          noun="services"
          range={pageRange(place.page, SERVICES_PAGE_SIZE, rows.length)}
          loading={services.isPlaceholderData}
          previousHref={
            place.previous === undefined
              ? null
              : vaultPath(orgId, vaultId, "services", {
                  cursor: place.previous,
                })
          }
          firstHref={place.page === null ? firstHref : null}
          nextHref={
            nextCursor && !services.isPlaceholderData
              ? vaultPath(orgId, vaultId, "services", { cursor: nextCursor })
              : null
          }
          onNext={() => {
            if (nextCursor)
              setWalked({
                vaultId,
                trail: trailAfterNext(trail, cursor, nextCursor),
              });
          }}
        />
      ) : null}
    </div>
  );
};
