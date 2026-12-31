"use client";

import { useState } from "react";
import { appById, useApps } from "@/hooks/use-apps";
import { useEveryVaultService } from "@/hooks/use-services";
import { canBePicked, pickerLines } from "../session-service-words";
import { usePickableServices } from "../use-pickable-services";
import { pickedSelection } from "./picked-selection";
import { serviceRefs } from "./service-refs";

/**
 * What a session started from My computer or a sandbox may use, as the
 * command or the prompt names it: every service (the CLI's default,
 * which also gives the ones shared with the vault), or the vault's own
 * that the person ticked. The CLI finds only the vault's own by name,
 * so only those can be ticked.
 */
export const useSessionAccess = (vaultId: string) => {
  const every = useEveryVaultService(vaultId);
  const apps = useApps({ vaultId });
  const own = every.data?.services;
  const { services, sharedFailed, sharedComplete } = usePickableServices(own, {
    vaultId,
  });
  const all = (services ?? []).filter(canBePicked);
  // False only when every read answered and none can be given: a failed
  // read of the shared ones says nothing about them, so the doors stay.
  const hasServices =
    services === undefined
      ? undefined
      : all.length > 0
        ? true
        : sharedFailed
          ? undefined
          : false;
  // Every service the session could be given is known: the vault's own and
  // the shared ones were both read to their end. Only then can "every one"
  // be chosen, as otherwise it gives more than the picker shows.
  const canPickAll =
    services !== undefined && sharedComplete && every.data?.truncated === false;
  // Null: every one. The person's ticks are kept across the steps.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  // When either list could not be read to its end (the shared ones failed,
  // or one stopped at the most a session takes), "every one" would give
  // services nobody was shown: the vault's own that were shown are named
  // instead.
  const chosen =
    picked ??
    (services !== undefined && !canPickAll && (own?.length ?? 0) > 0
      ? new Set((own ?? []).map((s) => s.id))
      : null);
  const ticked =
    chosen === null ? null : (own ?? []).filter((s) => chosen.has(s.id));
  return {
    /** The vault's own services, which can be ticked. */
    own,
    /** Every service a session could be given, as the picker lists them:
     *  the vault's own, then the shared ones it may use. Undefined until
     *  both are read. */
    options: services === undefined ? undefined : all,
    apps: apps.data,
    /** Undefined until both the vault's and the shared services are
     *  read, and when the shared ones cannot be read and the vault has
     *  none of its own: nothing is known to be missing. */
    hasServices,
    failed: every.isError,
    /** The organization's shared services could not be read: the picker
     *  lists the vault's own alone, and says so. */
    sharedFailed,
    retry: () => void every.refetch(),
    retrying: every.isFetching,
    error: every.error,
    /** The ids ticked in the picker. */
    selected: chosen ?? new Set((own ?? []).map((s) => s.id)),
    /** All of them again only when every one the session could be given
     *  is known and ticked: the picker lists the vault's own, and "all"
     *  gives the shared ones too. A vault with more services, its own or
     *  shared, than the picker read keeps the ticked ids: "all" would
     *  give the rest too. */
    choose: (next: ReadonlySet<string>) =>
      setPicked(pickedSelection(next, all, canPickAll)),
    /** "Every service" can be chosen: both lists were read in full. When
     *  not, a shared one cannot be ticked, as only every service brings
     *  it. */
    canPickAll,
    /** What the session gets, for the chips. */
    gets: ticked ?? all,
    /** As `--services` takes them. Null: all of them. By id when the
     *  vault has more of its own than the picker read. Undefined until
     *  both lists are read, and when the vault's own cannot be read:
     *  what the session gets is not known yet, and a command or a prompt
     *  drawn then would give every service. */
    refs:
      services === undefined
        ? undefined
        : serviceRefs(
            ticked ?? "all",
            own ?? [],
            every.data?.truncated === false,
          ),
    /** Nothing is ticked: there is nothing to start. */
    none: ticked !== null && ticked.length === 0,
    /** A service by the word a person picks it by ("GitHub"). */
    nameOf: (id: string): string | null => {
      const service = all.find((s) => s.id === id);
      if (!service) return null;
      const app =
        service.kind === "app" ? appById(apps.data, service.app) : null;
      return pickerLines(service, app).title;
    },
  };
};

export type SessionAccess = ReturnType<typeof useSessionAccess>;
