import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { logger } from "../lib/logger";
import { MCP_INSTRUCTIONS, registerMcpTools } from "./tools";
import type { McpCaller } from "./tools";

/**
 * The MCP server behind the endpoint. Nothing is kept between requests: a
 * fresh server is built for each one, for the session whose token it
 * carried, so any copy of the api answers any request.
 *
 * An answer is a stream that starts at once and carries a keep-alive frame
 * while a tool works, so a call the gateway holds for a person's approval
 * stays open past the idle limits of what sits in front.
 */

/** The most bytes read of one request to the endpoint. */
export const MAX_MCP_REQUEST_BYTES = 1024 * 1024;

const KEEP_ALIVE_MS = 15_000;

/**
 * The caller of the request being served. The library builds the server
 * inside its own `fetch`, so the caller reaches the factory this way.
 */
const callers = new AsyncLocalStorage<McpCaller>();

export type ServeMcp = (
  request: Request,
  caller: McpCaller,
) => Promise<Response>;

/** Serves a request of a checked caller. `version`: this api's own. */
export const mcpServing = (version: string): ServeMcp => {
  const handler = createMcpHandler(
    () => {
      const caller = callers.getStore();
      if (!caller) throw new Error("An MCP request was served with no caller.");
      const server = new McpServer(
        { name: "onecli", title: "OneCLI", version },
        { instructions: MCP_INSTRUCTIONS },
      );
      registerMcpTools(server, caller);
      return server;
    },
    {
      // Apps on the protocol of before 2026 are served the same way.
      legacy: "stateless",
      responseMode: "sse",
      keepAliveMs: KEEP_ALIVE_MS,
      maxRequestBodySize: MAX_MCP_REQUEST_BYTES,
      onerror: (error) =>
        logger.warn({ reason: error.name }, "an MCP request was refused"),
      logger: {
        warn: (...args) =>
          logger.warn({ detail: args.map(String) }, "the MCP library warned"),
      },
    },
  );
  return (request, caller) => callers.run(caller, () => handler.fetch(request));
};
