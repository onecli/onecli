import { buildCapability } from "@onecli/api/lib/build-capabilities";
import type { AuthUser } from "./types";

/**
 * Server session by the installed `localSignIn` answer. Both arms load
 * lazily: the build's own sign-in runs its setup at module scope (it must
 * never load where the local sign-in runs), and the local module pulls in the
 * database-backed session reader. Neither belongs in the other's server
 * graph. The chosen arm is resolved once per process and memoized here.
 */
let implPromise: Promise<() => Promise<AuthUser | null>> | null = null;

const loadImpl = (): Promise<() => Promise<AuthUser | null>> =>
  (implPromise ??= buildCapability("localSignIn")
    ? import("@/lib/auth/auth-server-onprem").then(
        (m) => m.getServerSessionImpl,
      )
    : import("@private/sign-in-server").then((m) => m.getHostedSession));

export const getServerSessionImpl = async (): Promise<AuthUser | null> =>
  (await loadImpl())();
