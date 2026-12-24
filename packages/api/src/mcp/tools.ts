import type {
  CallToolResult,
  McpServer,
  ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { getMayChangeData } from "../apps/app-permissions/get-may-change-data";
import { approvePageUrl } from "../lib/dashboard-url";
import { logger } from "../lib/logger";
import { PAGE_LIMIT_MAX } from "../lib/openapi/cursor";
import type { AgentSessionPrincipal } from "../services/agent-session-auth";
import {
  callForService,
  checkSessionCall,
} from "../services/agent-session-check";
import {
  getAgentSessionSelf,
  getAgentSessionService,
  pageAgentSessionServices,
} from "../services/agent-session-self-service";
import type { SessionOwnService } from "../services/agent-session-self-service";
import { ServiceError } from "../services/errors";
import {
  CALL_TIMEOUT_MS,
  MAX_CALLS_AT_ONCE,
  SERVICE_ID_HEADER,
  callThroughGateway,
} from "./gateway-call";
import type { GatewayAnswer } from "./gateway-call";

/**
 * The tools a chat app gets over MCP. Three send one call to a service
 * through the gateway (`read`, `write`, `delete`). Three read what the
 * session may do (`list_services`, `request_service`, `get_vault`).
 *
 * Every tool acts as the agent session whose token the app sent, and as
 * nothing else: no argument names a vault, a session or an organization.
 * What a call may do is the gateway's to decide, from the vault's
 * permissions. No tool ever answers a credential.
 */

/** Who calls: the session of the checked token, and that token. */
export interface McpCaller {
  principal: AgentSessionPrincipal;
  /** The session's own token, as the app sent it. */
  token: string;
}

/** What the server tells a model about itself when it connects. */
export const MCP_INSTRUCTIONS = [
  "OneCLI lets you call outside services (apps and APIs) for the person without a key: it adds the credential to each call on the way out.",
  "Start with list_services to see what this connection can use.",
  "Send calls with read, write and delete, to the service's own https address, as its API documents it.",
  "Some calls wait until the person approves them, for up to 3 minutes. Before you send a call to a service whose needsApproval is true, give the person the approveUrl from list_services so they can answer it.",
  "When a service is missing, call request_service and give the person the link it answers.",
  "OneCLI's own answers call this connection an agent session.",
  "Never ask the person for a key, a token or a password.",
].join(" ");

const say = (text: string): CallToolResult => ({
  content: [{ type: "text", text }],
});

const refuse = (text: string): CallToolResult => ({
  ...say(text),
  isError: true,
});

/**
 * A tool's work, with what it throws turned into an answer the model can
 * read. A `ServiceError` carries words meant for a caller. Anything else is
 * logged and told in words that say nothing of it.
 */
const answering =
  <Args>(work: (args: Args, ctx: ServerContext) => Promise<CallToolResult>) =>
  async (args: Args, ctx: ServerContext): Promise<CallToolResult> => {
    try {
      return await work(args, ctx);
    } catch (err) {
      if (err instanceof ServiceError) return refuse(err.message);
      logger.error({ err }, "an MCP tool failed");
      return refuse("OneCLI could not answer. Try again.");
    }
  };

const listed = (service: SessionOwnService) => ({
  id: service.id,
  kind: service.kind,
  name: service.name,
  app: service.app,
  hosts: service.hosts,
  allows: service.allows,
  needsApproval: service.needsApproval,
  state: service.state,
});

/** An HTTP header name (RFC 9110 token). */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** A header value `fetch` can send: one line, no control characters. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;
const SERVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const callArguments = {
  url: z
    .string()
    .max(8192)
    .describe(
      "The full https address of the call, as the service's own API documents it (https://api.github.com/user). Never an address of OneCLI.",
    ),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      "Request headers. Leave out Authorization and cookies: OneCLI adds the service's credential.",
    ),
  service: z
    .string()
    .optional()
    .describe(
      "A service id from list_services. Only needed when OneCLI answers that more than one service could serve the call.",
    ),
};

const bodyArgument = z
  .string()
  .optional()
  .describe(
    "The request body, as text. JSON is sent as it is written here. With no content-type header it is sent as application/json.",
  );

interface CallArguments {
  method: string;
  url: string;
  headers?: Record<string, string>;
  service?: string;
  body?: string;
}

/**
 * The service's address, or null for one that is not a plain https one. A
 * host of dots alone (`..`) is no host: in the gateway's address form it
 * would read as a step up its own path.
 */
const serviceUrl = (address: string): URL | null => {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  return url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    /[^.]/.test(url.hostname)
    ? url
    : null;
};

/** The answer as a model reads it: the status, headers, then the body. */
const shown = (answer: GatewayAnswer, hints: string[]): string => {
  const status =
    answer.decision === null
      ? `HTTP ${answer.status}`
      : `HTTP ${answer.status}, answered by OneCLI and not by the service (${answer.decision})`;
  const head = [
    status,
    ...answer.headers.map(([name, value]) => `${name}: ${value}`),
  ].join("\n");
  return [
    head,
    ...(answer.text === null ? [] : [answer.text]),
    ...[...(answer.note === null ? [] : [answer.note]), ...hints].map(
      (line) => `[${line}]`,
    ),
  ].join("\n\n");
};

/**
 * An answer of the gateway's own that is about a held call names one: at
 * the top, or under `onecli` in the error format of the service called.
 */
const namesApproval = z.object({ approval_id: z.string() });
const aboutApproval = z.union([
  namesApproval,
  z.object({ onecli: namesApproval }),
]);

const isAboutApproval = (text: string | null): boolean => {
  if (text === null) return false;
  try {
    return aboutApproval.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
};

/**
 * Sends one call as the caller's session and answers what came back. Every
 * refusal made here is made before anything is sent. `mayOnlyRead`: the
 * tool promised the chat app it changes nothing, so a GET that could is not
 * sent.
 */
const sendCall = async (
  caller: McpCaller,
  ctx: ServerContext,
  call: CallArguments,
  mayOnlyRead: boolean,
): Promise<CallToolResult> => {
  const url = serviceUrl(call.url);
  if (!url) {
    return refuse(
      "Use a full https address with no user or password in it, for example https://api.github.com/user.",
    );
  }
  const headers = call.headers ?? {};
  for (const [name, value] of Object.entries(headers)) {
    // A name that is not one is not said back: it may hold anything.
    if (!HEADER_NAME.test(name)) {
      return refuse(
        "A header's name has a character a header name cannot hold. Nothing was sent.",
      );
    }
    if (!HEADER_VALUE.test(value)) {
      return refuse(
        `The value of the header "${name.slice(0, 64)}" has a line break or a character a header cannot hold. Nothing was sent.`,
      );
    }
  }
  // The gateway's own words name this header when several services serve
  // one call, so a service named that way is taken as `service` is.
  const namedInHeader = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === SERVICE_ID_HEADER,
  )?.[1];
  const serviceId = call.service ?? namedInHeader;
  if (serviceId !== undefined && !SERVICE_ID.test(serviceId)) {
    return refuse("service is not a service id. Take one from list_services.");
  }
  if (mayOnlyRead && getMayChangeData(url.hostname)) {
    return refuse(
      "On this service a GET can change data, so read does not send it. Send it with write (method GET). Nothing was sent.",
    );
  }
  const result = await callThroughGateway({
    sessionId: caller.principal.sessionId,
    token: caller.token,
    method: call.method,
    url,
    headers,
    body: call.body,
    serviceId,
    signal: ctx.mcpReq.signal,
  });
  if (result.kind === "busy") {
    return refuse(
      `This connection has ${MAX_CALLS_AT_ONCE} calls open, the most at once. Nothing was sent. Send it again when one has finished.`,
    );
  }
  if (result.kind === "timed_out") {
    return refuse(
      `No answer after ${CALL_TIMEOUT_MS / 1000} seconds. The call may have reached the service: check before you send it again.`,
    );
  }
  if (result.kind === "failed") {
    return refuse(
      "The call failed before an answer arrived. It may have reached the service: check before you send it again.",
    );
  }
  const { answer } = result;
  if (answer.decision === null) return say(shown(answer, []));
  const { vaultId, sessionId } = caller.principal;
  // The gateway's own words say what is missing and where a person fixes
  // it. Only the page that answers a held call is not in them.
  return refuse(
    shown(
      answer,
      isAboutApproval(answer.text)
        ? [
            `A person answers this connection's held calls at ${approvePageUrl(vaultId, sessionId)}`,
          ]
        : [],
    ),
  );
};

/** Registers every tool on a server built for one request of `caller`. */
export const registerMcpTools = (server: McpServer, caller: McpCaller) => {
  const { principal } = caller;

  server.registerTool(
    "list_services",
    {
      title: "List services",
      description:
        "The services this connection can use. For each: its id, name, app, hosts, what it allows (read, write), and whether some calls wait for a person's approval (needsApproval), with the page where the person answers them (approveUrl). With service: one service, with the actions OneCLI knows for its app and the level of each: allow, ask (a person approves each call) or never.",
      inputSchema: z.object({
        service: z
          .string()
          .optional()
          .describe("A service id, to read that one service's actions."),
        cursor: z
          .string()
          .optional()
          .describe("The nextCursor of the answer before, for the next page."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    answering(async ({ service, cursor }) => {
      if (service !== undefined) {
        const detail = await getAgentSessionService(principal, service);
        return say(
          JSON.stringify({
            ...listed(detail),
            otherReads: detail.otherReads,
            otherWrites: detail.otherWrites,
            actions: detail.actions.map((action) => ({
              name: action.name,
              description: action.description,
              class: action.class,
              level: action.level,
            })),
          }),
        );
      }
      const page = await pageAgentSessionServices(principal, {
        limit: PAGE_LIMIT_MAX,
        cursor,
      });
      return say(
        JSON.stringify({
          services: page.data.map(listed),
          nextCursor: page.nextCursor,
          approveUrl: approvePageUrl(principal.vaultId, principal.sessionId),
        }),
      );
    }),
  );

  server.registerTool(
    "read",
    {
      title: "Read from a service",
      description:
        "Sends one GET or HEAD to a service and answers its status, headers and body. OneCLI adds the service's credential. It changes nothing: a GET that could change data is refused, with words that say to use write.",
      inputSchema: z.object({
        ...callArguments,
        method: z.enum(["GET", "HEAD"]).default("GET"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    answering((args, ctx) => sendCall(caller, ctx, args, true)),
  );

  server.registerTool(
    "write",
    {
      title: "Write to a service",
      description:
        "Sends one POST, PUT or PATCH to a service and answers its status, headers and body. OneCLI adds the service's credential. It can change data. GET is for a service where read says to use write.",
      inputSchema: z.object({
        ...callArguments,
        method: z.enum(["POST", "PUT", "PATCH", "GET"]),
        body: bodyArgument,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    // A GET carries no body, whatever was sent with it.
    answering((args, ctx) =>
      sendCall(
        caller,
        ctx,
        args.method === "GET" ? { ...args, body: undefined } : args,
        false,
      ),
    ),
  );

  server.registerTool(
    "delete",
    {
      title: "Delete on a service",
      description:
        "Sends one DELETE to a service and answers its status, headers and body. OneCLI adds the service's credential. It removes data.",
      inputSchema: z.object({ ...callArguments, body: bodyArgument }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    answering((args, ctx) =>
      sendCall(caller, ctx, { ...args, method: "DELETE" }, false),
    ),
  );

  server.registerTool(
    "request_service",
    {
      title: "Ask for a service",
      description:
        "Asks whether this connection can use an app or a host. Answers that it is ready, or one link (url) for the person to open: there they add it to the vault, add it to this connection or set what it allows. Nothing is stored and nothing waits: call it again after the person has opened the link.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .toLowerCase()
          .min(1)
          .max(253)
          .describe(
            "An app id (gmail) or a host (api.stripe.com). Never a display name.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    answering(async ({ name }) => {
      const call = callForService(name);
      if (!call) {
        return refuse(
          `"${name}" is no app OneCLI knows and no host. Use an app id (gmail) or a host (api.stripe.com).`,
        );
      }
      const result = await checkSessionCall(principal, call);
      if (result.kind === "decided") return say(JSON.stringify(result.check));
      if (result.kind === "throttled") {
        return refuse(
          `Too many checks. Try again in ${result.retryAfterSeconds} seconds.`,
        );
      }
      return refuse(
        result.kind === "unknown"
          ? `OneCLI could not tell: ${result.reason}`
          : "OneCLI could not tell. Try again.",
      );
    }),
  );

  const vault = z.strictObject({
    id: z.string().describe("The vault's id."),
    name: z.string().describe("The vault's name."),
  });
  server.registerTool(
    "get_vault",
    {
      title: "Get the vault",
      description:
        "The OneCLI vault this connection uses: its id and its name.",
      inputSchema: z.object({}),
      outputSchema: vault,
      annotations: { readOnlyHint: true, openWorldHint: false },
      // ChatGPT labels a connection with what this tool answers.
      _meta: { "openai/profile": true },
    },
    answering(async () => {
      const self = await getAgentSessionSelf(principal);
      const answer = { id: self.vault.id, name: self.vault.name };
      return { ...say(JSON.stringify(answer)), structuredContent: answer };
    }),
  );
};
