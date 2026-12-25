import type { Context, Hono, MiddlewareHandler } from "hono";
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
import { flushGatewayCache } from "../lib/gateway-invalidate";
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
  withAudit,
} from "../services/audit-service";
import {
  createConnection,
  listConnectionsByProvider,
  reconnectConnection,
} from "../services/connection-service";
import { ServiceError } from "../services/errors";
import {
  completeMcpSignIn,
  freeMcpServiceName,
  mcpAuthorizeUrl,
  mcpServerForSignIn,
  prepareMcpServer,
} from "../services/mcp-server-service";

/**
 * Connecting a remote MCP server from its URL (`/v1/apps/remote-mcp/…`).
 *
 *   POST servers    read the URL, discover the sign-in, register a client
 *   GET  authorize  send the browser to the server's sign-in (PKCE)
 *   GET  callback   exchange the code, store the token as a service
 *
 * Registered before the `/:provider` routes, whose generic OAuth legs would
 * otherwise answer for these paths.
 */

const prepareBody = z.object({ url: z.string().min(1).max(2048) });

/** The name a person gives the service: one line, nothing invisible. */
const serviceName = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N}\p{P}\p{S} ]+$/u);

/** What the provider may say in `error`, in a person's words. */
const SIGN_IN_ERRORS: Record<string, string> = {
  access_denied: "The sign-in was cancelled. Nothing was connected.",
  invalid_scope: "The server refused the access OneCLI asked for.",
  server_error: "The server's sign-in failed. Try again.",
  temporarily_unavailable: "The server's sign-in is unavailable. Try again.",
};

const connectPage = (appOrigin: string, params: Record<string, string>) =>
  `${appOrigin}/app-connect/${REMOTE_MCP_PROVIDER}?${new URLSearchParams(params)}`;

export const registerRemoteMcpRoutes = (
  app: Hono<ApiEnv>,
  guard: MiddlewareHandler<ApiEnv>,
) => {
  const base = `/${REMOTE_MCP_PROVIDER}`;

  // ── POST servers ── make a server ready to sign in to ─────────────────
  app.post(`${base}/servers`, guard, async (c) => {
    const authContext = c.get("auth");
    const vaultId = requireWorkspaceId(authContext);
    const parsed = prepareBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      throw new ServiceError("BAD_REQUEST", "Enter the server's URL");
    }
    const { server } = await withAudit(
      () =>
        prepareMcpServer({
          vaultId,
          url: parsed.data.url,
          apiOrigin: getApiCallbackOrigin(c.req.raw),
        }),
      ({ server, created }) => ({
        workspaceId: vaultId,
        userId: authContext.userId,
        userEmail: authContext.userEmail,
        action: created ? AUDIT_ACTIONS.CREATE : AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.APP_CONFIG,
        source: AUDIT_SOURCE.API,
        metadata: {
          provider: REMOTE_MCP_PROVIDER,
          mcpServerId: server.id,
          url: server.url,
          issuer: server.issuer,
        },
      }),
    );
    return c.json({ id: server.id, url: server.url });
  });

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
        ...(connectionId ? { connectionId } : { serverId }),
      });
      // Where the browser goes after, and for which server, is decided here
      // (the authenticated end) and signed: the callback has no session.
      const state = signOAuthState({
        workspaceId: vaultId,
        provider: REMOTE_MCP_PROVIDER,
        nonce: generateNonce(),
        origin: appOrigin,
        redirectPath: MCP_CALLBACK_PATH,
        mcpServerId: server.id,
        ...(connectionId ? { connectionId } : {}),
        ...(name ? { serviceName: name.data } : {}),
        ...(authContext.userId ? { userId: authContext.userId } : {}),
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
        connectPage(appOrigin, {
          status: "error",
          message:
            err instanceof ServiceError
              ? err.message
              : "The sign-in could not start. Try again.",
        }),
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
    typeof state.mcpServerId === "string";
  // Only a state this callback accepts chooses where the browser goes next.
  const appOrigin = getAppOrigin(c.req.raw, valid ? state.origin : undefined);
  const fail = (message: string) =>
    c.redirect(connectPage(appOrigin, { status: "error", message }));

  if (!valid || !stateParam) {
    return fail("This sign-in link is not valid any more. Start again.");
  }
  const vaultId = String(state.workspaceId);
  const serverId = String(state.mcpServerId);
  const reconnectId =
    typeof state.connectionId === "string" ? state.connectionId : null;
  // Who started it: the callback has no session, so the signed state says.
  const actorId = typeof state.userId === "string" ? state.userId : null;
  deleteCookie(c, OAUTH_STATE_COOKIE, { path: MCP_CALLBACK_PATH });

  const refused = c.req.query("error");
  if (refused) {
    return fail(
      SIGN_IN_ERRORS[refused] ?? "The server refused the sign-in. Try again.",
    );
  }
  const code = c.req.query("code");
  if (!code) return fail("The server sent no sign-in code. Try again.");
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
    const actor = await db.user.findUnique({
      where: { id: actorId },
      select: { email: true },
    });
    if (!actor) return fail("Sign in to OneCLI, then start again.");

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
      code,
      codeVerifier: await pkceVerifier(stateParam),
    });

    const scope = { workspaceId: vaultId };
    const connection = await withAudit(
      async () => {
        if (reconnectId) {
          const updated = await reconnectConnection(
            scope,
            reconnectId,
            signIn.credentials,
            { scopes: signIn.scopes, metadata: signIn.metadata },
          );
          return { id: updated.id, created: false };
        }
        await getConnectionHooks().beforeCreate(vault.organizationId);
        // One server may be connected more than once (two accounts): each
        // sign-in is its own service, named apart.
        const others = await listConnectionsByProvider(
          scope,
          REMOTE_MCP_PROVIDER,
        );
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
          },
        );
        return { id: fresh.id, created: true };
      },
      (result) => ({
        workspaceId: vaultId,
        userId: actorId,
        userEmail: actor.email,
        action: result.created ? AUDIT_ACTIONS.CREATE : AUDIT_ACTIONS.ROTATE,
        resource: AUDIT_RESOURCES.APP_CONNECTION,
        source: AUDIT_SOURCE.API,
        metadata: {
          connectionId: result.id,
          provider: REMOTE_MCP_PROVIDER,
          url: signIn.server.url,
        },
      }),
    );
    flushGatewayCache({ workspaceId: vaultId });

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
