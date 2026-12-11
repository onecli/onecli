import type { AuthKeyFailureLimit } from "./types";
import { createEditionSlot } from "./edition-state";

// Edition default: the hosted build counts failed auth key tries per client
// address and refuses an address that failed too often, before the key is
// looked up. Injected by `ensureEditionDefaults()`, keeping the Redis counter
// out of client bundles. With no hook there is none, as for the other
// throttles.
const slot = createEditionSlot<AuthKeyFailureLimit | null>(
  "authKeyFailureLimit",
  null,
);

/** Null resets to the edition default, used by tests. */
export const initAuthKeyFailureLimit = (limit: AuthKeyFailureLimit | null) =>
  slot.init(limit);

/** Package-internal: the edition-defaults injector. Not exported from the barrel. */
export const setDefaultAuthKeyFailureLimit = (limit: AuthKeyFailureLimit) =>
  slot.setCloudDefault(limit);

export const getAuthKeyFailureLimit = (): AuthKeyFailureLimit | null =>
  slot.get();
