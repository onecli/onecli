import { agentGatewayFromEnv } from "./public-origins";
import type { AgentProxyScheme } from "./public-origins";

/**
 * Where an agent reaches the gateway, as the api tells it. The one place
 * that says so: every answer that gives an agent session (`oc_agent_`) its
 * proxy (POST /v2/agent-sessions, the poll of an agent session request, GET /v2/agent-sessions/me and its example
 * calls, the connect script) reads it here and decides nothing itself.
 *
 * Both halves come from the deployment's settings: ONECLI_AGENT_PROXY_SCHEME
 * (http by default) and, with https, ONECLI_AGENT_PROXY_TLS_ADDRESS, else
 * ONECLI_AGENT_PROXY_ADDRESS. A gateway that ends TLS for agents refuses an
 * agent session's token sent in plain, so on such a deployment the scheme must be
 * `https` and the address the TLS port (public-origins.ts resolves it).
 */
export interface AgentGateway {
  /** `host:port`, with no scheme. */
  address: string;
  /** The scheme of the proxy URL an agent uses. */
  scheme: AgentProxyScheme;
}

export const agentGateway = (): AgentGateway => {
  const { address, scheme } = agentGatewayFromEnv();
  return { address, scheme };
};

/** The proxy URL, with the credential named by a shell variable, never written out. */
export const agentProxyUrlFor = (
  gateway: AgentGateway,
  credentialVariable: string,
): string => `${gateway.scheme}://x:$${credentialVariable}@${gateway.address}`;
