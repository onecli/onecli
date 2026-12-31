import { z } from "zod";
import { ServiceError } from "../services/errors";
import { INTERNAL_SECRET_HEADER, gatewayDoor } from "./gateway-door";
import { logger } from "./logger";

/**
 * The gateway's door for sources (`POST /internal/sources/*`): connect,
 * disconnect, status, entries and check. The gateway holds each
 * connection (the sealed token, the live link to a listener) and reads
 * the providers, so these ask it and never a provider directly.
 *
 * The api proves itself with `GATEWAY_INTERNAL_SECRET` and names the
 * organization and the vault it already checked the caller against. The
 * gateway checks again that the vault is in that organization.
 *
 * Every failure is one of a few fixed answers, never the gateway's or a
 * provider's own words: a provider's error may repeat what was sent. A
 * redirect is never followed, as in `gateway-invalidate.ts`.
 */

/** How long each call may hold its caller. A pairing waits on a listener. */
const TIMEOUT_MS = {
  connect: 30_000,
  disconnect: 10_000,
  status: 10_000,
  entries: 20_000,
  check: 20_000,
} as const;

type DoorAction = keyof typeof TIMEOUT_MS;

/** Who asks about which connection. */
export interface SourceScope {
  organizationId: string;
  vaultId: string;
  provider: string;
}

const errorBodySchema = z.object({
  error: z.object({ code: z.string() }),
});

const unavailable = () =>
  new ServiceError(
    "UNAVAILABLE",
    "The gateway could not be reached. Try again in a moment.",
  );

/**
 * The gateway answered no, so it changed nothing. `UNAVAILABLE` is not
 * one: the call may have timed out or lost its answer after the change.
 */
export const gatewayChangedNothing = (err: unknown): boolean =>
  err instanceof ServiceError && err.code !== "UNAVAILABLE";

/** The issue a 422 or 409 carries, so a client can branch on it. */
const refusal = (
  code: "UNPROCESSABLE" | "CONFLICT",
  issue: string,
  message: string,
) => new ServiceError(code, message, [{ field: "source", issue, message }]);

/** The gateway's refusal, as the API says it. */
const errorOf = async (res: Response): Promise<ServiceError> => {
  const parsed = errorBodySchema.safeParse(await res.json().catch(() => null));
  switch (parsed.success ? parsed.data.error.code : null) {
    case "NOT_FOUND":
      return new ServiceError("NOT_FOUND", "Nothing found there.");
    case "NOT_CONNECTED":
      return refusal(
        "CONFLICT",
        "not_connected",
        "This secret manager is not connected to the vault.",
      );
    case "NOT_SUPPORTED":
      return refusal(
        "UNPROCESSABLE",
        "not_supported",
        "This secret manager cannot do that.",
      );
    case "CONNECTION_REJECTED":
      return refusal(
        "UNPROCESSABLE",
        "connection_rejected",
        "The secret manager refused the connection. Check what you entered and try again.",
      );
    case "RATE_LIMITED":
      return new ServiceError(
        "RATE_LIMITED",
        "The secret manager is limiting requests. Try again in a minute.",
      );
    default:
      // UNAVAILABLE, an older gateway with no such route, another secret,
      // a redirect: none of them is an answer about the source.
      logger.warn({ status: res.status }, "gateway source call was refused");
      return unavailable();
  }
};

const call = async <T>(
  action: DoorAction,
  scope: SourceScope,
  extra: Record<string, unknown>,
  answer: z.ZodType<T>,
): Promise<T> => {
  const door = gatewayDoor();
  if (!door) throw unavailable();
  let res: Response;
  try {
    res = await fetch(`${door.origin}/internal/sources/${action}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [INTERNAL_SECRET_HEADER]: door.secret,
      },
      body: JSON.stringify({ ...scope, ...extra }),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS[action]),
    });
  } catch (err) {
    logger.warn(
      {
        organizationId: scope.organizationId,
        vaultId: scope.vaultId,
        action,
        reason: err instanceof Error ? err.name : "unknown",
      },
      "gateway source call did not reach the gateway",
    );
    throw unavailable();
  }
  if (!res.ok) throw await errorOf(res);
  const parsed = answer.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw unavailable();
  return parsed.data;
};

/** Connects (or reconnects) the vault's source. Its name, when it gave one. */
export const connectSource = (
  scope: SourceScope,
  params: Record<string, string>,
): Promise<{ name: string | null }> =>
  call(
    "connect",
    scope,
    { params },
    z.object({ name: z.string().max(200).nullable() }),
  );

/** Removes the vault's connection. False: there was none. */
export const disconnectSource = async (scope: SourceScope): Promise<boolean> =>
  (await call("disconnect", scope, {}, z.object({ disconnected: z.boolean() })))
    .disconnected;

export const SOURCE_PROBLEMS = [
  "unavailable",
  "listener_offline",
  "rejected",
] as const;

export type SourceProblem = (typeof SOURCE_PROBLEMS)[number];

/** Whether the gateway reaches the provider with the stored connection. */
export const sourceStatus = async (
  scope: SourceScope,
): Promise<{ connected: boolean; problem: SourceProblem | null }> => {
  const status = await call(
    "status",
    scope,
    {},
    z.object({
      connected: z.boolean(),
      problem: z.enum([...SOURCE_PROBLEMS, "not_connected"]).nullable(),
    }),
  );
  return {
    connected: status.connected,
    problem: status.problem === "not_connected" ? null : status.problem,
  };
};

export const SOURCE_ENTRY_KINDS = ["folder", "item", "field"] as const;

/** One entry of a source: a name, never a value. */
export interface SourceEntry {
  id: string;
  kind: (typeof SOURCE_ENTRY_KINDS)[number];
  name: string;
  detail: string | null;
  ref: string | null;
}

const entrySchema = z.object({
  id: z.string().min(1).max(512),
  kind: z.enum(SOURCE_ENTRY_KINDS),
  name: z.string().max(512),
  detail: z.string().max(512).nullable(),
  ref: z.string().max(1024).nullable(),
});

/** The entries under `parent`, or those `search` finds. All of them. */
export const sourceEntries = async (
  scope: SourceScope,
  query: { parent?: string; search?: string },
): Promise<SourceEntry[]> =>
  (
    await call(
      "entries",
      scope,
      query,
      z.object({ entries: z.array(entrySchema).max(10_000) }),
    )
  ).entries;

export const SOURCE_CHECK_RESULTS = [
  "found",
  "not_found",
  "not_header_safe",
  "invalid_ref",
  "not_connected",
  "unavailable",
  "rate_limited",
] as const;

export type SourceCheckResult = (typeof SOURCE_CHECK_RESULTS)[number];

/** Whether `ref` reads a usable value. The value never leaves the gateway. */
export const checkSourceRef = async (
  scope: SourceScope,
  ref: string,
): Promise<SourceCheckResult> =>
  (
    await call(
      "check",
      scope,
      { ref },
      z.object({ result: z.enum(SOURCE_CHECK_RESULTS) }),
    )
  ).result;
