import { createHash, createHmac } from "node:crypto";
import { Prisma, db } from "@onecli/db";
import { createMiddleware } from "hono/factory";
import type { MiddlewareHandler } from "hono";
import { apiKeyBearer } from "../../middleware/auth/api-key";
import type { ApiEnv } from "../../types";
import { logger } from "../logger";
import { sortKeys } from "../sort-keys";
import { derivedKey } from "./derived-key";
import { errorResponse } from "./errors";

/**
 * Idempotency keys for `/v2` creates.
 *
 * A `POST` may carry `Idempotency-Key` (1 to 255 visible characters). The
 * first call stores a row with no status, runs, then stores its status and
 * body (2xx and 4xx, except 429: a 5xx or a 429 deletes the row so a retry
 * runs again). A later call with the same key:
 * - same route and body, finished: the stored answer, with
 *   `Idempotent-Replayed: true`. Nothing runs or is audited again.
 * - same route and body, still running: 409 `conflict`, retry later.
 * - another route, path value, query or body: 422 `idempotency_conflict`.
 * Keys are scoped to the organization and the principal that called, so
 * the same string from another org or another key never meets this one.
 */

export const IDEMPOTENCY_HEADER = "Idempotency-Key";
export const REPLAYED_HEADER = "Idempotent-Replayed";
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a key may sit with no answer before it counts as abandoned. A
 * load balancer in front of the api closes an idle call after about a
 * minute (65 s is the usual setting), so a caller has given up on any call
 * older than that. A row still without a status after 5 minutes means its
 * first call died (a crash or a deploy between claim and store), and the
 * key is free again.
 */
export const IN_FLIGHT_CUTOFF_MS = 5 * 60 * 1000;

/**
 * How a route treats the header. `accept` takes it. The two others refuse
 * it, each for a reason of its own:
 * - `refuse`: the answer shows a secret once and must not be stored.
 * - `refuse-not-stored`: no secret is shown, and still no answer of this
 *   call is stored: it has no caller to keep one for (a person with no
 *   organization, or nobody), or its body holds what must not be kept.
 * - `refuse-own-call`: a session's own call. No answer of a session is
 *   stored, and none needs to be: such a call is safe to send again.
 */
export type IdempotencyMode =
  | "accept"
  | "refuse"
  | "refuse-not-stored"
  | "refuse-own-call";

/** A mode that refuses the header. */
export type IdempotencyRefusal = Exclude<IdempotencyMode, "accept">;

/**
 * Why each refusing mode refuses, in one place: the 400's message and the
 * header's description in the OpenAPI file are both made from it.
 */
const REFUSAL_REASON: Record<IdempotencyRefusal, string> = {
  refuse: "its answer shows a secret once and is never stored",
  "refuse-not-stored": "its answer is never stored",
  "refuse-own-call": "a session's own calls are safe to send again",
};

/** What the 400 says when the header is sent to a call that refuses it. */
export const refusalMessage = (mode: IdempotencyRefusal): string =>
  `This call does not take ${IDEMPOTENCY_HEADER}: ${REFUSAL_REASON[mode]}. Send it without the header.`;

/** What the OpenAPI file says of the header on a call that refuses it. */
export const refusalDescription = (mode: IdempotencyRefusal): string =>
  `Not accepted on this call: ${REFUSAL_REASON[mode]}. Sending it is 400 bad_request.`;

const VALID_KEY = /^[\x21-\x7e]{1,255}$/;

/** The HKDF label: this key is for request hashes only. */
const REQUEST_HASH_KEY_LABEL = "onecli/v2/idempotency-request-hash";

const requestHashKey = (): Buffer =>
  derivedKey(REQUEST_HASH_KEY_LABEL, "An Idempotency-Key");

/**
 * A keyed hash (HMAC-SHA256) of what the call asks for: the target (the
 * path with its values and the sorted query) and the canonical JSON body,
 * or the raw text when the body is not JSON. The target matters because
 * `route` is the declared path: `/vaults/{id}/services` names every vault,
 * so without it a retry sent to another vault with the same key and body
 * would replay the first one.
 *
 * Keyed, never a plain SHA-256: a body may hold a secret's value (a new
 * service, a sign-in, an invite), and the hash is stored for 24 hours in a
 * plain column. With a key the database does not hold (`derivedKey`), a
 * reader of the table cannot test a guessed value against it.
 */
export const requestHash = (text: string, target = ""): string => {
  let material = text;
  if (text.trim() !== "") {
    try {
      material = JSON.stringify(sortKeys(JSON.parse(text)));
    } catch {
      material = text;
    }
  }
  return createHmac("sha256", requestHashKey())
    .update(JSON.stringify({ target, body: material }))
    .digest("hex");
};

/** The path and the query in one fixed form (params sorted), for the hash. */
export const requestTarget = (url: string): string => {
  const parsed = new URL(url);
  const params = [...parsed.searchParams.entries()].sort(([a, x], [b, y]) =>
    a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0,
  );
  const query = new URLSearchParams(params).toString();
  return query ? `${parsed.pathname}?${query}` : parsed.pathname;
};

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/**
 * Who called: the API key (by its hash, the key itself is never stored) or
 * the signed-in user. Two keys of one person are two principals.
 */
const principalOf = (request: Request, userId: string): string => {
  const key = apiKeyBearer(request);
  return key ? `key:${sha256(key)}` : `user:${userId}`;
};

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

/** Which answers a replay gives back: final ones, never "retry later". */
export const isStoredStatus = (status: number): boolean =>
  status < 500 && status !== 429;

/**
 * The middleware `v2Route()` puts on every create. `route` is the declared
 * path (`/vaults/{id}/services`), never the raw URL.
 */
export const idempotency = (
  method: string,
  route: string,
  mode: IdempotencyMode,
): MiddlewareHandler<ApiEnv> =>
  createMiddleware<ApiEnv>(async (c, next) => {
    const key = c.req.header(IDEMPOTENCY_HEADER);
    if (key === undefined) return next();

    if (mode !== "accept") {
      return errorResponse(c, "bad_request", refusalMessage(mode));
    }
    if (!VALID_KEY.test(key)) {
      return errorResponse(
        c,
        "bad_request",
        `${IDEMPOTENCY_HEADER} must be 1 to 255 visible characters.`,
      );
    }

    const auth = c.get("auth");
    const organizationId = auth.organizationId;
    const principalId = principalOf(c.req.raw, auth.userId);
    const hash = requestHash(await c.req.text(), requestTarget(c.req.url));
    const where = {
      organizationId_principalId_key: { organizationId, principalId, key },
    };

    /** The id of the row this call owns, once it has claimed one. */
    let ownId: string | null = null;
    const claim = async (): Promise<boolean> => {
      try {
        const row = await db.idempotencyKey.create({
          data: {
            organizationId,
            principalId,
            key,
            method,
            route,
            requestHash: hash,
            expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
          },
          select: { id: true },
        });
        ownId = row.id;
        return true;
      } catch (err) {
        if (isUniqueViolation(err)) return false;
        throw err;
      }
    };

    let claimed = await claim();
    if (!claimed) {
      const existing = await db.idempotencyKey.findUnique({ where });
      const now = Date.now();
      const expired = existing !== null && existing.expiresAt.getTime() <= now;
      const abandoned =
        existing !== null &&
        existing.status === null &&
        existing.createdAt.getTime() <= now - IN_FLIGHT_CUTOFF_MS;
      if (existing && (expired || abandoned)) {
        // Guarded on id and createdAt: when two calls race to reclaim, only
        // one delete matches, and the unique index lets only one claim win.
        await db.idempotencyKey.deleteMany({
          where: { id: existing.id, createdAt: existing.createdAt },
        });
        claimed = await claim();
      }
      if (!claimed) {
        const row =
          existing && !expired && !abandoned
            ? existing
            : await db.idempotencyKey.findUnique({ where });
        if (!row) {
          return errorResponse(
            c,
            "conflict",
            "Another call with this key is running. Retry shortly.",
          );
        }
        if (
          row.method !== method ||
          row.route !== route ||
          row.requestHash !== hash
        ) {
          return errorResponse(
            c,
            "idempotency_conflict",
            `This ${IDEMPOTENCY_HEADER} was used with another request. Use a new key.`,
          );
        }
        if (row.status === null || row.responseBody === null) {
          return errorResponse(
            c,
            "conflict",
            "Another call with this key is running. Retry shortly.",
          );
        }
        return new Response(row.responseBody, {
          status: row.status,
          headers: {
            "content-type": "application/json",
            [REPLAYED_HEADER]: "true",
          },
        });
      }
    }

    // Writes touch only the row this call claimed (by id): if this call ran
    // past the cutoff and another reclaimed the key, this one changes nothing.
    const ownRow = ownId ?? "";
    let stored = false;
    try {
      await next();
      const status = c.res.status;
      // A 429 says "later", not "never": storing it would answer 429 to
      // every retry for 24 hours, so it is freed like a 5xx.
      if (isStoredStatus(status)) {
        const body = await c.res.clone().text();
        await db.idempotencyKey.updateMany({
          where: { id: ownRow, status: null },
          data: { status, responseBody: body },
        });
        stored = true;
      }
    } finally {
      if (!stored) {
        // A 5xx, a 429 (or a throw) is not stored: free the key so a retry runs.
        await db.idempotencyKey
          .deleteMany({ where: { id: ownRow, status: null } })
          .catch((err: unknown) =>
            logger.error({ err }, "idempotency: could not free a key"),
          );
      }
    }
  });

/** Deletes every expired key. Returns how many went. */
export const deleteExpiredIdempotencyKeys = async (
  now: Date = new Date(),
): Promise<number> => {
  const { count } = await db.idempotencyKey.deleteMany({
    where: { expiresAt: { lte: now } },
  });
  return count;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The nightly clean-up, started once by the api-server: shortly after boot,
 * then every 24 hours. Timers are unref'd so they never hold the process.
 */
export const startIdempotencyCleanup = (): (() => void) => {
  const run = () =>
    deleteExpiredIdempotencyKeys()
      .then((count) => {
        if (count > 0)
          logger.info({ count }, "idempotency: expired keys deleted");
      })
      .catch((err: unknown) =>
        logger.error({ err }, "idempotency: clean-up failed"),
      );
  const first = setTimeout(run, 60_000);
  first.unref();
  const interval = setInterval(run, DAY_MS);
  interval.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
};
