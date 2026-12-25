import { db, type Prisma } from "@onecli/db";
import {
  MCP_CALLBACK_PATH,
  McpClientError,
  McpTokenError,
  exchangeMcpCode,
  registerMcpClient,
  type McpTokens,
} from "../apps/oauth/mcp/client";
import {
  McpDiscoveryError,
  discoverMcpServer,
} from "../apps/oauth/mcp/discovery";
import {
  MCP_SERVER_URL_KEY,
  REMOTE_MCP_PROVIDER,
  builtInAppForHost,
  mcpServerUrlOf,
  parseMcpServerUrl,
} from "../apps/oauth/mcp/server-url";
import { getApp } from "../apps/registry";
import { firstFreeName } from "../lib/free-name";
import { safeRequest, type SafeRequester } from "../lib/safe-fetch";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "./audit-service";
import { ServiceError } from "./errors";

/**
 * Remote MCP servers of a vault: the row that remembers what discovery found
 * and the client registered there, and the credential a sign-in ends with.
 *
 * The row is for signing in (again). The gateway never reads it: everything
 * it needs to inject and renew a token is copied into the connection's
 * sealed credential (`mcpCredentials`), and that copy is the only one it
 * believes.
 */

/**
 * The guarded request every call to a server goes through. An object, so a
 * test can put a stand-in in its place.
 */
export const mcpHttp: { request: SafeRequester } = {
  request: (url, request) => safeRequest(url, request),
};

const SERVER_SELECT = {
  id: true,
  workspaceId: true,
  url: true,
  resource: true,
  issuer: true,
  returnsIssuer: true,
  authorizationEndpoint: true,
  tokenEndpoint: true,
  clientId: true,
  redirectUri: true,
  scopes: true,
} as const satisfies Prisma.McpServerSelect;

export type McpServerRow = Prisma.McpServerGetPayload<{
  select: typeof SERVER_SELECT;
}>;

/** Turn a discovery or registration refusal into the API's own error. */
const asServiceError = (error: unknown): unknown => {
  if (error instanceof McpDiscoveryError || error instanceof McpClientError) {
    return new ServiceError("UNPROCESSABLE", error.message);
  }
  return error;
};

export const redirectUriFor = (apiOrigin: string): string =>
  `${apiOrigin}${MCP_CALLBACK_PATH}`;

/** Whether a stored client can sign in from this install's address. */
const clientStillFits = (server: McpServerRow, apiOrigin: string): boolean =>
  server.redirectUri === redirectUriFor(apiOrigin);

/** Who a change is recorded for. */
export interface McpActor {
  userId: string;
  userEmail: string;
}

export interface PrepareMcpServer {
  vaultId: string;
  /** The URL as a person pasted it. */
  url: string;
  /** This install's API origin: where the server sends the browser back. */
  apiOrigin: string;
  actor: McpActor;
}

/**
 * Make a server ready to sign in to: read its URL, discover its sign-in and
 * register a client there. The row is created or brought up to date, with
 * its audit record in the same transaction. `created` says which.
 *
 * A client is registered each time, never taken from the row: the server
 * may have dropped the one stored, which nothing here can see (it refuses
 * on its own page). Entering the URL again is the way out of that. A
 * sign-in in flight keeps the client it started with (in its signed
 * state), so two set-ups of one URL at once both finish.
 */
export const prepareMcpServer = async (
  input: PrepareMcpServer,
): Promise<{ server: McpServerRow; created: boolean }> => {
  const parsed = parseMcpServerUrl(input.url);
  if (!parsed.ok) throw new ServiceError("BAD_REQUEST", parsed.reason);
  const builtIn = builtInAppForHost(parsed.host);
  if (builtIn) {
    throw new ServiceError(
      "CONFLICT",
      `${getApp(builtIn)?.name ?? builtIn} is one of OneCLI's own apps. Connect it from the list of apps.`,
    );
  }
  const redirectUri = redirectUriFor(input.apiOrigin);
  // Every request to the server is made before the transaction opens.
  let data: Omit<Prisma.McpServerUncheckedCreateInput, "workspaceId" | "url">;
  try {
    const discovery = await discoverMcpServer(parsed.url, mcpHttp.request);
    data = {
      resource: discovery.resource,
      issuer: discovery.issuer,
      returnsIssuer: discovery.returnsIssuer,
      authorizationEndpoint: discovery.authorizationEndpoint,
      tokenEndpoint: discovery.tokenEndpoint,
      scopes: discovery.scopes,
      clientId: await registerMcpClient(
        discovery,
        redirectUri,
        mcpHttp.request,
      ),
      redirectUri,
    };
  } catch (error) {
    throw asServiceError(error);
  }
  const where = {
    workspaceId_url: { workspaceId: input.vaultId, url: parsed.url },
  };
  return withAuditTx(
    async (tx) => {
      const existing = await tx.mcpServer.findUnique({
        where,
        select: { id: true },
      });
      // One statement, so the same URL sent twice at once makes one row.
      const server = await tx.mcpServer.upsert({
        where,
        create: { workspaceId: input.vaultId, url: parsed.url, ...data },
        update: data,
        select: SERVER_SELECT,
      });
      return { server, created: existing === null };
    },
    ({ server, created }) => ({
      workspaceId: input.vaultId,
      ...input.actor,
      action: created ? AUDIT_ACTIONS.CREATE : AUDIT_ACTIONS.UPDATE,
      resource: AUDIT_RESOURCES.APP_CONFIG,
      source: AUDIT_SOURCE.API,
      // Ids and names only: no address goes into the audit log.
      metadata: { provider: REMOTE_MCP_PROVIDER, mcpServerId: server.id },
    }),
  );
};

/**
 * Forget a server's registration when the server refused the client it
 * names, so the next sign-in registers a new one. Only the row that still
 * has that client: one registered since is kept.
 */
export const forgetMcpClient = async (input: {
  vaultId: string;
  serverId: string;
  clientId: string;
  actor: McpActor;
}): Promise<void> => {
  await withAuditTx(
    (tx) =>
      tx.mcpServer.deleteMany({
        where: {
          id: input.serverId,
          workspaceId: input.vaultId,
          clientId: input.clientId,
        },
      }),
    ({ count }) =>
      count === 0
        ? null
        : {
            workspaceId: input.vaultId,
            ...input.actor,
            action: AUDIT_ACTIONS.DELETE,
            resource: AUDIT_RESOURCES.APP_CONFIG,
            source: AUDIT_SOURCE.API,
            metadata: {
              provider: REMOTE_MCP_PROVIDER,
              mcpServerId: input.serverId,
            },
          },
  );
};

const findServer = (vaultId: string, serverId: string) =>
  db.mcpServer.findFirst({
    where: { id: serverId, workspaceId: vaultId },
    select: SERVER_SELECT,
  });

/**
 * The server a sign-in is for: one a person just prepared (`serverId`), or
 * the one a connection signed in to (`connectionId`, a reconnect). A
 * connection whose server row is gone (the service was moved from another
 * vault, or the server refused the client the row named) or no longer fits
 * this install is prepared again from its URL.
 */
export const mcpServerForSignIn = async (input: {
  vaultId: string;
  apiOrigin: string;
  actor: McpActor;
  serverId?: string;
  connectionId?: string;
}): Promise<McpServerRow> => {
  if (input.connectionId) {
    const connection = await db.appConnection.findFirst({
      where: {
        id: input.connectionId,
        workspaceId: input.vaultId,
        provider: REMOTE_MCP_PROVIDER,
        deletedAt: null,
      },
      select: { metadata: true },
    });
    const url = mcpServerUrlOf(connection?.metadata);
    if (!connection || !url) {
      throw new ServiceError("NOT_FOUND", "Connection not found");
    }
    const stored = await db.mcpServer.findUnique({
      where: { workspaceId_url: { workspaceId: input.vaultId, url } },
      select: SERVER_SELECT,
    });
    if (stored && clientStillFits(stored, input.apiOrigin)) return stored;
    const { server } = await prepareMcpServer({
      vaultId: input.vaultId,
      url,
      apiOrigin: input.apiOrigin,
      actor: input.actor,
    });
    return server;
  }
  const stored = input.serverId
    ? await findServer(input.vaultId, input.serverId)
    : null;
  if (!stored) throw new ServiceError("NOT_FOUND", "MCP server not found");
  if (!clientStillFits(stored, input.apiOrigin)) {
    throw new ServiceError(
      "CONFLICT",
      "This server was set up from another address of OneCLI. Enter its URL again.",
    );
  }
  return stored;
};

/** The address the browser is sent to, to sign in. */
export const mcpAuthorizeUrl = (
  server: McpServerRow,
  params: { state: string; codeChallenge: string },
): string => {
  const url = new URL(server.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", server.clientId);
  url.searchParams.set("redirect_uri", server.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", server.resource);
  if (server.scopes.length > 0) {
    url.searchParams.set("scope", server.scopes.join(" "));
  }
  return url.toString();
};

/**
 * What the gateway is given: the token, and where and how to renew it. It
 * injects on `mcp_server_url` and nowhere else, and renews at
 * `token_endpoint` as the client named here.
 */
const mcpCredentials = (
  server: McpServerRow,
  clientId: string,
  tokens: McpTokens,
): Record<string, unknown> => ({
  access_token: tokens.accessToken,
  ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
  ...(tokens.expiresAt === null ? {} : { expires_at: tokens.expiresAt }),
  [MCP_SERVER_URL_KEY]: server.url,
  resource: server.resource,
  token_endpoint: server.tokenEndpoint,
  client_id: clientId,
});

export interface McpSignIn {
  server: McpServerRow;
  credentials: Record<string, unknown>;
  scopes: string[];
  metadata: Record<string, unknown>;
}

/**
 * Finish a sign-in: exchange the code for tokens and build what the
 * connection stores. `clientId` is the client the sign-in started with (its
 * signed state says), which the row may no longer name. A server that
 * refuses that client has its registration forgotten.
 */
export const completeMcpSignIn = async (input: {
  vaultId: string;
  serverId: string;
  clientId: string;
  code: string;
  codeVerifier: string;
  actor: McpActor;
}): Promise<McpSignIn> => {
  const server = await findServer(input.vaultId, input.serverId);
  if (!server) throw new ServiceError("NOT_FOUND", "MCP server not found");
  let tokens: McpTokens;
  try {
    tokens = await exchangeMcpCode(
      { ...server, clientId: input.clientId },
      {
        code: input.code,
        codeVerifier: input.codeVerifier,
        redirectUri: server.redirectUri,
      },
      mcpHttp.request,
    );
  } catch (error) {
    if (!(error instanceof McpTokenError)) throw error;
    if (error.issue === "client_refused") await forgetMcpClient(input);
    throw new ServiceError("UNPROCESSABLE", error.message);
  }
  return {
    server,
    credentials: mcpCredentials(server, input.clientId, tokens),
    scopes: tokens.scopes ?? server.scopes,
    metadata: { [MCP_SERVER_URL_KEY]: server.url, issuer: server.issuer },
  };
};

/** A name no other service of the app has in the vault: "Notion (2)". */
export const freeMcpServiceName = (name: string, taken: readonly string[]) =>
  firstFreeName(name, new Set(taken));
