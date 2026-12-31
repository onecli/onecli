"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { ConnectLayout } from "@/app/(connect)/app-connect/_components/connect-layout";
import { appById, useApps } from "@/hooks/use-apps";
import { useEveryVaultApp } from "@/hooks/use-services";
import { useVault } from "@/hooks/use-vaults";
import { iconPath } from "@/lib/api/v2-apps";
import { ConnectDone } from "@/lib/connect/connect-done";
import { ConnectPending } from "@/lib/connect/connect-pending";
import { appConnectPath } from "@/lib/navigation";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { useSharedServiceOptions } from "@private/vault-shared-services";
import { ConnectCardSkeleton } from "./connect-card-skeleton";
import { linkConnectStep } from "./link-connect-step";
import { ServiceOffNotice } from "./service-off-notice";

export interface AppLinkConnectProps {
  orgId: string;
  vaultId: string;
  /** The app the link names: only a question to the catalogue. */
  appId: string;
}

/**
 * An app the link asks for. Already in the vault (its own or shared with
 * it) and working: says so and ends. In the vault but turned off: one
 * button turns it on. In the vault but signed out: its account signs in
 * again. The organization keeps it from this vault: one line. Else on to
 * the app's own connect window, which goes to its sign-in at once. Its
 * address is built from the catalogue's id and the vault the API answered
 * with.
 */
export const AppLinkConnect = ({
  orgId,
  vaultId,
  appId,
}: AppLinkConnectProps) => {
  const router = useRouter();
  const vault = useVault(vaultId);
  const apps = useApps({ vaultId });
  const services = useEveryVaultApp(vaultId);
  const shared = useSharedServiceOptions({ vaultId, every: true });
  const step = linkConnectStep({
    vault: vault.data,
    app: appById(apps.data, appId),
    services: services.data,
    shared: shared.data,
    failed: vault.isError || apps.isError || services.isError || shared.isError,
    appsLoaded: apps.data !== undefined,
  });
  const go =
    step.kind === "connect" || step.kind === "reconnect"
      ? appConnectPath(step.app.id, {
          connectionId: step.kind === "reconnect" ? step.serviceId : undefined,
          vaultId: step.vault.id,
          // A vault's connect: the organization only names its settings.
          settingsOrgId: orgId,
          now: true,
        })
      : null;

  // A navigation is a side effect of the answers, not a fetch.
  useEffect(() => {
    if (go !== null) router.replace(go);
  }, [go, router]);

  if (step.kind === "not_found") return <ScreenNotFound />;
  if (step.kind === "wait") return <ConnectCardSkeleton />;
  if (go !== null) return <ConnectPending label="Opening the connect" />;

  const { app, vault: found } = step;
  const already = step.kind === "already";
  const off = step.kind === "off";
  return (
    <ConnectLayout
      appName={app.name}
      appIcon={iconPath(app.icon) ?? undefined}
      appDarkIcon={iconPath(app.darkIcon) ?? undefined}
      variant={already ? "success" : off ? "default" : "error"}
      title={
        already
          ? "Already connected"
          : off
            ? `${app.name} is turned off`
            : `${app.name} is not allowed`
      }
    >
      {already ? (
        <ConnectDone
          name={app.name}
          vault={{ id: found.id, name: found.name }}
          orgId={orgId}
          already
        />
      ) : step.kind === "off" ? (
        <ServiceOffNotice
          appName={app.name}
          vaultName={found.name}
          serviceId={step.serviceId}
        />
      ) : (
        <p className="py-4 text-center text-sm text-balance text-muted-foreground">
          Your organization does not allow {app.name} in {found.name}. Ask an
          admin.
        </p>
      )}
    </ConnectLayout>
  );
};
