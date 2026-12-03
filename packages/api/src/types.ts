import type { AuthContext } from "./providers";
import type { SessionUserContext } from "./middleware/auth/session";
import type { ConnectTokenPrincipal } from "./services/connect-token-auth";
import type { AgentPrincipal } from "./services/agent-auth";

export type ApiEnv = {
  Variables: {
    auth: AuthContext;
    /** Set by `sessionAuth()` — the person only, no tenancy. */
    sessionUser: SessionUserContext;
    /**
     * Set by `auth({ requireOrganization: false })` instead of `auth` when a
     * signed-in session named no scope. Unset on every other call.
     */
    unscopedPerson?: SessionUserContext;
    /**
     * Set by `auth()` as soon as the caller is known, BEFORE its key and
     * role checks, so a 403 from those checks can still be audited against
     * the caller (`middleware/failure-audit.ts`). Never read for access.
     */
    auditCaller: AuthContext;
    /**
     * Set on a `/v2` route with `auth: "connect"` when the caller sent a
     * vault's connect token. `auth` is then unset: a connect token is never
     * a person.
     */
    connectToken?: ConnectTokenPrincipal;
    /**
     * Set on a `/v2` route with `auth: "agent"`: the agent whose own
     * credential the caller sent. `auth` is then unset: an agent is never a
     * person.
     */
    agent: AgentPrincipal;
  };
};
