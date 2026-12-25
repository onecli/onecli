import type { AppDefinition } from "./types";

/**
 * Any remote MCP server, connected from its URL.
 *
 * One app stands for every such server: what differs between two of them
 * (the URL, the sign-in found there, the client registered with it) is on
 * the connection and its `McpServer` row, not here. The sign-in is not the
 * generic OAuth one, because its endpoints are discovered per server: it is
 * served by `routes/remote-mcp.ts`, registered ahead of the `/:provider`
 * routes. The two functions below are therefore never reached. They refuse,
 * so a route that did reach them would connect nothing.
 */
const notHere = (): never => {
  throw new Error("An MCP server signs in through /v1/apps/remote-mcp");
};

export const remoteMcp: AppDefinition = {
  id: "remote-mcp",
  name: "MCP server",
  icon: "/icons/mcp.svg",
  darkIcon: "/icons/mcp-light.svg",
  description:
    "Any remote MCP server that signs in with OAuth, connected from its URL.",
  connectionMethod: {
    type: "oauth",
    buildAuthUrl: notHere,
    exchangeCode: notHere,
  },
};
