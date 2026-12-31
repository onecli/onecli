import type {
  CallToolResult,
  McpServer,
  ServerContext,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { readThatActs } from "../apps/app-permissions/acting-reads";
import { getApp } from "../apps/registry";
import { approvePageUrl } from "../lib/dashboard-url";
import { logger } from "../lib/logger";
import { PAGE_LIMIT_MAX } from "../lib/openapi/cursor";
import { RECORD_ID_RE } from "../lib/record-id";
import type { AgentSessionPrincipal } from "../services/agent-session-auth";
import { checkSessionService } from "../services/agent-session-check";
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

/**
 * What the server tells a model about itself when it connects: only what
 * holds across the tools. How a call is sent is in each call tool's own
 * description, since OpenAI's directory reads it here as an operation that
 * no tool exposes. What a model must do comes first: OpenAI asks for it in
 * the first 512 characters.
 */
export const MCP_INSTRUCTIONS = [
  "OneCLI is a vault of connected services, with rules for each one.",
  "Start with list_services to see what this connection can use.",
  "Never ask the person for a key, a token or a password.",
  "Some calls wait until the person approves them, for up to 3 minutes. Read list_services before your first write or delete: before you send a call to a service whose needsApproval is true, give the person the approveUrl it answers.",
  "When a service is missing, call request_service and give the person the link it answers.",
  "OneCLI's own answers call this connection an agent session.",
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

/**
 * The public API reference of a service's app, from the catalog. null for a
 * key, and for an app whose reference is not in the catalog.
 */
const apiDocsOf = (app: string | null): string | null =>
  (app === null ? undefined : getApp(app)?.apiDocsUrl) ?? null;

/**
 * Which API a call tool reaches. A chat app's directory asks a tool that
 * takes an address to name the API behind it. These tools reach the API of
 * a service the person connected, so they name where it is listed and
 * where its reference is.
 */
const WHICH_API =
  "The call goes to the public API of one service from list_services (GitHub's REST API, the Gmail API, and so on), at one of the hosts listed for that service, as that API's own reference documents it. list_services answers the link to the reference as apiDocs.";

/**
 * What a call tool says about a person's approval. A fact and no
 * instruction: a directory takes no tool description that tells a model how
 * to behave. What a model should do with the page is in `MCP_INSTRUCTIONS`.
 */
const MAY_WAIT =
  "The call may wait up to 3 minutes for the person's approval, which they give on the page list_services answers as approveUrl.";

/**
 * The hints every tool states. MCP makes each one optional, and OpenAI's
 * directory refuses a tool that leaves one out.
 */
type ToolHints = Required<
  Pick<ToolAnnotations, "readOnlyHint" | "destructiveHint" | "openWorldHint">
>;

/**
 * A tool's title and hints. The title is said twice, since apps read it in
 * one place or the other: MCP's own field, and the annotations, where
 * Claude's directory looks.
 */
const titled = (title: string, hints: ToolHints) => ({
  title,
  annotations: { title, ...hints },
});

const listed = (service: SessionOwnService) => ({
  id: service.id,
  kind: service.kind,
  name: service.name,
  app: service.app,
  apiDocs: apiDocsOf(service.app),
  hosts: service.hosts,
  allows: service.allows,
  needsApproval: service.needsApproval,
  state: service.state,
});

/** An HTTP header name (RFC 9110 token). */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** A header value `fetch` can send: one line, no control characters. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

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
      "A service id from list_services. Needed when list_services shows more than one account of the same app: name shows whose each one is.",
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
  if (serviceId !== undefined && !RECORD_ID_RE.test(serviceId)) {
    return refuse("service is not a service id. Take one from list_services.");
  }
  if (mayOnlyRead && readThatActs(url.hostname, url.pathname + url.search)) {
    return refuse(
      "This GET can run code or change data, so read does not send it, and no other tool sends a GET. Nothing was sent. When the service's API takes the same call as a POST, write can send that.",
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
      ...titled("List services", {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      }),
      description:
        "The services this connection can use. For each: its id, name, app, the link to its API reference (apiDocs), hosts, what it allows (read, write), and whether some calls wait for a person's approval (needsApproval), with the page where the person answers them (approveUrl). With service: one service, with the actions OneCLI knows for its app and the level of each: allow, ask (a person approves each call) or never. An action its account was given no permission for is left out: a person has to add the permission.",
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
      ...titled("Read from a service", {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      }),
      description: `Sends one GET or HEAD to a service and answers its status, headers and body. ${WHICH_API} OneCLI adds the service's credential. It changes nothing: a GET that could change data is refused. ${MAY_WAIT}`,
      inputSchema: z.object({
        ...callArguments,
        method: z.enum(["GET", "HEAD"]).default("GET"),
      }),
    },
    answering((args, ctx) => sendCall(caller, ctx, args, true)),
  );

  server.registerTool(
    "write",
    {
      ...titled("Write to a service", {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      }),
      description: `Sends one POST, PUT or PATCH to a service and answers its status, headers and body. ${WHICH_API} OneCLI adds the service's credential. It can change data. ${MAY_WAIT}`,
      inputSchema: z.object({
        ...callArguments,
        method: z.enum(["POST", "PUT", "PATCH"]),
        body: bodyArgument,
      }),
    },
    answering((args, ctx) => sendCall(caller, ctx, args, false)),
  );

  server.registerTool(
    "delete",
    {
      ...titled("Delete on a service", {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      }),
      description: `Sends one DELETE to a service and answers its status, headers and body. ${WHICH_API} OneCLI adds the service's credential. It removes data. ${MAY_WAIT}`,
      inputSchema: z.object({ ...callArguments, body: bodyArgument }),
    },
    answering((args, ctx) =>
      sendCall(caller, ctx, { ...args, method: "DELETE" }, false),
    ),
  );

  server.registerTool(
    "request_service",
    {
      ...titled("Ask for a service", {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      }),
      description:
        "Asks whether this connection can use an app or a host. Answers that it is ready, or one link (url) for the person to open: there they add it to the vault, add it to this connection or set what it allows. Nothing is stored and nothing waits: a later call answers that it is ready once the person has used the link. Ready is about the accounts it names (accounts): for a different account of the same app, anotherUrl is the link for the person.",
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
    },
    answering(async ({ name }) => {
      const result = await checkSessionService(principal, name);
      if (!result) {
        return refuse(
          `"${name}" is no app OneCLI knows and no host. Use an app id (gmail) or a host (api.stripe.com).`,
        );
      }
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
      ...titled("Get the vault", {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      }),
      description:
        "The OneCLI vault this connection uses: its id and its name.",
      inputSchema: z.object({}),
      outputSchema: vault,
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
