// The built-in dev defaults: what a host-run stack needs and nobody would think
// to set. Applied ONLY when a key is absent from both `.env` and the shell. A
// present-empty `KEY=` in `.env` counts as set (that is how you disable one).

import { homedir } from "node:os";
import { join } from "node:path";

const DEV_DEFAULTS = {
  // better-auth refuses sign-in/sign-up POSTs from any origin it was not told
  // about, and dev can't enumerate its origins anyway: the dev server proxies
  // the whole stack under itself, and that origin may be an ad-hoc tunnel
  // whose hostname exists for one run. So dev trusts every origin. DEV ONLY:
  // the api ignores this flag outright when NODE_ENV=production.
  DEV_TRUST_ANY_AUTH_ORIGIN: "1",
  // Where the api reads the gateway's CA to serve to install flows. The
  // gateway writes it on its first boot; the api re-reads it on demand.
  GATEWAY_CA_PEM_FILE: join(homedir(), ".onecli", "gateway", "ca.pem"),
  // Where the api reaches the gateway. Unset, the api assumes this machine only
  // while the public address is localhost: with a tunnel named, approvals would
  // answer 503 and cache flushes would be skipped.
  GATEWAY_INTERNAL_URL: "http://localhost:10255",
};

/** The environment `pnpm dev` starts the stack with. */
export const withDevDefaults = (env) => ({ ...DEV_DEFAULTS, ...env });
