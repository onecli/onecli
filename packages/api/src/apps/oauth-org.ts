import { generateCookie, setCookie } from "hono/cookie";
import { parse as parseCookies } from "hono/utils/cookie";
import type { Context } from "hono";
import { resolveOrgAppCredentials } from "./resolve-org-credentials";
import { saveAppConfigWithoutDisconnect } from "../services/app-config-service";
import { getApp } from "./registry";
import {
  authorizeScopesFor,
  redirectPathFor,
  signedRedirectPath,
} from "./oauth/groups";
import { accessLevelFromState, resolveAccessLevel } from "./access-level";
import {
  findSameAccount,
  newAccountLabel,
  settleFormAccount,
  withBoundHost,
} from "../lib/connection-display";
import { setPartialGrantParams } from "./tool-grants";
import { connectErrorQuery, retryFrom } from "./connect-error";
import { signInAccount } from "../services/connection-account";
import {
  createConnection,
  reconnectConnection,
  linkConnectionToAppConfig,
  listConnectionsByProvider,
  connectionHoldsKeyId,
} from "../services/connection-service";
import {
  EXCHANGE_FAILED,
  NOT_CONFIGURED,
  SAVE_FAILED,
  serviceConnectReport,
} from "../services/service-connect-report";
import { consentFailure } from "../providers/hooks/product-events";
import { connectGitHubInstallation } from "../services/github-installation-connect-service";
import { getApiCallbackOrigin, getAppOrigin } from "../lib/request-origin";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { initBlocklistDefaults } from "../services/app-blocklist-service";
import {
  signOAuthState,
  generateNonce,
  verifyOAuthState,
  OAUTH_STATE_COOKIE,
  oauthStateCookieOptions,
} from "../lib/oauth-state";
import { logger } from "../lib/logger";
import { db } from "@onecli/db";
import { roleAtLeast, roleOf } from "../providers/access-check";
import type { AuthContext } from "../providers";
import type { ConnectResponse } from "./connect-credentials";

/**
 * The org-door authorization shared by BOTH entry points: the canonical
 * /org/apps routes gate via `auth({ role: "admin" })`, but the legacy
 * interceptors ride the plain-auth workspace endpoints (`?_org=`,
 * `X-Organization-Id`), so the same threshold must hold here or the admin
 * gate is one header away from moot. The access check answers both parts:
 * no standing (not a member, or suspended) is refused first, then anyone
 * below admin.
 */
const requireOrgDoor = async (
  userId: string,
  organizationId: string,
): Promise<Response | null> => {
  const role = await roleOf(userId, organizationId);
  if (!role) {
    return Response.json(
      { error: "Not a member of this organization" },
      { status: 403 },
    );
  }
  if (!roleAtLeast(role, "admin")) {
    return Response.json(
      { error: "Insufficient permissions" },
      { status: 403 },
    );
  }
  return null;
};

/**
 * Org-scoped OAuth start. Core shared by the canonical
 * `GET /org/apps/:provider/authorize` route and the legacy `?_org=`
 * interceptor on the workspace authorize endpoint (`tryHandleOrgAuthorize`) —
 * responses are byte-identical between the two entry points.
 *
 * The redirect URI is the per-app `/v1/apps/:provider/callback`, or, when the
 * org's credentials are a vendor-shared client (e.g. its Google client), the
 * vendor's single `/v1/apps/oauth/:group/callback`. The org scope and the
 * exact redirect path ride the signed state.
 */
export const orgAuthorize = async (
  auth: AuthContext,
  c: Context,
  provider: string,
  orgId: string,
): Promise<Response> => {
  const refused = await requireOrgDoor(auth.userId, orgId);
  if (refused) return refused;

  const app = getApp(provider);
  if (!app || app.connectionMethod.type !== "oauth") {
    return Response.json(
      { error: `Provider "${provider}" is not available` },
      { status: 400 },
    );
  }

  const connectionId = c.req.query("connectionId");

  const accessLevel = resolveAccessLevel(
    app.connectionMethod,
    c.req.query("access_level"),
  );
  if (!accessLevel.ok) {
    return Response.json({ error: accessLevel.error }, { status: 400 });
  }

  const resolved = await resolveOrgAppCredentials(orgId, app);
  if (!resolved) {
    serviceConnectReport({
      userId: auth.userId,
      vaultId: null,
      service: { app: provider },
    }).failed(NOT_CONFIGURED);
    return Response.json(
      { error: `${app.name} is not configured. Missing required credentials.` },
      { status: 400 },
    );
  }

  const { values: creds } = resolved;
  const redirectPath = redirectPathFor(provider, resolved.configKey);

  // Same reasoning as the workspace-scoped authorize in `routes/apps.ts`: decide
  // the post-consent destination here, where the caller is authenticated, and
  // sign it — the shared callback that reads it back is not.
  const state = signOAuthState({
    ...(auth.workspaceId ? { workspaceId: auth.workspaceId } : {}),
    organizationId: orgId,
    provider,
    scope: "organization",
    nonce: generateNonce(),
    origin: getAppOrigin(c.req.raw),
    redirectPath,
    ...(connectionId ? { connectionId } : {}),
    ...(accessLevel.value ? { accessLevel: accessLevel.value } : {}),
    // Who started it: the callback re-checks this user's org door and
    // attributes the GitHub App connection to them.
    ...(auth.userId ? { userId: auth.userId } : {}),
  });

  // The API origin the provider must send the browser back to — same rule as
  // the workspace-scoped legs in routes/apps.ts: an explicitly configured
  // API_URL wins, else the origin this request arrived on. Never the DEFAULTED
  // selfUrl constant, which strands a remote self-host on localhost.
  const baseUrl = getApiCallbackOrigin(c.req.raw);
  const redirectUri = `${baseUrl}${redirectPath}`;
  const scopes = authorizeScopesFor(app, resolved.configKey);
  const account = await signInAccount(
    { organizationId: orgId },
    provider,
    connectionId,
  );

  const authUrl = await app.connectionMethod.buildAuthUrl({
    appCredentials: creds,
    redirectUri,
    scopes,
    state,
    ...(accessLevel.value ? { accessLevel: accessLevel.value } : {}),
    ...account,
  });

  setCookie(
    c,
    OAUTH_STATE_COOKIE,
    state,
    oauthStateCookieOptions(redirectPath),
  );

  return c.redirect(authUrl);
};

export const tryHandleOrgAuthorize = async (
  auth: AuthContext,
  c: Context,
  provider: string,
): Promise<Response | null> => {
  const orgId = c.req.query("_org");
  if (!orgId) return null;

  return orgAuthorize(auth, c, provider, orgId);
};

/**
 * The org state a callback carries. The query's `state` is the normal case.
 * Only a callback its provider declares stateless (a GitHub App setup
 * redirect after "Configure") may fall back to this browser's `oauth_state`
 * cookie: anywhere else a missing state would let a code from someone
 * else's sign-in complete against this browser's pending org flow.
 */
const readOrgCallbackState = (
  url: URL,
  cookieHeader: string,
  provider: string,
): string | undefined => {
  const fromQuery = url.searchParams.get("state");
  if (fromQuery) return fromQuery;
  const app = getApp(provider);
  const params = Object.fromEntries(url.searchParams.entries());
  if (
    app?.connectionMethod.type !== "oauth" ||
    !app.connectionMethod.acceptsCookieOnlyState?.(params)
  ) {
    return undefined;
  }
  return parseCookies(cookieHeader, OAUTH_STATE_COOKIE)[OAUTH_STATE_COOKIE];
};

export const tryHandleOrgCallback = async (
  request: Request,
  provider: string,
): Promise<Response | null> => {
  const url = new URL(request.url);
  const cookieHeader = request.headers.get("cookie") ?? "";
  const stateParam = readOrgCallbackState(url, cookieHeader, provider);
  if (!stateParam) return null;

  const state = verifyOAuthState(stateParam);
  if (!state || state.scope !== "organization") return null;

  const organizationId = state.organizationId as string;
  if (!organizationId) return null;

  // Same rule as the workspace-scoped callback in `routes/apps.ts` — the browser
  // is headed for a dashboard page, which cloud serves on a different host than
  // the api-server answering here.
  //
  // The state verified above, so `state.origin` is the destination committed to
  // at `/authorize`; it beats this unauthenticated request's headers and loses
  // only to a configured APP_URL. No `let` dance here — unlike the workspace
  // callback, nothing redirects before the state is checked.
  const appOrigin = getAppOrigin(request, state.origin);
  const redirectPath = signedRedirectPath(state, provider);

  // Every outcome but a continuation ends this browser's flow: the state
  // cookie goes with it (as on the vault's callback), so a later stateless
  // GitHub redirect can't pick up a finished flow's state.
  const finish = (location: string) =>
    new Response(null, {
      status: 302,
      headers: {
        location,
        "set-cookie": generateCookie(OAUTH_STATE_COOKIE, "", {
          ...oauthStateCookieOptions(redirectPath),
          maxAge: 0,
        }),
      },
    });
  const errorRedirect = (msg: string) =>
    finish(
      `${appOrigin}/app-connect/${provider}?${connectErrorQuery(msg, retryFrom(state), url.searchParams.get("error") ?? undefined)}`,
    );

  try {
    const app = getApp(provider);
    if (!app || app.connectionMethod.type !== "oauth") {
      return errorRedirect("Invalid provider");
    }

    const initiatingUserId =
      typeof state.userId === "string" ? state.userId : null;
    const report = serviceConnectReport({
      userId: initiatingUserId,
      vaultId: null,
      service: { app: provider },
    });

    const resolved = await resolveOrgAppCredentials(organizationId, app);
    if (!resolved) {
      report.failed(NOT_CONFIGURED);
      return errorRedirect(`${app.name} is not configured`);
    }

    // Must resolve identically to the /authorize leg above or the exchange
    // fails — both call getApiCallbackOrigin, and the provider sends the
    // browser back to the same origin the authorize leg derived.
    const baseUrl = getApiCallbackOrigin(request);
    const redirectUri = `${baseUrl}${redirectPath}`;
    const callbackParams = Object.fromEntries(url.searchParams.entries());

    const accessLevel = accessLevelFromState(
      app.connectionMethod,
      state.accessLevel,
    );
    const exchangeParams = {
      appCredentials: resolved.values,
      callbackParams,
      redirectUri,
      ...(accessLevel ? { accessLevel } : {}),
      state,
      stateCookie: parseCookies(cookieHeader, OAUTH_STATE_COOKIE)[
        OAUTH_STATE_COOKIE
      ],
    };

    // As on the vault's callback: an error from the provider is why the
    // exchange below throws.
    const providerError = url.searchParams.get("error");
    const exchangeFailure = providerError
      ? consentFailure(providerError)
      : EXCHANGE_FAILED;
    const method = app.connectionMethod;

    // One more provider round trip before anything is stored: the next leg
    // returns to this same callback path, bound to this browser's cookie.
    const continuation = await report.during(exchangeFailure, () =>
      method.continueCallback?.(exchangeParams),
    );
    if (continuation) {
      return new Response(null, {
        status: 302,
        headers: {
          location: continuation.continueAt,
          "set-cookie": generateCookie(
            OAUTH_STATE_COOKIE,
            continuation.state,
            oauthStateCookieOptions(redirectPath),
          ),
        },
      });
    }

    const { credentials, scopes, metadata } = await report.during(
      exchangeFailure,
      () => method.exchangeCode(exchangeParams),
    );

    if (provider === "github-app") {
      if (
        !initiatingUserId ||
        (await requireOrgDoor(initiatingUserId, organizationId))
      ) {
        report.failed(SAVE_FAILED);
        return errorRedirect("Organization access denied");
      }
    }
    const githubActor =
      provider === "github-app" && initiatingUserId
        ? await db.user.findUnique({
            where: { id: initiatingUserId },
            select: { email: true },
          })
        : null;

    let reconnectId = state.connectionId as string | undefined;

    // As on the vault's callback: the account was here and works.
    let same = false;
    let label: string | undefined;

    if (!reconnectId && provider !== "github-app") {
      const existing = await listConnectionsByProvider(
        { organizationId },
        provider,
      );
      const account = withBoundHost(provider, credentials, metadata);
      const duplicate = findSameAccount(existing, account);
      label = newAccountLabel(existing, account);
      if (duplicate) {
        reconnectId = duplicate.id;
        same = duplicate.status === "connected" && !duplicate.reauthRequiredAt;
      }
    }
    // GitHub installation identity, dedupe and promotion are resolved under
    // one transaction. Labels never identify a GitHub installation.
    const githubResult =
      provider === "github-app"
        ? await report.during(SAVE_FAILED, () =>
            connectGitHubInstallation({
              scope: { organizationId },
              organizationId,
              credentials,
              options: { scopes, metadata, appConfigId: resolved.appConfigId },
              reconnectId,
              // The admin whose role was checked above. A vault's installation
              // moves up only with one, and the service audits the move in
              // its own transaction.
              ...(initiatingUserId
                ? {
                    promotedBy: {
                      userId: initiatingUserId,
                      userEmail: githubActor?.email ?? "",
                    },
                  }
                : {}),
            }),
          )
        : null;
    if (githubResult?.status === "updated") {
      report.reconnected();
      return finish(`${appOrigin}/app-connect/${provider}?status=updated`);
    }

    // The connection this consent landed on, created or re-authenticated.
    const connection = githubResult
      ? githubResult.connection
      : reconnectId
        ? await report.during(SAVE_FAILED, () =>
            reconnectConnection({ organizationId }, reconnectId, credentials, {
              scopes,
              metadata,
              appConfigId: resolved.appConfigId,
            }),
          )
        : await report.during(SAVE_FAILED, () =>
            createConnection({ organizationId }, provider, credentials, {
              scopes,
              metadata,
              label,
              appConfigId: resolved.appConfigId,
            }),
          );
    // Only a brand-new connection rides the success redirect, as on the
    // vault's callback: one that existed keeps everything it had.
    const created = githubResult
      ? githubResult.status === "created"
      : !reconnectId;
    if (created) report.connected();
    else report.reconnected();

    if (app.blocklist?.length) {
      await initBlocklistDefaults({ organizationId }, provider, app.blocklist);
    }

    // An organization's connection reaches every vault that has it, and that
    // can be any of them: flush the whole organization, not just the vault
    // the dance started from.
    flushGatewayCache({ organizationId });

    const successParams = new URLSearchParams({ status: "success" });
    // `connected` (not `connectionId`, which asks the window to
    // re-authenticate): the window tells the dashboard what was added.
    if (created) successParams.set("connected", connection.id);
    if (same) {
      successParams.set("same", "1");
      successParams.set("connectionId", connection.id);
      successParams.set("orgId", organizationId);
    }
    // The same partial-grant warning as the vault's callback: the connect
    // page (a popup, or a tab of its own) offers to re-authenticate this
    // organization's connection.
    setPartialGrantParams(successParams, provider, scopes, {
      connectionId: connection.id,
      scope: { orgId: organizationId },
    });
    return finish(`${appOrigin}/app-connect/${provider}?${successParams}`);
  } catch (err) {
    logger.error({ err, provider }, "Org OAuth callback failed");
    const message =
      err instanceof Error ? err.message : "An unexpected error occurred";
    return errorRedirect(message);
  }
};

/**
 * Org-scoped direct connect (API key / imported credentials). Core shared by
 * the canonical `POST /org/apps/:provider/connect` route and the legacy
 * `X-Organization-Id` interceptor on the workspace connect endpoint
 * (`tryHandleOrgConnect`) — responses are byte-identical between the two.
 */
export const orgConnect = async (
  auth: AuthContext,
  provider: string,
  organizationId: string,
  credentials: Record<string, unknown>,
  {
    another = false,
    ...options
  }: {
    scopes?: string[];
    metadata?: Record<string, unknown>;
    label?: string;
    another?: boolean;
  } = {},
  connectionId?: string,
  fields?: Record<string, string>,
): Promise<Response> => {
  const refused = await requireOrgDoor(auth.userId, organizationId);
  if (refused) return refused;

  const appDef = getApp(provider);

  // Direct-connect starts with no config link — body-provided credentials have
  // no minting config. The credentials-import branch below re-links to the org
  // config it saves; the explicit `undefined` also clears a stale link when
  // reconnecting (mirrors the workspace path in routes/apps.ts).
  const connectOpts = { ...options, appConfigId: undefined };
  let connection: { id: string };
  // The freshly-CREATED connection (never a reconnect or a re-added
  // account): the connect window hands it to the dashboard, which takes the
  // new shared service on to its vaults.
  let created: { id: string; label: string | null } | null = null;

  const report = serviceConnectReport({
    userId: auth.userId,
    vaultId: null,
    service: { app: provider },
  });
  const reconnect = async (id: string) => {
    const stored = await report.during(SAVE_FAILED, () =>
      reconnectConnection({ organizationId }, id, credentials, connectOpts),
    );
    report.reconnected();
    return stored;
  };
  if (connectionId) {
    connection = await reconnect(connectionId);
  } else {
    const existing = await listConnectionsByProvider(
      { organizationId },
      provider,
    );
    const { duplicate, label } = await settleFormAccount(existing, {
      typed: options.label,
      metadata: withBoundHost(provider, credentials, options.metadata),
      appName: appDef?.name ?? provider,
      another,
      holdsSameKey: (candidate, keyId) =>
        connectionHoldsKeyId({ organizationId }, candidate.id, keyId),
    });

    if (duplicate) {
      connection = await reconnect(duplicate.id);
    } else {
      const fresh = await report.during(SAVE_FAILED, () =>
        createConnection({ organizationId }, provider, credentials, {
          ...connectOpts,
          label,
        }),
      );
      report.connected();
      connection = fresh;
      created = { id: fresh.id, label: fresh.label };
    }
  }

  if (appDef?.blocklist?.length) {
    await initBlocklistDefaults({ organizationId }, provider, appDef.blocklist);
  }

  if (fields && !fields.privateKey && fields.clientId && fields.clientSecret) {
    const savedConfig = await saveAppConfigWithoutDisconnect(
      { organizationId },
      provider,
      fields.clientId,
      fields.clientSecret,
    );
    // Imported alongside its own organization config: record that so config
    // removal and refresh can find it (as the vault's credentials import does).
    await linkConnectionToAppConfig(
      { organizationId },
      connection.id,
      savedConfig.id,
    );
  }

  // An organization's connection reaches every vault that has it, and that
  // can be any of them: flush the whole organization, not just the vault
  // the request came from.
  flushGatewayCache({ organizationId });

  return Response.json({
    success: true,
    connectionId: connection.id,
    ...(created ? { connection: created } : {}),
  } satisfies ConnectResponse);
};

export const tryHandleOrgConnect = async (
  auth: AuthContext,
  request: Request,
  provider: string,
  credentials: Record<string, unknown>,
  options?: {
    scopes?: string[];
    metadata?: Record<string, unknown>;
    label?: string;
    another?: boolean;
  },
  connectionId?: string,
  fields?: Record<string, string>,
): Promise<Response | null> => {
  const organizationId = request.headers.get("x-organization-id");
  if (!organizationId) return null;

  return orgConnect(
    auth,
    provider,
    organizationId,
    credentials,
    options,
    connectionId,
    fields,
  );
};
