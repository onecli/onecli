/**
 * An agent's connect link: `/w/<vault>/connections?connect=<app>`, with the
 * agent that asked (`agent_id`, `agent_name`). The gateway hands it out in
 * `app_not_connected`, and `onecli request <app>` prints it. Only these
 * three values are ever read from it or carried on.
 */

/** An app id as the registry writes it: lower case words joined by `-`. */
const APP_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The longest agent id or name carried on. Agent names stop at 64. */
const MAX_AGENT_TEXT = 128;

export interface AgentConnectRequest {
  /** An app id by its shape only: the API says whether it is an app. */
  app: string;
  /** The agent that asked: its id, so the new account is switched on for it
   *  (the API fences the id to the vault), and its name, for the words. */
  agentId: string | null;
  agentName: string | null;
}

/** Up to `MAX_AGENT_TEXT` characters of a value, never half of one. */
const clip = (value: string | null): string | null => {
  const text = value?.trim();
  return text ? Array.from(text).slice(0, MAX_AGENT_TEXT).join("") : null;
};

/** The connect a link's query asks for, or null when it asks for none. */
export const readAgentConnect = (
  params: Pick<URLSearchParams, "get">,
): AgentConnectRequest | null => {
  const app = params.get("connect");
  if (app === null || !APP_ID_RE.test(app)) return null;
  return {
    app,
    agentId: clip(params.get("agent_id")),
    agentName: clip(params.get("agent_name")),
  };
};

/** The agent's part of a request, added to `query`. */
const withAgent = (
  query: URLSearchParams,
  { agentId, agentName }: AgentConnectRequest,
): URLSearchParams => {
  if (agentId) query.set("agent_id", agentId);
  if (agentName) query.set("agent_name", agentName);
  return query;
};

/** `request` as a connect link's query, in one fixed order. */
export const agentConnectQuery = (request: AgentConnectRequest): string =>
  withAgent(new URLSearchParams({ connect: request.app }), request).toString();

/**
 * The full-page connect for the request's app (`/app-connect/<app>`), in a
 * vault and organization the API answered with. `settingsOrg`, not
 * `orgId`: `orgId` asks for an organization's connection, which no agent
 * can be switched on for. This one only says where the app's settings are.
 */
export const appConnectPath = (
  orgId: string,
  vaultId: string,
  request: AgentConnectRequest,
): string => {
  const query = withAgent(
    new URLSearchParams({ workspaceId: vaultId, settingsOrg: orgId }),
    request,
  );
  return `/app-connect/${encodeURIComponent(request.app)}?${query}`;
};
