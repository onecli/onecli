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
import { useLlmKeyOrder } from "@/hooks/use-llm-key-order";
import { SERVICES_PAGE_SIZE } from "@/lib/api/v2-services";
import { InPlaceLink } from "@/lib/components/in-place-link";
import { TabsActionRow } from "@/lib/components/tabs-action";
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
import { useServicesListPage } from "./services-list-place";
import {
  sourceName,
  type SourceProviderId,
} from "@/lib/screens/sources/source-providers";
import { ServiceKindTabs } from "./service-kind-tabs";
import { serviceKindTab, type ServiceKindFilter } from "./service-kind-words";
import { LlmKeyOrderLine } from "./llm-key-order-line";
import { ServicesTable } from "./services-table";
import { SourceFilterChip } from "./source-filter-chip";

export interface VaultServicesProps {
  orgId: string;
  vaultId: string;
  /** The vault's name, for the permissions sheet and a delete's warning. */
  vaultName?: string | null;
  /** How many agent sessions are live on the vault, for a delete's
   *  warning. */
  sessionCount?: number | null;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
  /** `?kind=`: the tab that is open, or null for All. */
  kind?: ServiceKindFilter;
  /** `?source=`: only the keys that read from this secret manager. */
  source?: SourceProviderId | null;
  /** Opens Add service from the button that was pressed, on a kind's tab
   *  when the button names one. */
  onAddService: (from: HTMLElement, start?: AddServiceStart | null) => void;
  /** The page's own controls (its menu, Add service): at the end of the
   *  kinds' line, whatever the list shows. */
  actions?: React.ReactNode;
}

/**
 * A vault's Services: the apps and keys in it, newest first, a page
 * at a time, under tabs that narrow them to one kind, with the page's
 * controls at the end of the tabs' line. A secret manager's page links
 * here narrowed to its keys, shown as a chip that clears it. The kind, the
 * secret manager and the page are in the URL, so a reload and a shared
 * link show the same rows.
 */
export const VaultServices = ({
  orgId,
  vaultId,
  vaultName = null,
  sessionCount = null,
  cursor,
  kind = null,
  source = null,
  onAddService,
  actions,
}: VaultServicesProps) => {
  const services = useServicesListPage(vaultId, { cursor, kind, source });
  // The LLM keys tab shows the Claude key order over its table. The tab
  // waits for both, so the order never pushes a drawn table down. A failed
  // read of the order holds nothing: the table is the page.
  const showsOrder = kind === "llm_key" && source === null;
  const order = useLlmKeyOrder(vaultId, showsOrder);
  const orderPending = showsOrder && order.isPending;

  // The cursors walked through in this visit, per vault, tab and filter.
  const listId = `${vaultId}:${kind ?? ""}:${source ?? ""}`;
  const [walked, setWalked] = useState<{ listId: string; trail: PageTrail }>({
    listId,
    trail: FIRST_PAGE_TRAIL,
  });
  const trail = walked.listId === listId ? walked.trail : FIRST_PAGE_TRAIL;
  const place = pagePlace(trail, cursor);

  const tabs = (
    <ServiceKindTabs
      orgId={orgId}
      vaultId={vaultId}
      kind={kind}
      source={source}
    />
  );
  // The same tab with every source.
  const allHref = vaultPath(orgId, vaultId, "services", { kind });
  const chip = source ? (
    <SourceFilterChip provider={source} clearHref={allHref} />
  ) : null;
  /** The kinds' line with the page's controls at its end, over `body`.
   *  Without `kinds` (nothing to narrow, or nothing read) the line and the
   *  controls stay where they are. A filter stays, to clear it. */
  const framed = (body: React.ReactNode, kinds = true) => (
    <div className="flex flex-col gap-4">
      <TabsActionRow
        tabs={kinds || source ? tabs : null}
        beside={chip}
        action={actions}
      >
        {body}
      </TabsActionRow>
    </div>
  );
  const tab = serviceKindTab(kind);
  const pageHref = (at: string | null) =>
    vaultPath(orgId, vaultId, "services", { kind, source, cursor: at });
  const firstHref = pageHref(null);
  const page = services.data?.data;
  // The last tab's rows stay while this one loads. An empty answer, or rows
  // of another kind or source, are not this tab's: it is still loading,
  // and never says it is empty before it answers.
  const kept =
    services.isPlaceholderData &&
    (page?.length === 0 ||
      page?.some(
        (service) =>
          (kind !== null && service.kind !== kind) ||
          (source !== null && service.source?.provider !== source),
      ));
  const rows = kept || orderPending ? undefined : page;
  const nextCursor = services.data?.nextCursor ?? null;
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink = isDeadCursor(cursor, services.error);

  if (services.isError && !deadLink)
    return framed(
      <ScreenError
        title="Could not load this vault's services"
        requestId={requestIdOf(services.error)}
        onRetry={() => void services.refetch()}
        retrying={services.isFetching}
      />,
      false,
    );

  if (deadLink || (rows?.length === 0 && cursor !== null))
    return framed(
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
      </Empty>,
    );

  // No key reads from the secret manager (on this tab): the filter is
  // the way out, not Add service.
  if (rows?.length === 0 && source !== null)
    return framed(
      <Empty className="bg-card rounded-lg border">
        <EmptyHeader>
          <EmptyTitle>
            No {tab.noun} from {sourceName(source)}
          </EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <Button asChild variant="outline">
            <InPlaceLink href={allHref}>Show all {tab.noun}</InPlaceLink>
          </Button>
        </EmptyContent>
      </Empty>,
    );

  // A tab with nothing of its kind: the tabs stay, to go to another.
  if (rows?.length === 0 && kind !== null)
    return framed(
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
      </Empty>,
    );

  // A vault with nothing in it has no kinds to narrow to.
  if (rows?.length === 0)
    return framed(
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
      </Empty>,
      false,
    );

  return framed(
    <>
      {showsOrder ? <LlmKeyOrderLine vaultId={vaultId} /> : null}
      <ServicesTable
        vaultId={vaultId}
        services={rows}
        column={tab.column}
        stale={services.isPlaceholderData}
        vaultName={vaultName}
        sessionCount={sessionCount}
      />
      {rows && (cursor !== null || nextCursor !== null) ? (
        <ListPager
          noun="services"
          range={pageRange(place.page, SERVICES_PAGE_SIZE, rows.length)}
          loading={services.isPlaceholderData}
          previousHref={
            place.previous === undefined ? null : pageHref(place.previous)
          }
          firstHref={place.page === null ? firstHref : null}
          nextHref={
            nextCursor && !services.isPlaceholderData
              ? pageHref(nextCursor)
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
    </>,
  );
};
