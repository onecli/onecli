import { anotherAccountUrl, approvePageUrl } from "../lib/dashboard-url";
import { checkWithGateway } from "../lib/gateway-check";
import type { CheckDecision, GatewayCheckResult } from "../lib/gateway-check";
import type { AgentSessionPrincipal } from "./agent-session-auth";
import { listAgentSessionAccounts } from "./agent-session-self-service";
import type { SessionAccount } from "./agent-session-self-service";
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
  /** Asked by app: the accounts of it this session has. Else empty. */
  accounts: SessionAccount[];
  /** Asked by app: the link where a person adds one more account of it.
   *  null for a call and for a host. */
  anotherUrl: string | null;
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
      accounts: [],
      anotherUrl: null,
    },
  };
};

const isReady = (result: SessionCheckResult): boolean =>
  result.kind === "decided" &&
  (result.check.decision === "allowed" ||
    result.check.decision === "needs_approval");

/**
 * Whether the session can use an app or a host, asked by its name. Null for
 * a name that is neither.
 *
 * A session with several accounts of the app is asked about one account at
 * a time: a call that names none is refused, which says nothing of whether
 * the app is ready. The first account that can be used is the answer. Only
 * when every one was asked about and none can, it is what holds the first
 * one back. How often a session may ask is the gateway's own limit, and past
 * it the answer is "asked too often", never "no". `accounts` names each, so
 * an agent can tell whether the one its person meant is there. Only the
 * session's own: it is told nothing of the rest of its vault.
 */
export const checkSessionService = async (
  principal: AgentSessionPrincipal,
  name: string,
): Promise<SessionCheckResult | null> => {
  const asked = askedServiceOf(name);
  const call = callForService(name);
  if (!asked || !call) return null;
  if (asked.kind === "host") return checkSessionCall(principal, call);

  const accounts = await listAgentSessionAccounts(principal, asked.name);

  let result: SessionCheckResult | null = null;
  if (accounts.length > 1) {
    // The ones that are signed in first: they are the likely answer.
    for (const { id } of [
      ...accounts.filter(({ state }) => state === "working"),
      ...accounts.filter(({ state }) => state !== "working"),
    ]) {
      const one = await checkSessionCall(principal, { ...call, serviceId: id });
      result ??= one;
      // Ready is the answer. So is a question the gateway did not decide
      // (asked too often, or not reached): the next one fares no better,
      // and the refusal of an account before it is not the whole answer.
      if (isReady(one) || one.kind !== "decided") {
        result = one;
        break;
      }
    }
  }
  result ??= await checkSessionCall(principal, call);
  if (result.kind !== "decided") return result;
  return {
    kind: "decided",
    check: {
      ...result.check,
      accounts,
      anotherUrl: anotherAccountUrl(
        principal.vaultId,
        asked.name,
        principal.sessionId,
      ),
    },
  };
};
