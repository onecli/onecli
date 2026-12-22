import type { AppFilter } from "./types";
import { createEditionSlot } from "./edition-state";

// Which apps a workspace may reach. A build that installs the `appFilter`
// hook filters the connect picker by the org's list; injected by
// `ensureEditionDefaults()`, keeping that module out of client bundles.
// With no hook every app is reachable.
const slot = createEditionSlot<AppFilter | null>("reachableApps", null);

/** Package-internal: the edition-defaults injector. Not exported from the barrel. */
export const setDefaultReachableApps = (p: AppFilter) =>
  slot.setCloudDefault(p);

export const getReachableApps = (): AppFilter | null => slot.get();

/** The same filter, for the `/v2` app list: which apps a vault may connect. */
export const vaultAppFilter = (): AppFilter | null => slot.get();
