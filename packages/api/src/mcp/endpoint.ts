import type { Context } from "hono";
import { SESSION_PAUSED_MESSAGE } from "../lib/openapi/route";
import { recordRequestOrg } from "../lib/request-log";
import { apiKeyBearer } from "../middleware/auth/api-key";
import { agentSessionTokenStanding } from "../services/agent-session-auth";
import { bearerChallenge } from "./addresses";
import { oauthError } from "./oauth-error";
import type { ServeMcp } from "./server";

/**
 * The door of an MCP endpoint: who may call it. The credential is an agent
 * session's own token (`oc_agent_`), the one the sign-in gave the chat app,
 * checked here with the session's own rule (`agentSessionTokenStanding`).
 *
 * A token that does not check out stops here and is never sent on. The
 * gateway blocks an address that sends it wrong tokens, and every call from
 * this server shares one address: a wrong token passed on would lock out
 * every chat app.
 *
 * No credential, or one that does not work, is 401 with a challenge that
 * names where the app signs in (RFC 9728 §5.1), so the app signs in again.
 * A vault's own endpoint takes only a token of that vault.
 */
export const mcpEndpoint = (serve: ServeMcp) => async (c: Context) => {
  // A vault's own endpoint names it in the path. The main one names none.
  const vaultId = c.req.param("vaultId") ?? null;
  const challenge = (description: string, refused: boolean) => {
    c.header("WWW-Authenticate", bearerChallenge(vaultId, refused));
    return oauthError(c, "invalid_token", description, 401);
  };

  const token = apiKeyBearer(c.req.raw);
  if (!token) return challenge("Sign in to connect to OneCLI.", false);
  const standing = await agentSessionTokenStanding(token);
  if (standing?.is === "paused") {
    return oauthError(c, "access_denied", SESSION_PAUSED_MESSAGE, 403);
  }
  if (standing?.is !== "works") {
    return challenge(
      "This connection is over, or the token is not one of OneCLI's. Connect again.",
      true,
    );
  }
  const { principal } = standing;
  if (vaultId !== null && principal.vaultId !== vaultId) {
    return challenge(
      "This connection is for another vault. Connect to this one.",
      true,
    );
  }
  recordRequestOrg(c.req.raw, principal.organizationId);
  return serve(c.req.raw, { principal, token });
};
