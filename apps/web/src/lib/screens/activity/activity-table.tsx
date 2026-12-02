"use client";

import Link from "next/link";
import { Badge } from "@onecli/ui/components/badge";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import { formatRelative } from "@onecli/api/lib/format";
import { appById, useApps } from "@/hooks/use-apps";
import type { ActivityRow } from "@/lib/api/v2-activity";
import { AppMark } from "@/lib/components/app-mark";
import { connectedAgentPath, vaultPath } from "@/lib/navigation";
import {
  agentWords,
  bareHost,
  providerWords,
  RESULT_WORDS,
  requestWords,
  shortId,
  statusTone,
} from "./activity-words";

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

const SKELETON_ROWS = [0, 1, 2, 3, 4];

const LINK =
  "focus-visible:ring-ring rounded-sm outline-none hover:underline focus-visible:ring-2";

/** The colour of a status number: 2xx quiet, 4xx plain, 5xx red. */
const STATUS_CLASS = {
  ok: "text-muted-foreground",
  client: "text-foreground",
  server: "text-destructive",
  other: "text-muted-foreground",
} as const;

/** The badge for a request the gateway did not simply pass: blocked by a
 *  rule, held for approval, or rate limited. An allowed or older row has
 *  none. */
const OUTCOME_BADGE = {
  blocked: "never",
  approval: "ask",
  rate_limited: "ask",
} as const;

/**
 * The request log, as the old one read: Time ("2h ago"), Agent, Method
 * (an outlined mono badge), Endpoint (host, then path in mono), Provider
 * (the app's icon and name), Status (the HTTP number, with the outcome
 * when the gateway blocked, held or rate limited the request) and Latency. The
 * route answers no header value and no body, and this draws none.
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
  const columns = 6 + (showVault ? 1 : 0) + (showAgent ? 1 : 0);
  return (
    <div
      className="bg-card overflow-hidden rounded-lg border"
      aria-busy={rows === undefined || stale}
    >
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="w-24">Time</TableHead>
            {showAgent ? <TableHead className="w-56">Agent</TableHead> : null}
            {showVault ? (
              <TableHead className="hidden w-36 xl:table-cell">Vault</TableHead>
            ) : null}
            <TableHead className="w-20">Method</TableHead>
            <TableHead className="w-72">Endpoint</TableHead>
            {/* The slack lives here, after the endpoint, never between them. */}
            <TableHead>Provider</TableHead>
            <TableHead className="w-20">Status</TableHead>
            <TableHead className="w-24 text-right">Latency</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows === undefined
            ? SKELETON_ROWS.map((row) => (
                <TableRow key={row}>
                  <TableCell colSpan={columns}>
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              ))
            : rows.map((row) => {
                const app = appById(apps.data, row.provider);
                const provider = providerWords(row, app);
                return (
                  <TableRow key={row.id}>
                    <TableCell className="whitespace-nowrap">
                      <time
                        dateTime={row.createdAt}
                        title={new Date(row.createdAt).toLocaleString()}
                        className="text-muted-foreground text-xs tabular-nums"
                      >
                        {formatRelative(row.createdAt)}
                      </time>
                    </TableCell>
                    {showAgent ? (
                      <TableCell className="w-40 max-w-40 truncate text-sm">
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
                            className={LINK}
                            title={row.agentName}
                          >
                            {row.agentName}
                          </Link>
                        )}
                      </TableCell>
                    ) : null}
                    {showVault ? (
                      <TableCell className="hidden w-36 max-w-36 truncate text-sm xl:table-cell">
                        <Link
                          href={vaultPath(orgId, row.vaultId, "activity")}
                          className={LINK}
                        >
                          {vaultNames.get(row.vaultId) ?? shortId(row.vaultId)}
                        </Link>
                      </TableCell>
                    ) : null}
                    <TableCell>
                      <Badge
                        variant="outline"
                        className="font-mono text-xs font-semibold"
                      >
                        {row.method}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div
                        className="min-w-0"
                        title={`${requestWords(row)} · ${row.status} · ${row.latencyMs} ms`}
                      >
                        <div className="truncate text-base font-medium">
                          {bareHost(row.host)}
                        </div>
                        <div className="text-muted-foreground truncate font-mono text-xs">
                          {row.path || "/"}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="w-48 min-w-48">
                      <span
                        className="flex min-w-0 items-center gap-1.5"
                        title={provider.name}
                      >
                        {provider.icon ? (
                          <span aria-hidden="true" className="flex shrink-0">
                            <AppMark
                              icon={provider.icon}
                              darkIcon={provider.darkIcon}
                              size={14}
                            />
                          </span>
                        ) : null}
                        <span className="truncate text-sm">
                          {provider.name}
                        </span>
                      </span>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <span className="flex items-center gap-1.5">
                        <span
                          className={`font-mono text-xs font-medium tabular-nums ${STATUS_CLASS[statusTone(row.status)]}`}
                        >
                          {row.status}
                        </span>
                        {row.result && row.result !== "allowed" ? (
                          <Badge variant={OUTCOME_BADGE[row.result]}>
                            {RESULT_WORDS[row.result]}
                          </Badge>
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
      {rows === undefined ? (
        <span className="sr-only">Loading requests</span>
      ) : null}
    </div>
  );
};
