"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { appById, useApps } from "@/hooks/use-apps";
import type { ActivityRow } from "@/lib/api/v2-activity";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { connectedAgentPath, vaultPath } from "@/lib/navigation";
import { ActivityDetailDialog } from "./activity-detail-dialog";
import { ActivityTableHeader } from "./activity-table-header";
import { ActivityTableSkeleton } from "./activity-table-skeleton";
import {
  agentWords,
  bareHost,
  providerWords,
  requestWords,
  shortId,
  steppedIn,
} from "./activity-words";
import { MethodBadge } from "./method-badge";
import { OutcomeBadge } from "./outcome-badge";
import { ProviderName } from "./provider-name";
import { StatusCode } from "./status-code";
import { TimeCell } from "./time-cell";

export interface ActivityTableProps {
  orgId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  rows: ActivityRow[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** Vault names by id. A vault not in it shows its short id. */
  vaultNames: ReadonlyMap<string, string>;
  /** False on a vault's own tab, where every row is that vault's. */
  showVault?: boolean;
  /** False on an agent's own tab, where every row is that agent's. */
  showAgent?: boolean;
}

/** The button in each row that opens its details. */
const DETAILS_BUTTON = "button[aria-haspopup=dialog]";

/** A click anywhere on a row opens its details, except on one of its own
 *  links or buttons, and except the click that ends a text selection (a
 *  path being copied). */
const opensDetails = (event: React.MouseEvent): boolean =>
  !(event.target instanceof Element && event.target.closest("a,button")) &&
  (window.getSelection()?.isCollapsed ?? true);

/**
 * The request log, as the old one read: Time ("2h ago", the exact time on
 * hover), Agent, Method (an outlined mono badge), Endpoint (host, then path
 * in mono), Provider (the app's icon and name), Status (the HTTP number,
 * with the outcome when the gateway blocked, held or rate limited the
 * request) and Latency. A row opens its details: the endpoint is the
 * button, for the keyboard, and a click anywhere else on the row does the
 * same. The route answers no header value and no body, and this draws none.
 */
export const ActivityTable = ({
  orgId,
  rows,
  stale = false,
  vaultNames,
  showVault = true,
  showAgent = true,
}: ActivityTableProps) => {
  const apps = useApps();
  // The request whose details are shown. It stays when they close, so the
  // dialog fades out with its content.
  const [details, setDetails] = useState<{
    row: ActivityRow;
    open: boolean;
  } | null>(null);
  // The row's details button: the keyboard goes back to it on close, even
  // when a click elsewhere on the row (or Safari's click on a button,
  // which does not focus it) opened them.
  const opener = useRef<HTMLElement | null>(null);
  const openDetails = (row: ActivityRow, from: HTMLElement | null) => {
    opener.current = from;
    setDetails({ row, open: true });
  };
  const returnFocus = (event: Event) => {
    if (!opener.current?.isConnected) return;
    event.preventDefault();
    opener.current.focus();
  };

  if (rows === undefined)
    return (
      <div aria-busy="true">
        <ActivityTableSkeleton showVault={showVault} showAgent={showAgent} />
        <span className="sr-only">Loading requests</span>
      </div>
    );

  return (
    <div
      className="bg-card overflow-hidden rounded-lg border"
      aria-busy={stale}
    >
      <Table>
        <ActivityTableHeader showVault={showVault} showAgent={showAgent} />
        <TableBody>
          {rows.map((row) => {
            const host = bareHost(row.host);
            return (
              <TableRow
                key={row.id}
                className="cursor-pointer"
                onClick={(event) => {
                  if (opensDetails(event))
                    openDetails(
                      row,
                      event.currentTarget.querySelector(DETAILS_BUTTON),
                    );
                }}
              >
                <TableCell className="whitespace-nowrap">
                  <TimeCell iso={row.createdAt} />
                </TableCell>
                {showAgent ? (
                  <TableCell className="max-w-36 truncate text-sm">
                    {row.agentName === null ? (
                      <span
                        className="text-muted-foreground font-mono text-xs"
                        title={agentWords(row)}
                      >
                        {agentWords(row)}
                      </span>
                    ) : (
                      <Link
                        href={connectedAgentPath(orgId, row.agentId)}
                        className={TEXT_LINK_CLASS}
                        title={row.agentName}
                      >
                        {row.agentName}
                      </Link>
                    )}
                  </TableCell>
                ) : null}
                {showVault ? (
                  <TableCell className="hidden max-w-28 truncate text-sm xl:table-cell">
                    <Link
                      href={vaultPath(orgId, row.vaultId, "activity")}
                      className={TEXT_LINK_CLASS}
                    >
                      {vaultNames.get(row.vaultId) ?? shortId(row.vaultId)}
                    </Link>
                  </TableCell>
                ) : null}
                <TableCell>
                  <MethodBadge method={row.method} />
                </TableCell>
                {/* No width of its own (the header gives it the slack), so a
                    long host or path is cut short here. */}
                <TableCell className="max-w-0">
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    aria-label={`Details of ${row.method} ${host}${row.path || "/"}`}
                    title={`${requestWords(row)} · ${row.status} · ${row.latencyMs}ms`}
                    className="focus-visible:ring-ring block w-full min-w-0 cursor-pointer rounded-sm text-left outline-none focus-visible:ring-2"
                    onClick={(event) => openDetails(row, event.currentTarget)}
                  >
                    <span
                      className="block truncate text-base font-medium"
                      translate="no"
                    >
                      {host}
                    </span>
                    <span
                      className="text-muted-foreground block truncate font-mono text-xs"
                      translate="no"
                    >
                      {row.path || "/"}
                    </span>
                  </button>
                </TableCell>
                <TableCell className="max-w-40">
                  <ProviderName
                    provider={providerWords(
                      row,
                      appById(apps.data, row.provider),
                    )}
                  />
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  <span className="flex items-center gap-1.5">
                    <StatusCode status={row.status} />
                    {steppedIn(row.result) ? (
                      <OutcomeBadge result={row.result} />
                    ) : null}
                  </span>
                </TableCell>
                <TableCell className="text-right">
                  <span className="text-muted-foreground font-mono text-xs tabular-nums">
                    {row.latencyMs}ms
                  </span>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      <ActivityDetailDialog
        orgId={orgId}
        row={details?.row ?? null}
        open={details?.open ?? false}
        onOpenChange={(open) =>
          setDetails((shown) => (shown ? { ...shown, open } : null))
        }
        onCloseAutoFocus={returnFocus}
        vaultName={
          details ? (vaultNames.get(details.row.vaultId) ?? null) : null
        }
        showVault={showVault}
        showAgent={showAgent}
      />
    </div>
  );
};
