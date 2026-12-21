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
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import { V2ApiError } from "@/lib/api/v2-client";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { servicePermissionPath } from "@/lib/navigation";
import { requestIdOf } from "@/lib/screens/refusals";
import { SessionServicesField } from "./session-services-field";
import { usePickableServices } from "./use-pickable-services";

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
 * "Add service" on a session's page: the vault's services that the
 * session does not have yet, with the same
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
  const [selected, setSelected] = useState<ReadonlySet<string>>(NONE);
  const busy = add.isPending;
  const has = new Set(session.services.map((service) => service.id));
  const { services, sharedFailed } = usePickableServices(every.data?.services, {
    vaultId: session.vaultId,
    enabled: open,
  });
  const rest = services?.filter((service) => !has.has(service.id));

  const close = (next: boolean) => {
    if (!busy) onOpenChange(next);
  };

  const submit = () => {
    if (busy || selected.size === 0) return;
    add
      .mutateAsync({
        session,
        serviceIds: [...selected],
        onAdded: (serviceId) =>
          setSelected((before) => {
            const next = new Set(before);
            next.delete(serviceId);
            return next;
          }),
      })
      .then(() => onOpenChange(false))
      // Shown in the dialog, which stays open with what is left ticked.
      .catch(() => undefined);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-lg"
        onCloseAutoFocus={() => {
          setSelected(NONE);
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
          {rest?.length === 0 ? (
            <p className="text-muted-foreground border p-3 text-sm">
              This session already has every service of its vault.
            </p>
          ) : (
            <SessionServicesField
              services={rest}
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
          {add.isError ? (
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
            <Button type="submit" loading={busy} disabled={selected.size === 0}>
              {busy ? "Adding…" : "Add"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
