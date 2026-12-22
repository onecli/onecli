import { Hono } from "hono";
import { cors } from "hono/cors";
import { createApiApp } from "@onecli/api";
import { buildCapability } from "@onecli/api/lib/build-capabilities";
import {
  apiOrigin,
  browserAppOrigin,
  trustedBrowserOrigin,
} from "@onecli/api/lib/public-origins";
import { forwardToApi } from "@onecli/api/lib/request-log";
import { requestBodyLimit } from "@onecli/api/lib/request-body";
import { API_V1_PREFIX } from "@onecli/api/lib/api-surface";
import { errorBody } from "@onecli/api/lib/openapi/errors";
import { notFoundHandler } from "@onecli/api/middleware/error-handler";
import { LEGACY_PROJECT_HEADER } from "@onecli/api/lib/legacy-project-compat";
import {
  BETTER_AUTH_BASE_PATH,
  getOnpremAuth,
} from "@onecli/api/lib/better-auth";
import {
  apiHooks,
  mountApps,
  sessionHooks,
  sessionProvider,
} from "@private/server";
import { requestLogger } from "./middleware/request-logger";
import { peerAddressOf } from "./peer-address";
import { peerAddressMiddleware } from "@onecli/api/lib/auth-peer-address";

// The dashboard origin in the spelling a browser sends, as the trusted set
// and the gateway's pin hold it.
const appUrl = browserAppOrigin();

/** The docs index an agent reads first. */
const DOCS_INDEX = "https://onecli.sh/docs/llms.txt";

const isV1Path = (path: string): boolean =>
  path === API_V1_PREFIX || path.startsWith(`${API_V1_PREFIX}/`);

// The api-server is the only API server in every edition. Every provider
// (crypto, org OAuth, the build's hooks and routes) resolves inside
// `createApiApp`. Host-passed here: this build's session provider and session
// hooks (`@private/server`), and this server's own public origin (OAuth
// callbacks must come back to the API host, not the web app).
export const createServerApp = (): Hono => {
  const apiApp = createApiApp(sessionProvider, {
    selfUrl: apiOrigin(),
    sessionHooks,
    version: process.env.APP_VERSION || undefined,
    hooks: apiHooks,
  });

  const app = new Hono();

  // Cloud pins the dashboard origin. Self-host answers with the origin only when
  // it is one this deployment already trusts — the same set the auth layer
  // enforces at sign-in (app/api origins, their loopback twins, any
  // ONECLI_TRUSTED_ORIGINS extras). Reflecting whatever Origin arrived, which is
  // what this did before, hands `credentials: true` to every site the user's
  // browser visits; `SameSite=lax` does not close it, being site-scoped rather
  // than origin-scoped (a sibling subdomain is same-site and carries the session
  // cookie). An install reachable at an address none of those yield lists it in
  // ONECLI_TRUSTED_ORIGINS — the same line that already unblocks its sign-in.
  app.use(
    "*",
    cors({
      origin: buildCapability("pinnedDashboardOrigin")
        ? [appUrl]
        : (origin) => trustedBrowserOrigin(origin) ?? null,
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: [
        "Authorization",
        "Content-Type",
        "X-Workspace-Id",
        "X-Organization-Id",
        // Rename compat (temporary): old browser callers still send it.
        LEGACY_PROJECT_HEADER,
        // /v2 creates: a retry with the same key returns the first answer.
        "Idempotency-Key",
        // /v2 key changes: the version the person read.
        "If-Match",
      ],
      // Readable by the dashboard: the id to quote, whether an answer is
      // a replay, and how long a refusal asks it to wait.
      exposeHeaders: ["X-Request-Id", "Idempotent-Replayed", "Retry-After"],
      credentials: true,
    }),
  );

  app.use("*", requestLogger);

  // The caller's connection address in a header of ours, on every request,
  // every client-sent copy dropped first. The request limit (and the
  // self-hosted sign-in's) counts a caller by it, so a caller cannot choose
  // the address it is counted under. `lib/client-address.ts` reads it.
  app.use("*", peerAddressMiddleware(peerAddressOf));

  // One cap on every request body, before any route reads one. After the
  // two above on purpose: a browser can only read a refusal that carries
  // its CORS headers, and a refused request is still logged with its id.
  app.use("*", requestBodyLimit);

  app.route("/", apiApp);

  // The build's own apps beside the API, each on the outer root.
  mountApps(app);

  // The self-hosted identity layer (better-auth), its own surface on the
  // outer root: sign-in, sign-out, the OAuth callback. The hosted sign-in
  // never mounts it, so the endpoints do not exist there. `/v1/auth/session`
  // is ours and unrelated: it syncs whatever identity authenticated into an
  // org/workspace, whichever edition resolved it.
  if (buildCapability("localSignIn")) {
    // better-auth counts callers by the peer header set above, since it
    // reads addresses only from headers.
    app.on(["GET", "POST"], `${BETTER_AUTH_BASE_PATH}/*`, (c) =>
      getOnpremAuth().handler(c.req.raw),
    );
  }

  // `/v1` keeps its own 404 shape. Anything else outside both surfaces (the
  // bare root, a typo) answers in the `/v2` shape, pointing to the docs
  // index an agent starts from. `/v2` answers its own 404s (`mountV2`).
  app.notFound((c) =>
    isV1Path(c.req.path)
      ? notFoundHandler(c)
      : c.json(
          {
            error: {
              ...errorBody(
                c,
                "not_found",
                `No route for ${c.req.method} ${c.req.path}. Start at ${DOCS_INDEX}.`,
              ).error,
              docUrl: DOCS_INDEX,
            },
          },
          404,
        ),
  );

  // Backwards-compatible: /api/* → /v1/*
  // (forwardToApi carries the organization back to the request log.)
  app.all("/api/*", (c) => forwardToApi(c, apiApp));

  return app;
};
