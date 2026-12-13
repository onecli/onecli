import type { AgentSessionRequestThrottle } from "./types";
import { createEditionSlot } from "./edition-state";

// Edition default: the hosted build rate-limits the two `/v2/agent-session-requests`
// calls that need no sign-in (start, collect) per client address, in front
// of the handler. Injected by `ensureEditionDefaults()`, keeping the Redis
// limiter out of client bundles. With no hook there is none: the request's
// own limit in PostgreSQL still counts new requests per address.
const slot = createEditionSlot<AgentSessionRequestThrottle | null>(
  "agentSessionRequestThrottle",
  null,
);

/** Null resets to the edition default, used by tests. */
export const initAgentSessionRequestThrottle = (
  t: AgentSessionRequestThrottle | null,
) => slot.init(t);

/** Package-internal: the edition-defaults injector. Not exported from the barrel. */
export const setDefaultAgentSessionRequestThrottle = (
  t: AgentSessionRequestThrottle,
) => slot.setCloudDefault(t);

export const getAgentSessionRequestThrottle =
  (): AgentSessionRequestThrottle | null => slot.get();
