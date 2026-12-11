"use client";

import { useQuery, type QueryKey } from "@tanstack/react-query";
import { TEST_KEY_HOST } from "@onecli/api/lib/test-key";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { useWatchWindow } from "@/hooks/use-watch-window";
import { list as listSessions } from "@/lib/api/v2-agent-sessions";
import { listDevices } from "@/lib/api/v2-devices";
import { listOfVault as listMachines } from "@/lib/api/v2-machines";
import { list as listServices, type Service } from "@/lib/api/v2-services";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import type { SetupState } from "@/lib/get-started";

/** How often a step that is not done yet is asked about again. */
export const SETUP_POLL_MS = 5_000;

/** The key a new account starts with is not a service the person added:
 *  it is there for a first test call alone. */
const isSeededTestKey = (service: Pick<Service, "hosts">): boolean =>
  service.hosts.length === 1 && service.hosts[0] === TEST_KEY_HOST;

/**
 * Whether one thing a step needs is there, kept true to the API three
 * ways, so the card never shows less than what is there:
 *
 * 1. Its key sits under the list its own writes refresh (a service added
 *    or deleted, a session started, a machine made): a write made in the
 *    dashboard asks it again at once.
 * 2. While it is not there, it asks again every 5 s for what happens
 *    outside this page (an agent that signs in or starts a session, a
 *    teammate), while the page watches (`useWatchWindow`).
 * 3. It asks again when the person comes back to the tab.
 *
 * Once it is there, it stays fresh until a write says otherwise.
 */
const useCheck = (
  queryKey: QueryKey,
  find: () => Promise<boolean>,
  enabled: boolean,
  watching: boolean,
) =>
  useQuery({
    queryKey,
    queryFn: find,
    enabled,
    staleTime: (query) => (query.state.data === true ? Infinity : 0),
    refetchInterval: (query) =>
      watching && query.state.data !== true ? SETUP_POLL_MS : false,
    retry: retryUnlessRefused,
  });

/**
 * The Get started card's three steps for one vault, as the API answers
 * them. Undefined until every check has answered, so the card never shows
 * a step as open that is in fact done.
 *
 * - The agent: a device of the person's in this organization (one
 *   `onecli login` made), or a machine of the vault.
 * - A service: any but the test key a new account starts with.
 * - An agent session: any, live or over.
 *
 * `enabled` false (the card was closed): nothing is asked.
 */
export const useGetStartedProgress = (
  vaultId: string,
  enabled: boolean,
): SetupState | undefined => {
  const queryKeys = useQueryKeys();
  const watching = useWatchWindow();
  const device = useCheck(
    queryKeys.v2.devices.setup(),
    async () => (await listDevices(null, 1)).data.length > 0,
    enabled,
    watching,
  );
  const machine = useCheck(
    queryKeys.v2.machines.setup(vaultId),
    async () => (await listMachines(vaultId, null, 1)).data.length > 0,
    enabled,
    watching,
  );
  // Two rows tell the test key apart from a service of the person's.
  const service = useCheck(
    queryKeys.v2.services.setup(vaultId),
    async () =>
      (await listServices(vaultId, null, null, 2)).data.some(
        (row) => !isSeededTestKey(row),
      ),
    enabled,
    watching,
  );
  const session = useCheck(
    queryKeys.v2.agentSessions.setup(vaultId),
    async () => (await listSessions({ vaultId, limit: 1 })).data.length > 0,
    enabled,
    watching,
  );
  if (
    device.data === undefined ||
    machine.data === undefined ||
    service.data === undefined ||
    session.data === undefined
  )
    return undefined;
  return {
    agent: device.data ? "device" : machine.data ? "machine" : null,
    service: service.data,
    session: session.data,
  };
};
