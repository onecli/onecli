import { OTHER_MCP_APP } from "../mcp/apps";

/**
 * What a person reads when their organization has a chat app turned off,
 * for the API and the dashboard alike: the API refuses the connection in
 * these words, and the page that approves one says them before the person
 * answers. Pure: no database and no server code, so a client bundle may
 * import it.
 *
 * An app OneCLI does not know has no switch of its own: the one to name is
 * Other apps.
 */
export const mcpAppOffMessage = (app: { id: string; name: string }): string =>
  app.id === OTHER_MCP_APP
    ? "Your organization only lets the chat apps OneCLI knows connect. An admin can allow other apps in Settings, under MCP."
    : `Your organization does not let ${app.name} connect. An admin can turn it on in Settings, under MCP.`;
