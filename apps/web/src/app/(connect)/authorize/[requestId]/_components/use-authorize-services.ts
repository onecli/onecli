"use client";

import { useState } from "react";
import { useEveryVaultService } from "@/hooks/use-services";
import { useCatalogApps } from "@/hooks/use-vault-pick";
import { SESSION_SERVICES_MAX } from "@/lib/api/v2-agent-sessions";
import { canBePicked } from "@/lib/screens/sessions/session-service-words";
import { usePickableServices } from "@/lib/screens/sessions/use-pickable-services";

/** The vault a chat app would use, with its organization: the page's
 *  address names neither, so every read names both. */
export interface AuthorizePlace {
  organizationId: string;
  vaultId: string;
}

/**
 * What the app would get in a vault: the vault's services and the shared
 * ones it may use, as New agent session lists them, every one ticked to
 * start. The ticks belong to the vault they were made in: another vault
 * starts with every one of its own ticked. A tick whose service has left
 * the list since (deleted, or pushed past the cut by a new one) is
 * dropped, so what is approved is what is shown. No vault, no read.
 *
 * Each of the two lists is read up to the most a session takes, so the two
 * together can pass it. The list is cut there, the vault's own first, and
 * `cut` says so: every one ticked is then a start the API takes.
 */
export const useAuthorizeServices = (place: AuthorizePlace | null) => {
  const every = useEveryVaultService(
    place?.vaultId ?? "",
    place !== null,
    place?.organizationId,
  );
  const apps = useCatalogApps(place?.organizationId);
  const pickable = usePickableServices(every.data?.services, {
    vaultId: place?.vaultId,
    organizationId: place?.organizationId,
  });
  const services = pickable.services?.slice(0, SESSION_SERVICES_MAX);
  const [ticked, setTicked] = useState<{
    vaultId: string;
    ids: ReadonlySet<string>;
  } | null>(null);
  const all = new Set(
    (services ?? []).filter(canBePicked).map((service) => service.id),
  );
  return {
    every,
    /** Undefined until the vault's own and the shared ones are both read. */
    services,
    /** The vault and what is shared with it hold more than is listed. */
    cut:
      pickable.services !== undefined &&
      (every.data?.truncated === true ||
        (!pickable.sharedFailed && !pickable.sharedComplete) ||
        pickable.services.length > SESSION_SERVICES_MAX),
    apps: apps.data,
    sharedFailed: pickable.sharedFailed,
    selected:
      ticked !== null && ticked.vaultId === place?.vaultId
        ? new Set([...ticked.ids].filter((id) => all.has(id)))
        : all,
    choose: (ids: ReadonlySet<string>) => {
      if (place !== null) setTicked({ vaultId: place.vaultId, ids });
    },
  };
};
