import { z } from "zod";
import { INTERNAL_SECRET_HEADER, gatewayDoor } from "./gateway-door";
import { logger } from "./logger";

/**
 * Asks the gateway what it would decide for one request of one agent
 * (`POST /internal/check`). The gateway is where a request is decided, so
 * the answer is its own and not a second copy of its rules here.
 *
 * The api proves itself with `GATEWAY_INTERNAL_SECRET` and names the agent
 * by its id and its organization, both taken from the credential the api
 * already checked. The agent's credential is never sent: the gateway needs
 * none to answer, and it reads the agent inside that organization only.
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
  | "no_item"
  | "destination_refused";

/** Every decision, for the answer's schema. */
export const CHECK_DECISIONS: [
  CheckDecision,
  CheckDecision,
  CheckDecision,
  CheckDecision,
  CheckDecision,
] = ["allowed", "blocked", "needs_approval", "no_item", "destination_refused"];

/** What the gateway says when it decided. Unknown fields are dropped. */
const decidedSchema = z.object({
  decision: z.enum(CHECK_DECISIONS),
  reason: z.string(),
  item: z.object({ id: z.string() }).optional(),
  rule: z.object({ id: z.string().nullable(), name: z.string() }).optional(),
  code: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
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
      itemId: string | null;
      rule: { id: string | null; name: string } | null;
      /** The code the call itself would be refused with, when a usage
       * limit of the gateway's build refuses it. */
      code: string | null;
    }
  /** The gateway did not decide, or could not be asked. */
  | { kind: "unknown"; reason: string }
  /** The gateway cannot read the address as a request. */
  | { kind: "invalid" }
  /** This agent asked too often. */
  | { kind: "throttled"; retryAfterSeconds: number };

export interface GatewayCheckInput {
  organizationId: string;
  agentId: string;
  method: string;
  url: string;
}

const NOT_ASKED = "The gateway could not be asked.";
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

/** Never rejects: whatever goes wrong is `unknown`, never a decision. */
export const checkWithGateway = async (
  input: GatewayCheckInput,
): Promise<GatewayCheckResult> => {
  const door = gatewayDoor();
  if (!door) return unknown(NOT_ASKED);
  const scope = {
    organizationId: input.organizationId,
    agentId: input.agentId,
  };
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
        agentId: input.agentId,
        method: input.method,
        url: input.url,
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
      itemId: decided.data.item?.id ?? null,
      rule: decided.data.rule ?? null,
      code: decided.data.code ?? null,
    };
  }
  if (res.status === 503) {
    const undecided = undecidedSchema.safeParse(await readJson(res));
    return unknown(undecided.success ? undecided.data.reason : NO_ANSWER);
  }
  if (res.status === 400) return { kind: "invalid" };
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
