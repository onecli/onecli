import type { AuthContext } from "./providers";
import type { SessionUserContext } from "./middleware/auth/session";
import type { AgentSessionPrincipal } from "./services/agent-session-auth";
import type { CheckedIdentityKey } from "./services/auth-key-check";
import type { IdentityPrincipal } from "./services/identity-auth";
import type { SignupCaller } from "./services/agent-signup-service";

export type ApiEnv = {
  Variables: {
    /**
     * The person or key that called. Unset when an agent session or an
     * identity called (see `agentSession`, `identity`): the type says it is
     * always there, so a handler on a `userOrIdentity` route must ask for
     * the other caller first.
     */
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
     * Set on a `/v2` route with `auth: "agentSession"`: the agent session
     * whose own token the caller sent. `auth` is then unset: a session is
     * never a person.
     */
    agentSession: AgentSessionPrincipal;
    /**
     * Set on a `/v2` route with `auth: "identity"` or `"device"`, and on
     * one with `userOrIdentity` when an identity called: the machine whose
     * auth key, or the device whose device key, the caller sent. `auth` is
     * then unset: an identity is never a person. Unset when a person called
     * (a device key that may `manage` calls as its person there).
     */
    identity?: IdentityPrincipal;
    /**
     * An identity key's check a `/v2` route's middleware made before it
     * handed the call to the person's path, so `auth()` reads it instead
     * of looking the key up again. Never read for access on its own.
     */
    checkedIdentityKey?: CheckedIdentityKey;
    /**
     * Set on a `/v2` route with `auth: "signupKey"`: the sign-up whose own
     * key the caller sent, and the key's identity while it has a row. Set
     * together with `identity` for a key that checked out as one.
     */
    signupKey?: SignupCaller;
  };
};
