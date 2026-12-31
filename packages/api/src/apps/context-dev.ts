import type { AppDefinition } from "./types";

// Context.dev (context.dev): web search, scraping, crawling, and company,
// people, and brand data for agents. One API key (`ctxt_secret_…`) is sent as
// `Authorization: Bearer` to the REST API (api.context.dev/v1), the reader and
// search shortcuts (r.context.dev, s.context.dev), and the hosted MCP server
// (mcp.context.dev/mcp). Context.dev also offers OAuth apps; this connection
// takes the key only.
export const contextDev: AppDefinition = {
  id: "context-dev",
  name: "Context.dev",
  // Base URL, Bearer auth, and key permissions. Every endpoint's parameters
  // are in the OpenAPI file below.
  apiDocsUrl: "https://docs.context.dev/authentication",
  apiSpecUrl: "https://docs.context.dev/openapi.json",
  // Context.dev's mark (from its site header), one color, so it ships with a
  // white-fill variant for dark mode.
  icon: "/icons/context-dev.svg",
  darkIcon: "/icons/context-dev-light.svg",
  description:
    "Web search, scraping, crawling, and company and people data for AI agents.",
  connectionMethod: {
    type: "api_key",
    fields: [
      {
        name: "apiKey",
        label: "API key",
        description: "Create or copy a key on the Context.dev dashboard.",
        placeholder: "ctxt_secret_...",
        secret: true,
        helpUrl: "https://www.context.dev/dashboard/api-keys",
        helpLabel: "Get your API key",
      },
    ],
    resolveMetadata: async (fields) => {
      const apiKey = fields.apiKey?.trim() ?? "";
      // GET /org/usage reads the credit balance and spends none. Bounded,
      // because the connect request awaits it.
      const res = await fetch("https://api.context.dev/v1/org/usage", {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      // 401: a missing, mistyped, or revoked key.
      if (res?.status === 401) {
        throw new Error(
          "Context.dev rejected this API key. Double-check it, or create a new one on the Context.dev dashboard.",
        );
      }
      // Anything else connects: a valid key, a restricted key without the
      // usage permission (403), a rate limit, or an outage. The response
      // carries no account identity, so the connection takes the user's label
      // (or the app's name).
      return null;
    },
  },
  labelHint: 'e.g. "personal", "work"',
};
