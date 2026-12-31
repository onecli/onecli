import type { MiddlewareHandler } from "hono";
import { METHOD_NAME_ALL } from "hono/router";
import { matchedRoutes } from "hono/route";
import type { ApiEnv } from "../types";
import { logger } from "../lib/logger";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  recordAuditEvent,
  viaKeyOf,
  type AuditAction,
} from "../services/audit-service";

/**
 * Failure rows. A `/v1` or `/v2` request that ends
 * in 401, 403 or 404 on a route with a path id writes one audit row with
 * status `failure`, the action it tried and the reason code.
 *
 * It reads the finished response, after the error handlers ran, so a refusal
 * a route returns and one it throws are seen alike. What it records comes
 * from the matched route only: its path template, its path params, the
 * method and the status. Never the body, the headers or the query.
 *
 * The row's organization is the caller's own (the one `auth()` resolved),
 * never one taken from the request, so the ownership check in the audit
 * service holds for it. A caller nobody could identify writes no row; it is
 * counted instead (`unidentifiedFailureCount`, plus a log line).
 */

/** At most this many failure rows per caller per window (assumption A5). */
export const FAILURE_ROWS_PER_WINDOW = 60;
export const FAILURE_WINDOW_MS = 60_000;

/** The stable log lines, for anyone counting them. */
export const UNIDENTIFIED_FAILURE_MESSAGE =
  "api request failed with no identifiable caller";
export const FAILURE_RATE_LIMITED_MESSAGE =
  "failure audit rows rate limited for caller";

const AUDITED_STATUSES = new Set([401, 403, 404]);

const REASON_CODES: Record<number, string> = {
  401: "unauthenticated",
  403: "forbidden",
  404: "not_found",
};

const ACTION_FOR_METHOD: Record<string, AuditAction> = {
  GET: AUDIT_ACTIONS.READ,
  HEAD: AUDIT_ACTIONS.READ,
  POST: AUDIT_ACTIONS.CREATE,
  PUT: AUDIT_ACTIONS.UPDATE,
  PATCH: AUDIT_ACTIONS.UPDATE,
  DELETE: AUDIT_ACTIONS.DELETE,
};

/** Path params are caller text: each is capped before it is stored. */
const MAX_PARAM_LENGTH = 128;

const log = logger.child({ component: "failure-audit" });

/**
 * In-process, per caller. Each API process keeps its own window, so a
 * fleet of N processes allows up to N times the limit; the shared Redis
 * limiter lives in private code that shared code cannot import.
 */
const windows = new Map<string, { start: number; count: number }>();
let unidentified = 0;

/** How many audited failures had no identifiable caller, since start. */
export const unidentifiedFailureCount = (): number => unidentified;

/** Test seam: forget every window and the counter. */
export const resetFailureAudit = (): void => {
  windows.clear();
  unidentified = 0;
};

/** True when this caller may write another row in the current window. */
const takeSlot = (callerId: string, now: number): boolean => {
  const current = windows.get(callerId);
  if (!current || now - current.start >= FAILURE_WINDOW_MS) {
    windows.set(callerId, { start: now, count: 1 });
    // Old windows are dropped as callers come back, and all of them when
    // the map grows large, so it cannot grow without bound.
    if (windows.size > 10_000) {
      for (const [id, w] of windows) {
        if (now - w.start >= FAILURE_WINDOW_MS) windows.delete(id);
      }
    }
    return true;
  }
  current.count += 1;
  if (current.count === FAILURE_ROWS_PER_WINDOW + 1) {
    // One line per caller per window, not one per refused row.
    log.warn({ userId: callerId }, FAILURE_RATE_LIMITED_MESSAGE);
  }
  return current.count <= FAILURE_ROWS_PER_WINDOW;
};

/**
 * The route's path params, read by matching its template against the path
 * (the current route index may be a middleware's, which has none).
 */
const pathParams = (template: string, path: string): Record<string, string> => {
  const names = template.split("/");
  const parts = path.split("/");
  const out: Record<string, string> = {};
  names.forEach((name, i) => {
    const part = parts[i];
    if (!name.startsWith(":") || part === undefined) return;
    const key = name.slice(1).replace(/[{?].*$/, "");
    let value = part;
    try {
      value = decodeURIComponent(part);
    } catch {
      // Keep the raw segment when it is not valid percent-encoding.
    }
    out[key] = value.slice(0, MAX_PARAM_LENGTH);
  });
  return out;
};

export const failureAudit: MiddlewareHandler<ApiEnv> = async (c, next) => {
  await next();
  const status = c.res.status;
  if (!AUDITED_STATUSES.has(status)) return;
  // Only a route that names a resource id. A path no route matched (the
  // catch-all 404s) or a route with no id never writes, so a crawler
  // cannot fill the table. The route is the first matched HANDLER (not a
  // `use()` middleware, whose method is ALL): the one that answered, or
  // would have, when an early 401 or 403 from `auth()` stopped it.
  const route =
    matchedRoutes(c).find((r) => r.method !== METHOD_NAME_ALL)?.path ?? "";
  if (!route.includes(":")) return;

  const caller = c.get("auditCaller");
  if (!caller) {
    unidentified += 1;
    log.info({ route, status }, UNIDENTIFIED_FAILURE_MESSAGE);
    return;
  }
  if (!takeSlot(caller.userId, Date.now())) return;

  await recordAuditEvent({
    organizationId: caller.organizationId,
    userId: caller.userId,
    userEmail: caller.userEmail,
    action: ACTION_FOR_METHOD[c.req.method] ?? AUDIT_ACTIONS.READ,
    resource: AUDIT_RESOURCES.API_REQUEST,
    status: AUDIT_STATUS.FAILURE,
    source: AUDIT_SOURCE.API,
    metadata: {
      reason: REASON_CODES[status] ?? "unknown",
      status,
      method: c.req.method,
      route,
      params: pathParams(route, c.req.path),
      ...(caller.keyId || caller.device ? viaKeyOf(caller) : {}),
    },
  });
};
