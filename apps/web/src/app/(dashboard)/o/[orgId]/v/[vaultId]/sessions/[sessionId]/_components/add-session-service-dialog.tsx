"use client";

import { useState } from "react";
import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useAddSessionServices } from "@/hooks/use-agent-sessions";
import { useApps } from "@/hooks/use-apps";
import { useEveryVaultService } from "@/hooks/use-services";
import { useSources } from "@/hooks/use-sources";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import { V2ApiError } from "@/lib/api/v2-client";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { servicePermissionPath } from "@/lib/navigation";
import { requestIdOf } from "@/lib/screens/refusals";
import { SessionServicesField } from "@/lib/screens/sessions/session-services-field";
import {
  listableSources,
  sourceRefusal,
} from "@/lib/screens/sessions/session-source-words";
import { usePickableServices } from "@/lib/screens/sessions/use-pickable-services";

export interface AddSessionServiceDialogProps {
  orgId: string;
  session: Pick<AgentSession, "id" | "name" | "vaultId" | "services">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const NONE: ReadonlySet<string> = new Set();

const addProblem = (error: unknown): string => {
  if (error instanceof V2ApiError && error.status === 409)
    return "This session is over, so nothing can be added to it.";
  if (error instanceof V2ApiError && error.status === 404)
    return "That service is no longer in this vault, or the session is gone.";
  return "Could not add the service. Try again.";
};

/**
 * "Add service" on a session's page: the vault's services, and its paired
 * password managers, that the session does not have yet, with the same
 * rows as a new session's list. Each ticked one is given in its own call,
 * so one refusal names itself and the rest still land.
 */
export const AddSessionServiceDialog = ({
  orgId,
  session,
  open,
  onOpenChange,
}: AddSessionServiceDialogProps) => {
  const every = useEveryVaultService(session.vaultId, open);
  const apps = useApps({ enabled: open, vaultId: session.vaultId });
  const add = useAddSessionServices();
  const paired = useSources(session.vaultId, { enabled: open });
  const [selected, setSelected] = useState<ReadonlySet<string>>(NONE);
  const [selectedSources, setSelectedSources] =
    useState<ReadonlySet<string>>(NONE);
  const busy = add.isPending;
  const has = new Set(session.services.map((service) => service.id));
  const { services, sharedFailed } = usePickableServices(every.data?.services, {
    vaultId: session.vaultId,
    enabled: open,
  });
  const rest = services?.filter((service) => !has.has(service.id));
  // Only what can be added is offered: a password manager a session can
  // list and does not list yet. One that is used through keys is not a
  // thing to add to a session.
  const restSources = listableSources(paired.data ?? []).filter(
    (source) => !has.has(source.id),
  );
  const sourceProblem = add.isError ? sourceRefusal(add.error) : null;
  // Both lists are read before anything can be ticked.
  const sourcesRead = paired.data !== undefined || paired.isError;
  // Only what is still offered is sent: a password manager the list no
  // longer offers is dropped with its row.
  const offered = new Set(restSources.map((source) => source.id));
  const ticked = [
    ...selected,
    ...[...selectedSources].filter((id) => offered.has(id)),
  ];

  const close = (next: boolean) => {
    if (!busy) onOpenChange(next);
  };

  const submit = () => {
    if (busy || ticked.length === 0) return;
    add
      .mutateAsync({
        session,
        // A password manager is given by the same call as a service.
        serviceIds: ticked,
        onAdded: (serviceId) => {
          const without = (before: ReadonlySet<string>) => {
            const next = new Set(before);
            next.delete(serviceId);
            return next;
          };
          setSelected(without);
          setSelectedSources(without);
        },
      })
      .then(() => onOpenChange(false))
      // Shown in the dialog, which stays open with what is left ticked. A
      // refused password manager means the list here was stale.
      .catch((error: unknown) => {
        if (sourceRefusal(error) !== null) void paired.refetch();
      });
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-lg"
        onCloseAutoFocus={() => {
          setSelected(NONE);
          setSelectedSources(NONE);
          add.reset();
        }}
      >
        <DialogHeader>
          <DialogTitle>Add service to {session.name}</DialogTitle>
          <DialogDescription>
            The agent can use it from its next request, with the same token.
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="flex min-w-0 flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {sourcesRead && rest?.length === 0 && restSources.length === 0 ? (
            <p className="text-muted-foreground border p-3 text-sm">
              This session already has every service of its vault.
            </p>
          ) : (
            <SessionServicesField
              services={sourcesRead ? rest : undefined}
              sources={{
                paired: restSources,
                selected: selectedSources,
                failed: paired.isError,
                problem: sourceProblem,
                onChange: (next) => {
                  setSelectedSources(next);
                  add.reset();
                },
              }}
              apps={apps.data}
              selected={selected}
              disabled={busy}
              sharedFailed={sharedFailed}
              serviceHref={(service) =>
                servicePermissionPath(orgId, session.vaultId, {
                  id: service.id,
                  shared: service.shared !== undefined,
                })
              }
              onChange={(next) => {
                setSelected(next);
                add.reset();
              }}
            />
          )}
          {every.isError ? (
            <p role="alert" className="text-destructive text-sm">
              Could not load this vault&rsquo;s services. Close this and try
              again.
              <RequestIdLine requestId={requestIdOf(every.error)} />
            </p>
          ) : null}
          {add.isError && sourceProblem === null ? (
            <p role="alert" className="text-destructive text-sm">
              {addProblem(add.error)}
              <RequestIdLine requestId={requestIdOf(add.error)} />
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => close(false)}
            >
              Cancel
            </Button>
            <Button type="submit" loading={busy} disabled={ticked.length === 0}>
              {busy ? "Adding…" : "Add"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
