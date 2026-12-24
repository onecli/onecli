"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { TriangleAlert, X } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { appById, useApps } from "@/hooks/use-apps";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useEveryVaultApp } from "@/hooks/use-services";
import { useVault } from "@/hooks/use-vaults";
import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import { vaultPath } from "@/lib/navigation";
import { ReconnectAppButton } from "./reconnect-app-button";

/**
 * Where this browser remembers the notice a person closed: the time of the
 * newest refusal it was about (the vault's `needsAttentionSince`). A later
 * refusal, of the same app or another, is a later time and is said again.
 */
export const reconnectNoticeClosedKey = (vaultId: string): string =>
  `onecli:reconnect-notice-closed:${vaultId}`;

/** A service as the notice names it: `Gmail (alex@example.com)`. */
const nameOf = (service: Service, apps: readonly App[] | undefined) => {
  const app = appById(apps, service.app)?.name;
  return app && app !== service.name
    ? `${app} (${service.name})`
    : service.name;
};

const listed = (names: string[]): string =>
  `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * What the notice says about the apps that must be signed in to again.
 * With no name (their list did not load) it still says so.
 */
export const reconnectNoticeWords = (names: string[]): string =>
  names.length === 0
    ? "An app in this vault needs you to sign in again. Agents can't use it until you do."
    : names.length === 1
      ? `${names[0]} needs you to sign in again. Agents can't use it until you do.`
      : `${names.length} apps need you to sign in again: ${listed(names)}. Agents can't use them until you do.`;

export interface ReconnectNoticeProps {
  orgId: string;
  vaultId: string;
}

/**
 * Over every page of a vault: an app of it must be signed in to again, with
 * the way to fix it. One app has its Reconnect here. Several send the
 * person to Services, where each row has its own. Closed, it stays closed
 * in this browser until an app is refused again.
 *
 * The box is drawn as soon as the vault says one needs it, with a skeleton
 * where the names go, so the page under it does not move when they come.
 */
export const ReconnectNotice = ({ orgId, vaultId }: ReconnectNoticeProps) => {
  const pathname = usePathname();
  const servicesPath = vaultPath(orgId, vaultId, "services");
  const [closed, setClosed] = useLocalStorage(
    reconnectNoticeClosedKey(vaultId),
  );
  const since = useVault(vaultId).data?.needsAttentionSince ?? null;
  // Both times are ISO 8601 in UTC, which sort as text.
  const shown = since !== null && (closed === null || closed < since);
  // Read only for a vault that says so, which nearly none does.
  const every = useEveryVaultApp(vaultId, shown);
  const catalogue = useApps({ enabled: shown });
  if (!shown) return null;

  const needed = (every.data ?? []).filter(
    (service) => service.state === "reauth_required",
  );
  // Signed in to again since the vault was read.
  if (every.data && needed.length === 0) return null;

  // Neither read is waited for once it failed.
  const loading = every.isPending || catalogue.isPending;
  const [first] = needed;

  return (
    <div className="border-ask-border bg-ask-wash text-ask-foreground mb-6 flex items-start gap-3 rounded-lg border px-4 py-3 text-sm">
      <TriangleAlert className="mt-1.5 size-4 shrink-0" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div
          role="status"
          aria-busy={loading}
          className="w-full min-w-0 flex-1 py-1 wrap-anywhere"
        >
          {loading ? (
            <>
              <Skeleton className="bg-ask-border/60 my-0.5 h-4 w-full max-w-lg" />
              {/* On a phone the words take three lines. */}
              <Skeleton className="bg-ask-border/60 my-1 h-4 w-full sm:hidden" />
              <Skeleton className="bg-ask-border/60 my-0.5 h-4 w-1/2 sm:hidden" />
            </>
          ) : (
            reconnectNoticeWords(
              needed.map((service) => nameOf(service, catalogue.data)),
            )
          )}
        </div>
        {loading ? (
          <Skeleton className="bg-ask-border/60 h-7 w-22 shrink-0" />
        ) : first && needed.length === 1 ? (
          <ReconnectAppButton
            service={first}
            appName={appById(catalogue.data, first.app)?.name ?? null}
          />
        ) : pathname === servicesPath ? null : (
          <Button asChild variant="outline" size="sm">
            <Link href={servicesPath}>Go to Services</Link>
          </Button>
        )}
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={() => setClosed(since)}
        aria-label="Close this notice"
      >
        <X aria-hidden="true" />
      </Button>
    </div>
  );
};
