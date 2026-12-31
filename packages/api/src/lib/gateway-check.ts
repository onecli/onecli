import { z } from "zod";
import { INTERNAL_SECRET_HEADER, gatewayDoor } from "./gateway-door";
import { logger } from "./logger";

/**
 * Asks the gateway what it would decide for one request of one agent session
 * (`POST /internal/check`). The gateway is where a request is decided, so
 * the answer is its own and not a second copy of its rules here.
 *
 * The api proves itself with `GATEWAY_INTERNAL_SECRET` and names the session
 * by its id and its organization, both taken from the credential the api
 * already checked. The session's token is never sent: the gateway needs
 * none to answer, and it reads the session inside that organization only.
 *
 * The secret goes to the gateway's private address and nowhere else, and a
 * redirect is never followed (as in `gateway-invalidate.ts`).
 */

/** How long a check may hold its caller. */
const CHECK_TIMEOUT_MS = 5_000;

export type CheckDecision =
  | "allowed"
  | "blocked"
  | "needs_approval"
  | "no_service"
  | "destination_refused";

/** Every decision, for the answer's schema. */
export const CHECK_DECISIONS: [
  CheckDecision,
  CheckDecision,
  CheckDecision,
  CheckDecision,
  CheckDecision,
] = [
  "allowed",
  "blocked",
  "needs_approval",
  "no_service",
  "destination_refused",
];

/** What the gateway says when it decided. Unknown fields are dropped. */
const decidedSchema = z.object({
  decision: z.enum(CHECK_DECISIONS),
  reason: z.string(),
  service: z.object({ id: z.string() }).optional(),
  rule: z.object({ id: z.string().nullable(), name: z.string() }).optional(),
  code: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .optional(),
  url: z.string().url().max(2048).optional(),
  app: z
    .object({ id: z.string().max(64), name: z.string().max(128) })
    .optional(),
});

const undecidedSchema = z.object({
  decision: z.literal("unknown"),
  reason: z.string(),
});

export type GatewayCheckResult =
  | {
      kind: "decided";
      decision: CheckDecision;
      reason: string;
      serviceId: string | null;
      rule: { id: string | null; name: string } | null;
      /** The code the call itself would be answered with, when there is
       * one: a usage limit's, or not_in_session, permission_not_set or
       * permission_never beside a no_service decision. */
      code: string | null;
      /** The link a person opens to fix it, the one the call's own error
       * would carry. null: nothing is for a person to do. */
      url: string | null;
      /** The app the call is for, when the gateway knows it. */
      app: { id: string; name: string } | null;
    }
  /** The gateway did not decide, or could not be asked. */
  | { kind: "unknown"; reason: string }
  /** The address is not a full http or https address. */
  | { kind: "invalid" }
  /** This session asked too often. */
  | { kind: "throttled"; retryAfterSeconds: number };

export interface GatewayCheckInput {
  organizationId: string;
  /** Who asks: an agent session, by its id. */
  sessionId: string;
  method: string;
  url: string;
  /** The service the call would name, as its `x-onecli-service-id` header. */
  serviceId?: string;
}

const NOT_ASKED = "The gateway could not be asked.";
const REFUSED = "The gateway refused the question.";
const NO_ANSWER = "The gateway gave no answer that can be read.";

const unknown = (reason: string): GatewayCheckResult => ({
  kind: "unknown",
  reason,
});

const readJson = async (res: Response): Promise<unknown> => {
  try {
    return await res.json();
  } catch {
    return null;
  }
};

/** A full http or https address with a host. */
const isFullAddress = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
};

/** Never rejects: whatever goes wrong is `unknown`, never a decision. */
export const checkWithGateway = async (
  input: GatewayCheckInput,
): Promise<GatewayCheckResult> => {
  if (!isFullAddress(input.url)) return { kind: "invalid" };
  const door = gatewayDoor();
  if (!door) return unknown(NOT_ASKED);
  const who = { sessionId: input.sessionId };
  const scope = { organizationId: input.organizationId, ...who };
  let res: Response;
  try {
    res = await fetch(`${door.origin}/internal/check`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [INTERNAL_SECRET_HEADER]: door.secret,
      },
      body: JSON.stringify({
        organizationId: input.organizationId,
        ...who,
        method: input.method,
        url: input.url,
        ...(input.serviceId && { serviceId: input.serviceId }),
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (err) {
    logger.warn(
      { ...scope, reason: err instanceof Error ? err.name : "unknown" },
      "gateway check did not reach the gateway",
    );
    return unknown(NOT_ASKED);
  }

  if (res.status === 200) {
    const decided = decidedSchema.safeParse(await readJson(res));
    if (!decided.success) return unknown(NO_ANSWER);
    return {
      kind: "decided",
      decision: decided.data.decision,
      reason: decided.data.reason,
      serviceId: decided.data.service?.id ?? null,
      rule: decided.data.rule ?? null,
      code: decided.data.code ?? null,
      url: decided.data.url ?? null,
      app: decided.data.app ?? null,
    };
  }
  if (res.status === 503) {
    const undecided = undecidedSchema.safeParse(await readJson(res));
    return unknown(undecided.success ? undecided.data.reason : NO_ANSWER);
  }
  // The address was checked before the gateway was asked (`isFullAddress`),
  // so a 400 here is the gateway refusing the question itself, never the
  // caller's address. It is no decision.
  if (res.status === 400) return unknown(REFUSED);
  if (res.status === 429) {
    const seconds = Number(res.headers.get("retry-after"));
    return {
      kind: "throttled",
      retryAfterSeconds:
        Number.isInteger(seconds) && seconds > 0 && seconds <= 3600
          ? seconds
          : 60,
    };
  }
  // An older gateway with no such route, another secret, a redirect, an
  // agent that is gone: none of them is a decision.
  logger.warn({ ...scope, status: res.status }, "gateway check was refused");
  return unknown(NOT_ASKED);
};
