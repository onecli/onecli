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
import { useEveryVaultService } from "@/hooks/use-services";
import {
  useCanOpenSharedServices,
  useSharedServiceOptions,
} from "@private/vault-shared-services";
import type { ActivityRow } from "@/lib/api/v2-activity";
import { Fact } from "@/lib/components/fact";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { serviceLink, sessionPath } from "@/lib/navigation";
import {
  sessionWords,
  bareHost,
  providerWords,
  resultWords,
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
  /** False on a session's own page: no Session, as the table has none. */
  showSession: boolean;
}

/**
 * One request, opened from its row in the log: the request itself as the
 * title, then what the gateway did, what the agent got back, the services it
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
  showSession,
}: ActivityDetailDialogProps) => {
  const apps = useApps();
  // A row names its services by id and name only, not whose they are. A
  // name links when the vault's own list has it, or the shared list has
  // it and this person may open that page. Anything else is text: never a
  // link that could answer "Not found".
  const named = open && row !== null && row.services.length > 0;
  const own = useEveryVaultService(row?.vaultId ?? "", named);
  const shared = useSharedServiceOptions({
    vaultId: row?.vaultId,
    enabled: named,
  });
  const canOpenShared = useCanOpenSharedServices(orgId);
  const hrefOf = (serviceId: string): string | null => {
    if (!row) return null;
    if (own.data?.services.some((service) => service.id === serviceId))
      return serviceLink(
        orgId,
        row.vaultId,
        { id: serviceId, shared: false },
        canOpenShared,
      );
    if (shared.data?.some((service) => service.id === serviceId))
      return serviceLink(
        orgId,
        row.vaultId,
        { id: serviceId, shared: true },
        canOpenShared,
      );
    return null;
  };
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
              {row.services.length > 0 ? (
                <Fact term={row.services.length === 1 ? "Service" : "Services"}>
                  <ul className="flex flex-wrap gap-x-3 gap-y-1">
                    {row.services.map((service) => {
                      const href = hrefOf(service.id);
                      return (
                        <li key={service.id} className="min-w-0">
                          {href ? (
                            <Link href={href} className={TEXT_LINK_CLASS}>
                              {service.name}
                            </Link>
                          ) : (
                            service.name
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </Fact>
              ) : null}
              {provider && provider.name !== host ? (
                <Fact term="Provider">
                  <ProviderName provider={provider} />
                </Fact>
              ) : null}
              {showSession ? (
                <Fact term="Session" className="break-words">
                  {row.sessionName === null ? (
                    <span className="text-muted-foreground font-mono text-xs">
                      {sessionWords(row)}
                    </span>
                  ) : (
                    <Link
                      href={sessionPath(orgId, row.vaultId, row.sessionId)}
                      className={TEXT_LINK_CLASS}
                    >
                      {row.sessionName}
                    </Link>
                  )}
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
