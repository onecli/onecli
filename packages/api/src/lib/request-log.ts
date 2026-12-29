import type { Context, MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { loggablePath } from "./loggable-path";
import { requestClassOf } from "./native-fetch";

/**
 * What the request log knows about a request beyond its path and status.
 *
 * The organization: the auth middleware records it here, keyed by the
 * request it saw. The legacy `/api/*` alias forwards into the API app with a
 * NEW request, so the auth context set inside that inner call never reaches
 * the outer logger. `forwardToApi` copies the inner entry onto the outer
 * request once the inner call returns, so the logger reads one place for
 * `/v1` and `/api` alike.
 */
const requestOrgs = new WeakMap<Request, string>();

export const recordRequestOrg = (request: Request, orgId: string): void => {
  requestOrgs.set(request, orgId);
};

export const requestOrg = (request: Request): string | undefined =>
  requestOrgs.get(request);

/** The `/api/*` alias: rewrite onto `/v1/*` and keep the organization. */
export const forwardToApi = async (
  c: Context,
  api: { fetch: (request: Request) => Response | Promise<Response> },
): Promise<Response> => {
  const url = new URL(c.req.url);
  url.pathname = `/v1${url.pathname.slice(4)}`;
  const RequestClass = requestClassOf(c.req.raw);
  const inner = new RequestClass(url.toString(), c.req.raw);
  const res = await api.fetch(inner);
  const orgId = requestOrg(inner);
  if (orgId) recordRequestOrg(c.req.raw, orgId);
  return res;
};

/** A header value is logged only when it matches this, so it cannot inject. */
const SAFE_VALUE = /^[\w.\-/]{1,100}$/;
const MAX_USER_AGENT = 100;

export const CLIENT_HEADER = "OneCLI-Client";

export interface RequestClient {
  client?: string;
  clientVersion?: string;
}

const splitNameVersion = (value: string): RequestClient => {
  const slash = value.indexOf("/");
  if (slash === -1) return { client: value };
  const client = value.slice(0, slash);
  const clientVersion = value.slice(slash + 1);
  return {
    client: client || undefined,
    clientVersion: clientVersion || undefined,
  };
};

/**
 * Which client sent a request. `OneCLI-Client: <name>/<version>` first.
 * Otherwise the `User-Agent`, cut to 100 characters and stripped after the
 * first space. Released clients send only their runtime's default, so Go's
 * `Go-http-client/*` is `go-client` and Node's `node` is `node-client`.
 */
export const requestClient = (headers: Pick<Headers, "get">): RequestClient => {
  const named = headers.get(CLIENT_HEADER);
  if (named !== null) {
    return SAFE_VALUE.test(named) ? splitNameVersion(named) : {};
  }
  const agent = headers.get("user-agent");
  if (agent === null) return {};
  const first = agent.slice(0, MAX_USER_AGENT).split(" ")[0] ?? "";
  if (!SAFE_VALUE.test(first)) return {};
  const parsed = splitNameVersion(first);
  if (parsed.client === "Go-http-client") {
    return { client: "go-client", clientVersion: parsed.clientVersion };
  }
  if (parsed.client === "node") {
    return { client: "node-client", clientVersion: parsed.clientVersion };
  }
  return parsed;
};

export interface RequestLine extends RequestClient {
  requestId: string;
  method: string;
  path: string;
  status: number;
  ms: number;
  orgId?: string;
}

export type RequestLogWriter = (line: RequestLine, slow: boolean) => void;

const SLOW_THRESHOLD_MS = 3000;
// Health probes (load balancer, uptime checks) would drown the log.
const SKIPPED_PATHS = new Set(["/v1/health", "/v2/health"]);

/**
 * One line per request, handed to `write`. `/v1/health` and `/v2/health` are
 * skipped. `X-Request-Id` is set before `next()`, so `/v2` error bodies can
 * read it from the response headers.
 */
export const createRequestLogger = (
  write: RequestLogWriter,
): MiddlewareHandler =>
  createMiddleware(async (c, next) => {
    const requestId = crypto.randomUUID();
    c.header("X-Request-Id", requestId);

    const start = performance.now();
    await next();
    const ms = Math.round(performance.now() - start);

    if (SKIPPED_PATHS.has(c.req.path)) return;

    write(
      {
        requestId,
        method: c.req.method,
        path: loggablePath(c.req.path),
        status: c.res.status,
        ms,
        orgId: requestOrg(c.req.raw),
        ...requestClient(c.req.raw.headers),
      },
      ms > SLOW_THRESHOLD_MS,
    );
  });
