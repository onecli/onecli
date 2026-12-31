// The address a failed OAuth callback sends the connect window to.
//
// The window offers to try again, and a retry starts at the authorize leg,
// which must be told the vault (or organization) and, for a connection
// being signed in to again, which one. The callback is the only place that
// still knows them (from the signed state), so it hands them back. Without
// them the retry named no scope and the API answered 401.
//
// Ids only, the same ones the success redirect carries. The authorize leg
// checks the caller's access to them again.

import type { OAuthStatePayload } from "../lib/oauth-state";
import { RECORD_ID_RE } from "../lib/record-id";

/**
 * The agent session a connect link names, or undefined when it does not
 * read as an id of ours. It is never looked up here: it is a question for
 * the page the connect ends on, which asks the API as the person.
 */
export const askingSessionId = (value: unknown): string | undefined =>
  typeof value === "string" && RECORD_ID_RE.test(value) ? value : undefined;

/** What a retry needs, read from a state this callback accepted. */
export interface ConnectRetry {
  scope: { workspaceId: string } | { orgId: string };
  /** The connection being signed in to again. Left out for a new one. */
  connectionId?: string;
  /** The agent session whose link opened the connect. */
  sessionId?: string;
}

/**
 * What "try again" needs, from the state of the connect that failed: the
 * vault or the organization it was for, the connection when it was a
 * sign-in to one that exists, and the agent session whose link it was.
 * Null when the state names no vault and no organization. Only for a state
 * the callback accepts: one made for another app is not.
 */
export const retryFrom = (state: OAuthStatePayload): ConnectRetry | null => {
  const { scope, organizationId, workspaceId, connectionId } = state;
  const sessionId = askingSessionId(state.agentSessionId);
  const where =
    scope === "organization"
      ? typeof organizationId === "string" && { orgId: organizationId }
      : typeof workspaceId === "string" && { workspaceId };
  if (!where) return null;
  return {
    scope: where,
    ...(typeof connectionId === "string" ? { connectionId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
};

/** The provider's word for "the person, or their admin, said no". */
const DENIED = "access_denied";

/**
 * The query of `/app-connect/<provider>` for a connect that failed.
 * `providerError` is the callback's own `error` parameter: when the person
 * did not finish the sign-in the window says so in plain words
 * (`reason=cancelled`) instead of showing the provider's code.
 */
export const connectErrorQuery = (
  message: string,
  retry: ConnectRetry | null,
  providerError?: string,
): string => {
  const params: [string, string][] = [
    ["status", "error"],
    ["message", message],
  ];
  if (providerError === DENIED) params.push(["reason", "cancelled"]);
  if (retry) {
    // The window's names: `vaultId` for the vault, as on the success redirect.
    params.push(
      "workspaceId" in retry.scope
        ? ["vaultId", retry.scope.workspaceId]
        : ["orgId", retry.scope.orgId],
    );
    // With no connection to sign in to again it still adds one: a key pasted
    // instead is kept beside any the app has, never taken for it.
    params.push(
      retry.connectionId
        ? ["connectionId", retry.connectionId]
        : ["another", "1"],
    );
    if (retry.sessionId) params.push(["session", retry.sessionId]);
  }
  return params
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("&");
};
