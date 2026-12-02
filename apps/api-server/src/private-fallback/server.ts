import type { Hono } from "hono";
import type { ApiHooks } from "@onecli/api/hooks";

// `@private/server` resolves here when this build has no `src/private` folder
// (tsconfig `paths`). It adds nothing to the shared API, and the self-hosted
// sign-in is the only one.
export { onpremSessionProvider as sessionProvider } from "@onecli/api/lib/onprem-session-provider";
export { onpremSessionHooks as sessionHooks } from "@onecli/api/lib/onprem-session-hooks";
export { onpremSessionFreshness as sessionFreshness } from "@onecli/api/lib/onprem-session-freshness";

export const apiHooks: ApiHooks = {};

/** No apps beside the API. */
export const mountApps = (app: Hono): void => {
  void app;
};

/** No background jobs. */
export const startJobs = (): void => {};
