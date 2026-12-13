import type { SessionEnforcer } from "./types";
import { createEditionSlot } from "./edition-state";

// Default: no enforcer, so every authenticated session is allowed. A build
// may install one through `ensureEditionDefaults()`, which keeps its module
// out of client bundles.
const slot = createEditionSlot<SessionEnforcer | null>("sessionEnforcer", null);

/** Null resets to the edition default — used by tests. */
export const initSessionEnforcer = (e: SessionEnforcer | null) => slot.init(e);

/** Package-internal: the edition-defaults injector. Not exported from the barrel. */
export const setDefaultSessionEnforcer = (e: SessionEnforcer) =>
  slot.setCloudDefault(e);

export const getSessionEnforcer = (): SessionEnforcer | null => slot.get();
