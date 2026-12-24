/**
 * How OneCLI names itself to a server it calls: one it reads on its own
 * (`safe-fetch.ts`), and a service called for a chat app that named no
 * agent of its own (`mcp/gateway-call.ts`). Without it the server sees the
 * runtime's default name, which says nothing of who calls.
 */
export const ONECLI_USER_AGENT = "OneCLI/1.0";
