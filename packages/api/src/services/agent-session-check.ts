import { approvePageUrl } from "../lib/dashboard-url";
import { checkWithGateway } from "../lib/gateway-check";
import type { CheckDecision, GatewayCheckResult } from "../lib/gateway-check";
import type { AgentSessionPrincipal } from "./agent-session-auth";
import { askedServiceOf } from "./agent-signup-service";
import { appCheckCall } from "./service-service";

/**
 * What the gateway would decide for one call of an agent session, asked by
 * the session itself: `POST /v2/agent-sessions/me/check`, and a chat app's
 * `request_service` tool over MCP. The gateway decides. This names the
 * session from its checked token and passes on the answer's known fields.
 */

/** A call an agent plans to make. */
export interface PlannedCall {
  method: string;
  url: string;
  /** The service the call would name, where more than one could serve it. */
  serviceId?: string;
}

/**
 * The call a check by service asks about: a call of the app's own catalogue
 * (`appCheckCall`), so the gateway decides it as a real call to the app, or
 * `https://<host>/` for a host. Null for a name that is neither, or an app
 * with no catalogue.
 */
export const callForService = (name: string): PlannedCall | null => {
  const asked = askedServiceOf(name);
  if (!asked) return null;
  if (asked.kind === "host") {
    return { method: "GET", url: `https://${asked.name}/` };
  }
  return appCheckCall(asked.name);
};

/** What would happen to a call, as its session is told. */
export interface SessionCallCheck {
  decision: CheckDecision;
  service: { id: string } | null;
  rule: { id: string | null; name: string } | null;
  reason: string;
  code: string | null;
  /** The link a person opens to fix it. null: nothing is for a person to do. */
  url: string | null;
  app: { id: string; name: string } | null;
  /** With `needs_approval`: where a person answers the call once it is made. */
  approveUrl: string | null;
}

export type SessionCheckResult =
  | { kind: "decided"; check: SessionCallCheck }
  | Exclude<GatewayCheckResult, { kind: "decided" }>;

export const checkSessionCall = async (
  principal: AgentSessionPrincipal,
  call: PlannedCall,
): Promise<SessionCheckResult> => {
  const result = await checkWithGateway({
    organizationId: principal.organizationId,
    sessionId: principal.sessionId,
    method: call.method.toUpperCase(),
    url: call.url,
    serviceId: call.serviceId,
  });
  if (result.kind !== "decided") return result;
  // Field by field: nothing else of the gateway's answer reaches an agent,
  // whatever it holds.
  return {
    kind: "decided",
    check: {
      decision: result.decision,
      service: result.serviceId === null ? null : { id: result.serviceId },
      rule: result.rule,
      reason: result.reason,
      code: result.code,
      url: result.url,
      app: result.app,
      // Only when the call would need a person's approval. The link is the
      // session's own, from the token: the call's address is not in it.
      approveUrl:
        result.decision === "needs_approval"
          ? approvePageUrl(principal.vaultId, principal.sessionId)
          : null,
    },
  };
};
