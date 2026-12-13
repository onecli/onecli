"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery, type UseQueryOptions } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { connectedServiceQuery } from "@/hooks/use-services";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { useConnectWindow } from "@/hooks/use-connect-window";
import type { ConnectPopupOptions } from "@/lib/connect-popup";
import type { QueryKeys } from "@/lib/api/keys";
import type { App } from "@/lib/api/v2-apps";
import type { Service, ServiceDetails } from "@/lib/api/v2-services";
import type { PickedVault } from "@/lib/screens/services/vault-picker";
import { AppIcon } from "./app-icon";
import { connectProblem, type ConnectStop } from "./add-service-words";
import { OwnAppLine } from "./own-app-line";
import type { OwnAppLink } from "./own-app-links";

/** What the step reads of the service a connect made. */
export type ConnectedApp = Pick<Service, "kind" | "app">;

/** Where a connect puts the app, and how the step knows it got there. */
export interface ConnectDestination<T extends ConnectedApp> {
  /** Where the app goes, in the step's words: "Connect Slack to <name>". */
  name: string;
  /** What the connect window is told: a vault, or the organization. */
  scope: Pick<ConnectPopupOptions, "vaultId" | "orgId">;
  /** The read of the service the window names, under the page's keys. */
  read: (queryKeys: QueryKeys, id: string) => UseQueryOptions<T>;
  /** Whether the service read is one of this destination's. */
  holds: (service: T) => boolean;
}

/** A vault as a connect's destination. */
export const vaultDestination = (
  vault: PickedVault,
): ConnectDestination<ServiceDetails> => ({
  name: vault.name,
  scope: { vaultId: vault.id },
  read: connectedServiceQuery,
  holds: (service) => service.vaultId === vault.id,
});

export interface ConnectAppStepProps<T extends ConnectedApp> {
  app: App;
  destination: ConnectDestination<T>;
  onBack: () => void;
  /** The app is where it was going: go on to the next step. */
  onConnected: (service: T) => void;
  /** True while the connect window is open, so the dialog stays open. */
  onBusy: (busy: boolean) => void;
  /** The settings page of this app's OAuth app, for a person who may see it. */
  ownApp?: OwnAppLink | null;
  /**
   * The connect window, opened in the press on Connect in the grid (so the
   * browser lets it through); null when the browser held it back. This
   * step starts waiting on it at once: there is no second screen to read.
   */
  window: Window | null;
}

const HOW: Record<App["connection"], string> = {
  oauth: "You sign in with the app, and it asks what OneCLI may use.",
  api_key: "You paste a key from the app.",
  credentials_import: "You paste the account details from the app.",
};

/**
 * One app picked from the catalogue, connected through the connect
 * window (`/app-connect/<app>`), told the destination. On success the
 * window sends the new connection's id, which is the service's id, and the
 * service is read through `/v2` before the dialog goes on. A service that is
 * not the destination's is not taken as this connect's result.
 */
export const ConnectAppStep = <T extends ConnectedApp>({
  app,
  destination,
  onBack,
  onConnected,
  onBusy,
  ownApp = null,
  window: given,
}: ConnectAppStepProps<T>) => {
  const heading = useRef<HTMLHeadingElement | null>(null);
  const [connectedId, setConnectedId] = useState<string | null>(null);
  const connectWindow = useConnectWindow<ConnectStop>({
    appId: app.id,
    scope: destination.scope,
    given,
    onConnected: ({ connectionId }) => {
      // The window names only a connection it created. Without one, the
      // account was already here: it was updated, and nothing was added.
      if (!connectionId) return "existing";
      // Still waiting: the read of the service below settles it.
      setConnectedId(connectionId);
      return undefined;
    },
  });
  const { waiting, stop, end } = connectWindow;
  const queryKeys = useQueryKeys();
  // Nothing is read until the window names a service.
  const connected = useQuery({
    ...destination.read(queryKeys, connectedId ?? ""),
    enabled: connectedId !== null,
  });

  // The grid that had the keyboard is gone: start reading from here.
  useEffect(() => {
    heading.current?.focus();
  }, []);

  // The dialog may not close while the window is open.
  useEffect(() => {
    onBusy(waiting);
  }, [waiting, onBusy]);

  // The read of the new service settles what this connect gave.
  const service = connected.data;
  const readFailed = connected.isError;
  // A message names its app, but any page of this site can post one, and
  // the id in it is only a claim. The service read decides: an app, of the
  // app picked, where it was going. Anything else is not taken.
  const ours =
    service !== undefined &&
    service.kind === "app" &&
    service.app === app.id &&
    destination.holds(service);
  useEffect(() => {
    if (!connectedId) return;
    if (readFailed) {
      setConnectedId(null);
      end("failed");
      return;
    }
    if (!service) return;
    // Reported once: the id is let go before the screen moves on.
    setConnectedId(null);
    if (!ours) {
      end("elsewhere");
      return;
    }
    end(null);
    onConnected(service);
  }, [connectedId, service, readFailed, ours, onConnected, end]);

  const problem = stop
    ? connectProblem(stop, app.name, destination.name)
    : null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <AppIcon icon={app.icon} darkIcon={app.darkIcon} />
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3
              ref={heading}
              tabIndex={-1}
              className="text-sm font-medium break-words outline-none"
            >
              Connect {app.name} to {destination.name}
            </h3>
            {app.database ? <Badge variant="outline">Database</Badge> : null}
          </div>
          <p className="text-muted-foreground text-sm">{app.description}</p>
          <p className="text-sm">{HOW[app.connection]}</p>
        </div>
      </div>
      <p role="status" aria-live="polite" className="text-sm">
        {waiting
          ? `Finish in the window that opened. This dialog closes when ${app.name} is connected.`
          : ""}
      </p>
      {problem ? (
        <p role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      ) : null}
      {ownApp ? <OwnAppLine link={ownApp} /> : null}
      <DialogFooter>
        <Button variant="outline" onClick={onBack} disabled={waiting}>
          Back to the apps
        </Button>
        {waiting ? (
          <Button
            variant="outline"
            onClick={connectWindow.focus}
            disabled={connectedId !== null}
          >
            Show the window
          </Button>
        ) : null}
        {/* The window was opened by the press on Connect in the grid: this
            button is only for opening it again after a stop. */}
        <Button onClick={connectWindow.reopen} disabled={waiting}>
          {waiting ? (
            <>
              <Loader2 className="animate-spin" aria-hidden="true" />
              Connecting…
            </>
          ) : (
            "Try again"
          )}
        </Button>
      </DialogFooter>
    </div>
  );
};
