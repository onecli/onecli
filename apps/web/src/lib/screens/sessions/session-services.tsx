"use client";

import { useState } from "react";
import Link from "next/link";
import { KeyRound, Plus, X } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import { useRemoveSessionService } from "@/hooks/use-agent-sessions";
import { useApps } from "@/hooks/use-apps";
import { useEveryVaultService } from "@/hooks/use-services";
import {
  useCanOpenSharedServices,
  useSharedServiceOptions,
} from "@private/vault-shared-services";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import { V2ApiError } from "@/lib/api/v2-client";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { serviceLink, servicePermissionPath } from "@/lib/navigation";
import { requestIdOf } from "@/lib/screens/refusals";
import { PermissionSummary } from "@/lib/screens/services/permission-summary";
import { ServiceName } from "@/lib/screens/services/service-name";
import { SharedChip } from "@/lib/screens/services/shared-chip";
import { AddSessionServiceDialog } from "./add-session-service-dialog";
import {
  givesNothingLine,
  type PickableService,
} from "./session-service-words";
import { isNotOver } from "./session-words";
import {
  SESSION_SERVICE_ROW_GRID,
  SessionServicesSkeleton,
} from "./session-services-skeleton";

export interface SessionServicesProps {
  orgId: string;
  session: Pick<
    AgentSession,
    "id" | "name" | "vaultId" | "status" | "services"
  >;
  /** The session's own read has answered: until then the list is the
   *  row's, with no services, and nothing is drawn as empty. */
  loaded: boolean;
}

const removeProblem = (error: unknown): string =>
  error instanceof V2ApiError && error.status === 409
    ? "This session is over, so nothing can be taken from it."
    : "Could not take the service away. Try again.";

/**
 * What a session may use: its services, each as the vault's list draws it,
 * with what agents may do with it, and a way to take it away. Add service
 * gives it one more of its vault's. A session that is over shows the same
 * list, read only: it is what Start again starts from.
 *
 * A source (a paired password manager) is not a service of the vault: it
 * has no permission and no page, so its row says only what it is.
 */
export const SessionServices = ({
  orgId,
  session,
  loaded,
}: SessionServicesProps) => {
  const live = isNotOver(session);
  // Read for the permission and the state of the session's own services:
  // a session with none, or one that is over, needs neither.
  const every = useEveryVaultService(
    session.vaultId,
    live && session.services.length > 0,
  );
  const hasApp = session.services.some((service) => service.kind === "app");
  const apps = useApps({ enabled: hasApp, vaultId: session.vaultId });
  const remove = useRemoveSessionService();
  const [addOpen, setAddOpen] = useState(false);
  // A shared service's level for this vault comes from the vault's shared
  // list, read only when the session holds one.
  const hasShared = session.services.some((service) => service.shared);
  const shared = useSharedServiceOptions({
    vaultId: session.vaultId,
    enabled: hasShared,
  });
  const canOpenShared = useCanOpenSharedServices(orgId);
  const byId = new Map<string, PickableService>(
    [...(every.data?.services ?? []), ...(shared.data ?? [])].map((service) => [
      service.id,
      service,
    ]),
  );

  return (
    <div className="flex flex-col gap-3">
      {live ? (
        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={() => setAddOpen(true)}>
            <Plus aria-hidden="true" />
            Add service
          </Button>
        </div>
      ) : null}
      {!loaded ? (
        // The list's row stands in for the session until its own read
        // answers, and the row has no services by name.
        <div aria-busy="true">
          <SessionServicesSkeleton />
          <span className="sr-only">Loading the session&apos;s services</span>
        </div>
      ) : session.services.length === 0 ? (
        <div className="bg-card flex flex-col items-center gap-2 rounded-lg border px-4 py-10 text-center">
          <p className="text-sm font-medium">
            {live
              ? "This session has no services"
              : "This session had no services"}
          </p>
          {live ? (
            <p className="text-muted-foreground text-sm">
              Its token works, and gives the agent nothing. Add a service.
            </p>
          ) : null}
        </div>
      ) : (
        <ul
          aria-label={`What ${session.name} may use`}
          className="bg-card divide-border-soft divide-y rounded-lg border"
        >
          {session.services.map((service) => {
            const own = byId.get(service.id);
            const nothing = own
              ? givesNothingLine(own.permissionSummary)
              : null;
            const failed =
              remove.isError && remove.variables?.serviceId === service.id;
            return (
              <li key={service.id} className="flex flex-col">
                <div className={SESSION_SERVICE_ROW_GRID}>
                  {service.kind === "source" ? (
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        aria-hidden="true"
                        className="bg-muted text-muted-foreground hidden size-8 shrink-0 items-center justify-center sm:flex"
                      >
                        <KeyRound className="size-4" />
                      </span>
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span
                          className="truncate text-sm font-medium"
                          title={service.name}
                        >
                          {service.name}
                        </span>
                        <span className="text-muted-foreground text-xs">
                          External source
                        </span>
                      </div>
                    </div>
                  ) : (
                    <ServiceName
                      service={{
                        kind: service.kind,
                        app: service.app,
                        name: service.name,
                        state: own?.state ?? "ready",
                      }}
                      apps={apps.data}
                      href={
                        serviceLink(
                          orgId,
                          session.vaultId,
                          service,
                          canOpenShared,
                        ) ?? undefined
                      }
                    >
                      {service.shared ? <SharedChip /> : null}
                    </ServiceName>
                  )}
                  <span className="hidden sm:block">
                    {own ? (
                      <PermissionSummary summary={own.permissionSummary} />
                    ) : null}
                  </span>
                  {live ? (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      // 44px on a phone: it is a write with no confirm,
                      // beside the row's link.
                      className="max-sm:size-11"
                      aria-label={`Take ${service.name} away from ${session.name}`}
                      disabled={remove.isPending}
                      loading={
                        remove.isPending &&
                        remove.variables?.serviceId === service.id
                      }
                      onClick={() =>
                        remove.mutate({ session, serviceId: service.id })
                      }
                    >
                      <X aria-hidden="true" />
                    </Button>
                  ) : (
                    <span />
                  )}
                </div>
                {nothing && live ? (
                  <p className="text-muted-foreground px-4 pb-3 text-xs">
                    {nothing}{" "}
                    <Link
                      href={servicePermissionPath(
                        orgId,
                        session.vaultId,
                        service,
                      )}
                      className={cn(TEXT_LINK_CLASS, "font-medium")}
                    >
                      Set its permission
                    </Link>
                  </p>
                ) : null}
                {failed ? (
                  <p
                    role="alert"
                    className="text-destructive px-4 pb-3 text-sm"
                  >
                    {removeProblem(remove.error)}
                    <RequestIdLine requestId={requestIdOf(remove.error)} />
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {live ? (
        <p className="text-muted-foreground text-right text-xs">
          A change reaches the agent on its next request. What it may do with
          each service is set on the service, for every session.
        </p>
      ) : null}
      <AddSessionServiceDialog
        orgId={orgId}
        session={session}
        open={addOpen}
        onOpenChange={setAddOpen}
      />
    </div>
  );
};
