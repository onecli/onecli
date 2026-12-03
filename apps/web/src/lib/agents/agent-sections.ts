/**
 * Where the agent index (`/agents/<id>`) sends you, and the agent's home:
 * its Connections (the sidebar calls it Apps). There is no Overview section
 * (the agent's facts live on Agent settings and in the top bar's Details
 * dialog), so the index must land somewhere real.
 *
 * Old segments that merged into the agent's pages (`apps`, `secrets` into
 * Connections) are not sections: their routes are server redirects.
 */
export const DEFAULT_AGENT_SECTION = "connections";
