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
import { useRequestNow, useVaultNames } from "@/hooks/use-v2-activity";
import {
  useCanOpenSharedServices,
  useSharedServiceOptions,
} from "@private/vault-shared-services";
import type { ActivityRow } from "@/lib/api/v2-activity";
import { Fact } from "@/lib/components/fact";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { serviceLink, vaultPath } from "@/lib/navigation";
import { StartedBy } from "@/lib/screens/sessions/started-by";
import { nameOf } from "@/lib/screens/usage/count-list";
import { ActivitySessionLink } from "./activity-session-link";
import {
  answererWords,
  bareHost,
  providerWords,
  resultWords,
  steppedIn,
} from "./activity-words";
import { ExactTime } from "@/lib/components/exact-time";
import { MethodBadge } from "./method-badge";
import { OutcomeBadge } from "./outcome-badge";
import { ProviderName } from "./provider-name";
import { StatusCode } from "./status-code";

export interface ActivityDetailDialogProps {
  orgId: string;
  /** The request shown, as its row was when it was opened: a held one is
   *  followed from there. It stays set while the dialog closes, so the
   *  dialog fades out whole. */
  row: ActivityRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes once the dialog has closed. */
  onCloseAutoFocus?: (event: Event) => void;
  /** True where the log is over every vault (Usage's Activity): the
   *  details name the request's vault, linked to it. Left out where the
   *  page is the vault's own. */
  showVault?: boolean;
  /** False on a session's own page, which says both itself: no Session and
   *  no Started by, as the table has none. */
  showSession: boolean;
  /** As the table's: the session's name opens its panel in place, and the
   *  details close first. */
  sessionHref?: (sessionId: string) => string;
}

/**
 * One request, opened from its row in the log: the request itself as the
 * title, then what the gateway did, who answered it when it was held for a
 * person, what the agent got back, the services it used, the session that
 * sent it with who started that (in words here: the log has only their
 * picture, and a phone not even that), and when to the second. Only what
 * the activity route answers: never a header value or a body. A fact the
 * row does not have, or one the title already says, is left out.
 */
export const ActivityDetailDialog = ({
  orgId,
  row: opened,
  open,
  onOpenChange,
  onCloseAutoFocus,
  showVault = false,
  showSession,
  sessionHref,
}: ActivityDetailDialogProps) => {
  const row = useRequestNow(opened, open);
  const apps = useApps();
  // The names the log's Vault filter already read: no read of its own. A
  // vault past the first page of names shows its short id.
  const vaults = useVaultNames(open && showVault);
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
                  <OutcomeBadge result={row.result} approval={row.approval} />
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
              {row.answeredBy ? (
                <Fact
                  term={row.approval === "denied" ? "Denied by" : "Approved by"}
                  className="wrap-anywhere"
                >
                  {answererWords(row.answeredBy)}
                </Fact>
              ) : null}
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
              {showVault ? (
                <Fact term="Vault" className="break-words">
                  <Link
                    href={vaultPath(orgId, row.vaultId)}
                    className={TEXT_LINK_CLASS}
                  >
                    {nameOf(vaults.data, row.vaultId)}
                  </Link>
                </Fact>
              ) : null}
              {showSession ? (
                <Fact term="Session" className="break-words">
                  <ActivitySessionLink
                    orgId={orgId}
                    row={row}
                    sessionHref={sessionHref}
                    onOpen={sessionHref ? () => onOpenChange(false) : undefined}
                  />
                </Fact>
              ) : null}
              {showSession && row.sessionStartedBy ? (
                <Fact term="Started by" className="wrap-anywhere">
                  <StartedBy
                    orgId={orgId}
                    vaultId={row.vaultId}
                    startedBy={row.sessionStartedBy}
                  />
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
