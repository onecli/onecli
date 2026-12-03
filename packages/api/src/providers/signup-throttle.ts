import type { SignupThrottle } from "./types";
import { createEditionSlot } from "./edition-state";

// Edition default: the hosted build rate-limits the two `/v2/agent-signups`
// calls that need no sign-in (start, collect) per client address, in front
// of the handler. Injected by `ensureEditionDefaults()`, keeping the Redis
// limiter out of client bundles. With no hook there is none: the sign-up's
// own limit in PostgreSQL still counts new sign-ups per address.
const slot = createEditionSlot<SignupThrottle | null>("signupThrottle", null);

/** Null resets to the edition default, used by tests. */
export const initSignupThrottle = (t: SignupThrottle | null) => slot.init(t);

/** Package-internal: the edition-defaults injector. Not exported from the barrel. */
export const setDefaultSignupThrottle = (t: SignupThrottle) =>
  slot.setCloudDefault(t);

export const getSignupThrottle = (): SignupThrottle | null => slot.get();
