import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { db } from "@onecli/db";
import type { ApiEnv } from "../types";
import { auth, requireWorkspaceId } from "../middleware/auth";
import { MCP_CALLBACK_PATH } from "../apps/oauth/mcp/client";
import {
  REMOTE_MCP_PROVIDER,
  mcpServerUrlOf,
} from "../apps/oauth/mcp/server-url";
import { pkceChallenge, pkceVerifier } from "../apps/oauth/pkce";
import { logger } from "../lib/logger";
import {
  OAUTH_STATE_COOKIE,
  generateNonce,
  oauthStateCookieOptions,
  signOAuthState,
  verifyOAuthState,
} from "../lib/oauth-state";
import { getApiCallbackOrigin, getAppOrigin } from "../lib/request-origin";
import { getConnectionHooks } from "../providers";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../services/audit-service";
import {
  createConnection,
  reconnectConnection,
} from "../services/connection-service";
import { ServiceError } from "../services/errors";
import {
  completeMcpSignIn,
  forgetMcpClient,
  freeMcpServiceName,
  mcpAuthorizeUrl,
  mcpServerForSignIn,
} from "../services/mcp-server-service";
import {
  VAULT_POLICY_TX_OPTIONS,
  appDefaultFor,
} from "../services/permission-service";
import { assertVaultAccess } from "../services/vault-service";

/**
 * Signing in to a remote MCP server (`/v1/apps/remote-mcp/…`): the two legs
 * the browser itself travels, beside every other app's.
 *
 *   GET authorize  send the browser to the server's sign-in (PKCE)
 *   GET callback   exchange the code, store the token as a service
 *
 * The server is made ready first, by `POST /v2/vaults/{id}/mcp-servers`.
 *
 * Registered before the `/:provider` routes, whose generic OAuth legs would
 * otherwise answer for these paths.
 */

/** The name a person gives the service: one line, nothing invisible. */
const serviceName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N}\p{P}\p{S} ]+$/u);

/** The `error`s that say the server does not know the client it was sent. */
const CLIENT_REFUSALS = ["invalid_client", "unauthorized_client"];

/** What the provider may say in `error`, in a person's words. */
const SIGN_IN_ERRORS: Record<string, string> = {
  access_denied: "The sign-in was cancelled. Nothing was connected.",
  invalid_scope: "The server refused the access OneCLI asked for.",
  server_error: "The server's sign-in failed. Try again.",
  ...Object.fromEntries(
    CLIENT_REFUSALS.map((code) => [
      code,
      "The server no longer knows OneCLI. Start again: OneCLI registers itself anew.",
    ]),
  ),
  temporarily_unavailable: "The server's sign-in is unavailable. Try again.",
};

const connectPage = (appOrigin: string, params: Record<string, string>) =>
  `${appOrigin}/app-connect/${REMOTE_MCP_PROVIDER}?${new URLSearchParams(params)}`;

/**
 * Where a sign-in that did not finish lands: the same vault, and the same
 * service when it was being connected again, so a retry is for the same
 * thing.
 */
const failurePage = (
  appOrigin: string,
  message: string,
  target: { vaultId?: string; connectionId?: string },
) =>
  connectPage(appOrigin, {
    status: "error",
    message,
    ...(target.vaultId ? { vaultId: target.vaultId } : {}),
    ...(target.connectionId ? { connectionId: target.connectionId } : {}),
  });

export const registerRemoteMcpRoutes = (app: Hono<ApiEnv>) => {
  const base = `/${REMOTE_MCP_PROVIDER}`;

  // ── GET authorize ── to the server's sign-in ──────────────────────────
  app.get(`${base}/authorize`, auth({ requireWorkspace: false }), async (c) => {
    const authContext = c.get("auth");
    if (c.req.query("_org")) {
      return c.json(
        { error: "An MCP server is connected in a vault, not an organization" },
        400,
      );
    }
    const vaultId = requireWorkspaceId(authContext);
    const appOrigin = getAppOrigin(c.req.raw);
    const connectionId = c.req.query("connectionId") || undefined;
    const serverId = c.req.query("server") || undefined;
    try {
      // The name a person typed for a new service. It is not secret, so it
      // travels in the signed state.
      const name = c.req.query("name")
        ? serviceName.safeParse(c.req.query("name"))
        : null;
      if (name && !name.success) {
        throw new ServiceError("BAD_REQUEST", "Enter a shorter, plain name");
      }
      const server = await mcpServerForSignIn({
        vaultId,
        apiOrigin: getApiCallbackOrigin(c.req.raw),
        actor: { userId: authContext.userId, userEmail: authContext.userEmail },
        ...(connectionId ? { connectionId } : { serverId }),
      });
      // Where the browser goes after, for which server and as which client,
      // is decided here (the authenticated end) and signed: the callback has
      // no session. The client is the one this sign-in starts with, whatever
      // the row names by the time it ends.
      const state = signOAuthState({
        workspaceId: vaultId,
        provider: REMOTE_MCP_PROVIDER,
        nonce: generateNonce(),
        origin: appOrigin,
        redirectPath: MCP_CALLBACK_PATH,
        mcpServerId: server.id,
        mcpClientId: server.clientId,
        userId: authContext.userId,
        ...(connectionId ? { connectionId } : {}),
        ...(name ? { serviceName: name.data } : {}),
      });
      const codeChallenge = await pkceChallenge(await pkceVerifier(state));
      setCookie(
        c,
        OAUTH_STATE_COOKIE,
        state,
        oauthStateCookieOptions(MCP_CALLBACK_PATH),
      );
      return c.redirect(mcpAuthorizeUrl(server, { state, codeChallenge }));
    } catch (err) {
      if (!(err instanceof ServiceError)) {
        logger.error({ err }, "MCP server sign-in could not start");
      }
      return c.redirect(
        failurePage(
          appOrigin,
          err instanceof ServiceError
            ? err.message
            : "The sign-in could not start. Try again.",
          { vaultId, connectionId },
        ),
      );
    }
  });

  // ── GET callback ── the server sent the browser back ──────────────────
  app.get(`${base}/callback`, (c) => handleCallback(c));
};

const handleCallback = async (c: Context<ApiEnv>) => {
  // The state must be both in the URL and in this browser's cookie: a link
  // made in one browser finishes nothing in another.
  const stateParam = c.req.query("state");
  const cookie = getCookie(c, OAUTH_STATE_COOKIE);
  const state =
    stateParam && cookie === stateParam ? verifyOAuthState(stateParam) : null;
  const valid =
    state !== null &&
    state.provider === REMOTE_MCP_PROVIDER &&
    state.redirectPath === MCP_CALLBACK_PATH &&
    typeof state.workspaceId === "string" &&
    typeof state.mcpServerId === "string" &&
    typeof state.mcpClientId === "string";
  // Only a state this callback accepts chooses where the browser goes next.
  const appOrigin = getAppOrigin(c.req.raw, valid ? state.origin : undefined);

  if (!valid || !stateParam) {
    return c.redirect(
      failurePage(
        appOrigin,
        "This sign-in link is not valid any more. Start again.",
        {},
      ),
    );
  }
  const vaultId = String(state.workspaceId);
  const serverId = String(state.mcpServerId);
  const clientId = String(state.mcpClientId);
  const reconnectId =
    typeof state.connectionId === "string" ? state.connectionId : null;
  // The state was signed for this vault and service, so a failure goes back
  // to them.
  const fail = (message: string) =>
    c.redirect(
      failurePage(appOrigin, message, {
        vaultId,
        connectionId: reconnectId ?? undefined,
      }),
    );
  // Who started it: the callback has no session, so the signed state says.
  const actorId = typeof state.userId === "string" ? state.userId : null;
  deleteCookie(c, OAUTH_STATE_COOKIE, { path: MCP_CALLBACK_PATH });
  // No change without its record, and a record needs its actor.
  if (!actorId) return fail("Sign in to OneCLI, then start again.");

  try {
    const vault = await db.workspace.findUnique({
      where: { id: vaultId },
      select: { organizationId: true },
    });
    if (!vault) return fail("Vault not found");
    // The state names the person by id only: it travels through the server
    // being signed in to, so it carries no email.
    const person = await db.user.findUnique({
      where: { id: actorId },
      select: { email: true },
    });
    if (!person) return fail("Sign in to OneCLI, then start again.");
    const actor = { userId: actorId, userEmail: person.email };
    // What the person could do when the sign-in started is not what counts:
    // one who left the organization or lost the vault since stores nothing.
    // Asked before the code is spent. The audit row below asks once more,
    // in the transaction of the write.
    try {
      await assertVaultAccess(
        {
          userId: actorId,
          organizationId: vault.organizationId,
          scope: "session",
        },
        vaultId,
      );
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
      return fail("You can no longer use this vault. Nothing was connected.");
    }

    const refused = c.req.query("error");
    if (refused) {
      // The server does not know the client any more: the next sign-in
      // registers a new one.
      if (CLIENT_REFUSALS.includes(refused)) {
        await forgetMcpClient({ vaultId, serverId, clientId, actor });
      }
      return fail(
        SIGN_IN_ERRORS[refused] ?? "The server refused the sign-in. Try again.",
      );
    }
    const code = c.req.query("code");
    if (!code) return fail("The server sent no sign-in code. Try again.");

    const stored = await db.mcpServer.findFirst({
      where: { id: serverId, workspaceId: vaultId },
      select: { issuer: true, returnsIssuer: true, url: true },
    });
    if (!stored)
      return fail("This server is not set up any more. Start again.");
    // RFC 9207: an answer that names its issuer must name this server's, and
    // a server that said it names one must do so.
    const iss = c.req.query("iss");
    if (iss === undefined ? stored.returnsIssuer : iss !== stored.issuer) {
      return fail("The sign-in answer came from another server.");
    }
    if (reconnectId) {
      // A reconnect renews the same server's token, never another's.
      const target = await db.appConnection.findFirst({
        where: {
          id: reconnectId,
          workspaceId: vaultId,
          provider: REMOTE_MCP_PROVIDER,
          deletedAt: null,
        },
        select: { metadata: true },
      });
      if (!target || mcpServerUrlOf(target.metadata) !== stored.url) {
        return fail("This service is not there any more. Start again.");
      }
    }

    const signIn = await completeMcpSignIn({
      vaultId,
      serverId,
      clientId,
      code,
      codeVerifier: await pkceVerifier(stateParam),
      actor,
    });

    const scope = { workspaceId: vaultId };
    // Read before the transaction, like the other reads of a connect.
    const appDefault = reconnectId
      ? null
      : await appDefaultFor(vaultId, REMOTE_MCP_PROVIDER);
    if (!reconnectId) {
      await getConnectionHooks().beforeCreate(vault.organizationId);
    }
    // The credential and its audit record are one transaction: the row's
    // own check refuses an actor who is no member any more, and the
    // credential is then not stored.
    const connection = await withAuditTx(
      async (tx) => {
        if (reconnectId) {
          const updated = await reconnectConnection(
            scope,
            reconnectId,
            signIn.credentials,
            { scopes: signIn.scopes, metadata: signIn.metadata },
            tx,
          );
          return { id: updated.id, created: false };
        }
        // One server may be connected more than once (two accounts): each
        // sign-in is its own service, named apart.
        const others = await tx.appConnection.findMany({
          where: {
            workspaceId: vaultId,
            provider: REMOTE_MCP_PROVIDER,
            deletedAt: null,
          },
          select: { label: true },
        });
        // Named by the person, else after the server's host.
        const label = freeMcpServiceName(
          typeof state.serviceName === "string"
            ? state.serviceName
            : new URL(signIn.server.url).hostname,
          others.flatMap((other) => (other.label ? [other.label] : [])),
        );
        const fresh = await createConnection(
          scope,
          REMOTE_MCP_PROVIDER,
          signIn.credentials,
          {
            scopes: signIn.scopes,
            metadata: signIn.metadata,
            label,
            userId: actorId,
            appDefault,
          },
          tx,
        );
        return { id: fresh.id, created: true };
      },
      (result) => ({
        workspaceId: vaultId,
        ...actor,
        action: result.created ? AUDIT_ACTIONS.CREATE : AUDIT_ACTIONS.ROTATE,
        resource: AUDIT_RESOURCES.APP_CONNECTION,
        source: AUDIT_SOURCE.API,
        // Ids and names only: no address goes into the audit log.
        metadata: {
          connectionId: result.id,
          provider: REMOTE_MCP_PROVIDER,
          mcpServerId: serverId,
        },
      }),
      // A new service's default permission publishes the vault's policy,
      // which waits for other edits of the vault and grows with it. The
      // code is spent by now, so the write gets the vault's own limits.
      VAULT_POLICY_TX_OPTIONS,
    );

    return c.redirect(
      connectPage(appOrigin, {
        status: "success",
        ...(connection.created ? { connected: connection.id, vaultId } : {}),
      }),
    );
  } catch (err) {
    // A ServiceError's words were written for a person. Any other error may
    // quote what a server answered, so it is logged and not shown.
    if (!(err instanceof ServiceError)) {
      logger.error({ err }, "MCP server sign-in failed");
    }
    return fail(
      err instanceof ServiceError
        ? err.message
        : "The sign-in could not be finished. Try again.",
    );
  }
};
