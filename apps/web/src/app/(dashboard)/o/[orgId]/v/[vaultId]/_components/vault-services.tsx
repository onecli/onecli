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
import type { AddServiceStart } from "@/lib/screens/add-service/add-service-words";
import { isDeadCursor, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ServiceKindTabs } from "./service-kind-tabs";
import { serviceKindTab, type ServiceKindFilter } from "./service-kind-words";
import { ServicesTable } from "./services-table";

export interface VaultServicesProps {
  orgId: string;
  vaultId: string;
  /** The vault's name, for the permissions sheet. */
  vaultName?: string | null;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
  /** `?kind=`: the tab that is open, or null for All. */
  kind?: ServiceKindFilter;
  /** Opens Add service from the button that was pressed, on a kind's tab
   *  when the button names one. */
  onAddService: (from: HTMLElement, start?: AddServiceStart | null) => void;
}

/**
 * A vault's Services: the apps and keys in it, newest first, a page
 * at a time, under tabs that narrow them to one kind. The kind and the
 * page are in the URL, so a reload and a shared link show the same rows.
 */
export const VaultServices = ({
  orgId,
  vaultId,
  vaultName = null,
  cursor,
  kind = null,
  onAddService,
}: VaultServicesProps) => {
  const services = useVaultServices(vaultId, cursor, kind);

  // The cursors walked through in this visit, per vault and tab.
  const listId = `${vaultId}:${kind ?? ""}`;
  const [walked, setWalked] = useState<{ listId: string; trail: PageTrail }>({
    listId,
    trail: FIRST_PAGE_TRAIL,
  });
  const trail = walked.listId === listId ? walked.trail : FIRST_PAGE_TRAIL;
  const place = pagePlace(trail, cursor);

  const tabs = <ServiceKindTabs orgId={orgId} vaultId={vaultId} kind={kind} />;
  const tab = serviceKindTab(kind);
  const firstHref = vaultPath(orgId, vaultId, "services", { kind });
  const page = services.data?.data;
  // The last tab's rows stay while this one loads. An empty answer, or rows
  // of another kind, are not this tab's: it is still loading, and never
  // says it is empty before it answers.
  const kept =
    services.isPlaceholderData &&
    (page?.length === 0 ||
      (kind !== null && page?.some((service) => service.kind !== kind)));
  const rows = kept ? undefined : page;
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
      <div className="flex flex-col gap-4">
        {tabs}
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
      </div>
    );

  // A tab with nothing of its kind: the tabs stay, to go to another.
  if (rows?.length === 0 && kind !== null)
    return (
      <div className="flex flex-col gap-4">
        {tabs}
        <Empty className="bg-card rounded-lg border">
          <EmptyHeader>
            <EmptyTitle>No {tab.noun} in this vault</EmptyTitle>
            <EmptyDescription>
              Add one, and agent sessions on this vault can use it at once.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              variant="brand"
              onClick={(event) =>
                onAddService(event.currentTarget, tab.add.start)
              }
            >
              <Plus aria-hidden="true" />
              {tab.add.label}
            </Button>
          </EmptyContent>
        </Empty>
      </div>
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
      {tabs}
      <ServicesTable
        orgId={orgId}
        services={rows}
        column={tab.column}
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
                  kind,
                  cursor: place.previous,
                })
          }
          firstHref={place.page === null ? firstHref : null}
          nextHref={
            nextCursor && !services.isPlaceholderData
              ? vaultPath(orgId, vaultId, "services", {
                  kind,
                  cursor: nextCursor,
                })
              : null
          }
          onNext={() => {
            if (nextCursor)
              setWalked({
                listId,
                trail: trailAfterNext(trail, cursor, nextCursor),
              });
          }}
        />
      ) : null}
    </div>
  );
};
