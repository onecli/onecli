import { z } from "zod";
import { ServiceError } from "../services/errors";
import { INTERNAL_SECRET_HEADER, gatewayDoor } from "./gateway-door";
import { logger } from "./logger";

/**
 * The gateway's door for LLM key rests (`/internal/llm-rests`): which of
 * an organization's keys rest now and why, and waking one. A rest lives in
 * the gateway's cache only (shared through Redis on cloud, in memory on a
 * self-host), so the API asks the gateway and never the cache.
 *
 * The API proves itself with `GATEWAY_INTERNAL_SECRET` and names the
 * organization it already checked the caller against. Every key of the
 * gateway's store is fenced by that organization: an id of another one
 * reads and wakes nothing. A redirect is never followed, as in
 * `gateway-invalidate.ts`.
 */

/** Short: a person is waiting on the answer. */
const TIMEOUT_MS = 2_000;

/** Why the gateway rests a key. The gateway writes the same words. */
export const LLM_REST_REASONS = [
  "plan_limit_reached",
  "rate_limited",
  "key_refused",
  "no_credit",
] as const;

export type LlmRestReason = (typeof LLM_REST_REASONS)[number];

/** One key's rest, as the gateway holds it. */
export interface GatewayLlmRest {
  wakesAt: Date;
  /** Null: a rest written before reasons were kept. */
  reason: LlmRestReason | null;
}

const restsSchema = z.object({
  rests: z.array(
    z.object({
      keyId: z.string(),
      wakesAtMs: z.number().int().nonnegative(),
      // A word this API does not know yet reads as no reason.
      reason: z.enum(LLM_REST_REASONS).nullable().catch(null),
    }),
  ),
});

const UNAVAILABLE_MESSAGE =
  "The gateway could not be reached. Try again in a moment.";

/** A call whose outcome is not known: it timed out or broke on the way. */
const unavailable = () => new ServiceError("UNAVAILABLE", UNAVAILABLE_MESSAGE);

/**
 * A call the gateway never took: there is no gateway to ask, it could not
 * be connected to, or it refused the call (a 3xx or 4xx). Nothing changed.
 */
class NotTaken extends ServiceError {
  constructor() {
    super("UNAVAILABLE", UNAVAILABLE_MESSAGE);
  }
}

/** Whether `err` is a door call that changed nothing (`NotTaken`). */
export const changedNothing = (err: unknown): boolean =>
  err instanceof NotTaken;

/** Why a fetch fails before it connects: nothing was sent. */
const NEVER_CONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** A fetch that failed before anything was sent (`NEVER_CONNECTED`). */
const neverSent = (err: unknown): boolean =>
  err instanceof Error &&
  err.cause instanceof Error &&
  "code" in err.cause &&
  typeof err.cause.code === "string" &&
  NEVER_CONNECTED.has(err.cause.code);

const call = async (
  method: "GET" | "DELETE",
  path: string,
  query: Record<string, string>,
): Promise<Response> => {
  const door = gatewayDoor();
  if (!door) throw new NotTaken();
  const url = new URL(`${door.origin}/internal/llm-rests${path}`);
  for (const [name, value] of Object.entries(query)) {
    url.searchParams.set(name, value);
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: { [INTERNAL_SECRET_HEADER]: door.secret },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    logger.warn(
      { method, reason: err instanceof Error ? err.name : "unknown" },
      "gateway llm rest call did not reach the gateway",
    );
    throw neverSent(err) ? new NotTaken() : unavailable();
  }
  if (!res.ok) {
    // An older gateway with no such route, another secret, a redirect: the
    // call was refused and says nothing about the keys. A 5xx may come after
    // the change (the cache deleted the rest and lost its reply), so its
    // outcome is not known.
    logger.warn(
      { method, status: res.status },
      "gateway llm rest call refused",
    );
    throw res.status >= 500 ? unavailable() : new NotTaken();
  }
  return res;
};

/** The most ids one read names. The gateway takes no more. */
const MAX_KEYS_PER_READ = 100;

const readPage = async (organizationId: string, keyIds: readonly string[]) => {
  const res = await call("GET", "", {
    organizationId,
    keyIds: keyIds.join(","),
  });
  const parsed = restsSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw unavailable();
  return parsed.data.rests;
};

/** The keys among `keyIds` that rest now, by id. */
export const readLlmRests = async (
  organizationId: string,
  keyIds: readonly string[],
): Promise<Map<string, GatewayLlmRest>> => {
  const pages: (readonly string[])[] = [];
  for (let at = 0; at < keyIds.length; at += MAX_KEYS_PER_READ) {
    pages.push(keyIds.slice(at, at + MAX_KEYS_PER_READ));
  }
  const rests = await Promise.all(
    pages.map((ids) => readPage(organizationId, ids)),
  );
  return new Map(
    rests
      .flat()
      .map((rest) => [
        rest.keyId,
        { wakesAt: new Date(rest.wakesAtMs), reason: rest.reason },
      ]),
  );
};

/** Ends a key's rest: the gateway tries it again on the next call. */
export const wakeLlmKey = async (
  organizationId: string,
  keyId: string,
): Promise<void> => {
  await call("DELETE", `/${encodeURIComponent(keyId)}`, { organizationId });
};
