"use client";

import Link from "next/link";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { appById, useApps } from "@/hooks/use-apps";
import type { ActivityRow } from "@/lib/api/v2-activity";
import { Fact } from "@/lib/components/fact";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { connectedAgentPath, itemPath, vaultPath } from "@/lib/navigation";
import {
  agentWords,
  bareHost,
  providerWords,
  resultWords,
  shortId,
  steppedIn,
} from "./activity-words";
import { ExactTime } from "./exact-time";
import { MethodBadge } from "./method-badge";
import { OutcomeBadge } from "./outcome-badge";
import { ProviderName } from "./provider-name";
import { StatusCode } from "./status-code";

export interface ActivityDetailDialogProps {
  orgId: string;
  /** The request shown. It stays set while the dialog closes, so the
   *  dialog fades out whole. */
  row: ActivityRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes once the dialog has closed. */
  onCloseAutoFocus?: (event: Event) => void;
  /** The row's vault by name. Null: not known, and its short id stands in. */
  vaultName: string | null;
  /** False on a vault's own tab: no Vault, as the table has none. */
  showVault: boolean;
  /** False on an agent's own tab: no Agent, as the table has none. */
  showAgent: boolean;
}

/**
 * One request, opened from its row in the log: the request itself as the
 * title, then what the gateway did, what the agent got back, the items it
 * used, who sent it where, and when to the second. Only what the activity
 * route answers: never a header value or a body. A fact the row does not
 * have, or one the title already says, is left out.
 */
export const ActivityDetailDialog = ({
  orgId,
  row,
  open,
  onOpenChange,
  onCloseAutoFocus,
  vaultName,
  showVault,
  showAgent,
}: ActivityDetailDialogProps) => {
  const apps = useApps();
  const host = row ? bareHost(row.host) : "";
  const provider = row
    ? providerWords(row, appById(apps.data, row.provider))
    : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        {row ? (
          <>
            {/* Left on a phone too: the title is a row (the method, then the
                host), and the path under it lines up with it. */}
            <DialogHeader className="text-left">
              <DialogTitle className="flex items-center gap-2">
                <MethodBadge method={row.method} />{" "}
                <span className="min-w-0" translate="no">
                  {host}
                </span>
              </DialogTitle>
              <DialogDescription
                className="font-mono text-xs break-all"
                translate="no"
              >
                {row.path || "/"}
              </DialogDescription>
            </DialogHeader>
            <dl className="divide-border-soft border-border-soft divide-y border-y text-sm">
              <Fact term="Result">
                {steppedIn(row.result) ? (
                  <OutcomeBadge result={row.result} />
                ) : (
                  <span
                    className={
                      row.result === null ? "text-muted-foreground" : undefined
                    }
                  >
                    {resultWords(row.result)}
                  </span>
                )}
              </Fact>
              <Fact term="Status">
                <StatusCode status={row.status} />
              </Fact>
              {row.items.length > 0 ? (
                <Fact term={row.items.length === 1 ? "Item" : "Items"}>
                  <ul className="flex flex-wrap gap-x-3 gap-y-1">
                    {row.items.map((item) => (
                      <li key={item.id} className="min-w-0">
                        <Link
                          href={itemPath(orgId, item.id)}
                          className={TEXT_LINK_CLASS}
                        >
                          {item.name}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </Fact>
              ) : null}
              {provider && provider.name !== host ? (
                <Fact term="Provider">
                  <ProviderName provider={provider} />
                </Fact>
              ) : null}
              {showAgent ? (
                <Fact term="Agent" className="break-words">
                  {row.agentName === null ? (
                    <span className="text-muted-foreground font-mono text-xs">
                      {agentWords(row)}
                    </span>
                  ) : (
                    <Link
                      href={connectedAgentPath(orgId, row.agentId)}
                      className={TEXT_LINK_CLASS}
                    >
                      {row.agentName}
                    </Link>
                  )}
                </Fact>
              ) : null}
              {showVault ? (
                <Fact term="Vault" className="break-words">
                  <Link
                    href={vaultPath(orgId, row.vaultId, "activity")}
                    className={TEXT_LINK_CLASS}
                  >
                    {vaultName ?? shortId(row.vaultId)}
                  </Link>
                </Fact>
              ) : null}
              <Fact term="Latency" className="font-mono text-xs tabular-nums">
                {row.latencyMs}ms
              </Fact>
              <Fact term="Time">
                <ExactTime iso={row.createdAt} />
              </Fact>
            </dl>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
};
