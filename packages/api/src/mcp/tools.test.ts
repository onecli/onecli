import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvePageUrl } from "../lib/dashboard-url";
import { logger } from "../lib/logger";
import type { AgentSessionPrincipal } from "../services/agent-session-auth";
import type {
  SessionCallCheck,
  callForService,
  checkSessionCall,
} from "../services/agent-session-check";
import type {
  SessionOwnService,
  SessionOwnServiceDetail,
  getAgentSessionSelf,
  getAgentSessionService,
  pageAgentSessionServices,
} from "../services/agent-session-self-service";
import { ServiceError } from "../services/errors";
import { SERVICE_ID_HEADER } from "./gateway-call";
import type {
  GatewayAnswer,
  GatewayCall,
  GatewayCallResult,
  callThroughGateway,
} from "./gateway-call";
import { MAX_MCP_REQUEST_BYTES, mcpServing } from "./server";
import { MCP_INSTRUCTIONS } from "./tools";
import type { McpCaller } from "./tools";

const stubs = vi.hoisted(() => ({
  gateway: vi.fn<typeof callThroughGateway>(),
  callFor: vi.fn<typeof callForService>(),
  check: vi.fn<typeof checkSessionCall>(),
  page: vi.fn<typeof pageAgentSessionServices>(),
  service: vi.fn<typeof getAgentSessionService>(),
  self: vi.fn<typeof getAgentSessionSelf>(),
}));

vi.mock("./gateway-call", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-call")>()),
  callThroughGateway: stubs.gateway,
}));

vi.mock("../services/agent-session-check", () => ({
  callForService: stubs.callFor,
  checkSessionCall: stubs.check,
}));

vi.mock("../services/agent-session-self-service", () => ({
  pageAgentSessionServices: stubs.page,
  getAgentSessionService: stubs.service,
  getAgentSessionSelf: stubs.self,
}));

const APP = "https://app.onecli.test";
const VERSION = "1.2.3";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const principalOf = (name: string): AgentSessionPrincipal => ({
  sessionId: `session-${name}`,
  tokenId: `tokenid-${name}`,
  organizationId: `org-${name}`,
  vaultId: `vault-${name}`,
  expiresAt: null,
});

/** A caller. Its token is made here, shaped like no real one. */
const callerOf = (name: string): McpCaller => ({
  principal: principalOf(name),
  token: ["token", "of", name].join("-"),
});

const CALLER = callerOf("a");
const { principal: PRINCIPAL } = CALLER;
const APPROVE_URL = `${APP}/approve/vault-a/session-a`;

const serve = mcpServing(VERSION);

/** One JSON-RPC request to the server, as `caller`. */
const post = (method: string, params: unknown, caller = CALLER) =>
  serve(
    new Request("https://mcp.onecli.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    caller,
  );

/** The last JSON-RPC message of an answer, sent as a stream or as JSON. */
const lastMessage = (body: string): Record<string, unknown> => {
  const data = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  const parsed: unknown = JSON.parse(data.at(-1) ?? body);
  if (!isRecord(parsed)) throw new Error(`not a JSON-RPC message: ${body}`);
  return parsed;
};

const result = async (
  method: string,
  params: unknown,
  caller = CALLER,
): Promise<Record<string, unknown>> => {
  const res = await post(method, params, caller);
  expect(res.status).toBe(200);
  const message = lastMessage(await res.text());
  if (!isRecord(message.result)) {
    throw new Error(`no result: ${JSON.stringify(message)}`);
  }
  return message.result;
};

/** A tool's answer: the text a model reads, and whether it is an error. */
const tool = async (
  name: string,
  args: Record<string, unknown> = {},
  caller = CALLER,
) => {
  const answer = await result("tools/call", { name, arguments: args }, caller);
  const content = Array.isArray(answer.content) ? answer.content : [];
  return {
    text: content
      .map((part: unknown) =>
        isRecord(part) && typeof part.text === "string" ? part.text : "",
      )
      .join(""),
    isError: answer.isError === true,
    structured: answer.structuredContent,
  };
};

/** The JSON a tool answered as its text. */
const jsonOf = (text: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error(`not an object: ${text}`);
  return parsed;
};

/** The tools the server lists, by name. */
const listedTools = async () => {
  const { tools } = await result("tools/list", {});
  if (!Array.isArray(tools)) throw new Error("no tools were listed");
  return new Map(
    tools.filter(isRecord).map((listed) => [String(listed.name), listed]),
  );
};

/** What a tool's input takes: its arguments, and the ones it must have. */
const inputOf = (listed: Record<string, unknown> | undefined) => {
  const schema = listed?.inputSchema;
  if (!isRecord(schema)) throw new Error("the tool has no input schema");
  const properties = isRecord(schema.properties) ? schema.properties : {};
  return {
    names: Object.keys(properties).sort(),
    required: Array.isArray(schema.required) ? [...schema.required].sort() : [],
    properties,
  };
};

const answered = (changes: Partial<GatewayAnswer> = {}): GatewayCallResult => ({
  kind: "answered",
  answer: {
    status: 200,
    decision: null,
    headers: [["content-type", "application/json"]],
    text: '{"login":"octocat"}',
    note: null,
    ...changes,
  },
});

/** The one call that went to the gateway. */
const sentCall = (): GatewayCall => {
  expect(stubs.gateway).toHaveBeenCalledTimes(1);
  const call = stubs.gateway.mock.calls[0]?.[0];
  if (!call) throw new Error("nothing went to the gateway");
  return call;
};

const service = (
  changes: Partial<SessionOwnService> = {},
): SessionOwnService => ({
  id: "svc-github",
  kind: "app",
  name: "GitHub",
  app: "github",
  hosts: ["api.github.com"],
  allows: ["read", "write"],
  needsApproval: true,
  state: "working",
  example:
    'curl --proxy "https://x:$ONECLI_AGENT_TOKEN@gw" https://api.github.com/',
  createdAt: new Date("2026-12-01T10:00:00Z"),
  ...changes,
});

const LISTED_KEYS = [
  "allows",
  "app",
  "hosts",
  "id",
  "kind",
  "name",
  "needsApproval",
  "state",
];

const check = (changes: Partial<SessionCallCheck> = {}): SessionCallCheck => ({
  decision: "allowed",
  service: { id: "svc-gmail" },
  rule: null,
  reason: "The call would go out.",
  code: null,
  url: null,
  app: { id: "gmail", name: "Gmail" },
  approveUrl: null,
  ...changes,
});

let logged = vi.spyOn(logger, "error");

beforeEach(() => {
  vi.stubEnv("APP_URL", APP);
  logged = vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  stubs.gateway.mockReset().mockResolvedValue(answered());
  stubs.callFor.mockReset();
  stubs.check.mockReset();
  stubs.page.mockReset();
  stubs.service.mockReset();
  stubs.self.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("connecting", () => {
  it("names the server, this api's version, and says how to use it", async () => {
    const answer = await result("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "a chat app", version: "1" },
    });
    expect(answer.serverInfo).toEqual({
      name: "onecli",
      title: "OneCLI",
      version: VERSION,
    });
    expect(answer.instructions).toBe(MCP_INSTRUCTIONS);
    expect(answer.capabilities).toMatchObject({ tools: {} });
  });

  it("tells a model to start with the list, and never to ask for a key", () => {
    expect(MCP_INSTRUCTIONS).toContain("Start with list_services");
    expect(MCP_INSTRUCTIONS).toContain("request_service");
    expect(MCP_INSTRUCTIONS).toContain(
      "Never ask the person for a key, a token or a password.",
    );
  });

  it("says what the gateway's answers call the connection", () => {
    // A refusal of the gateway's is shown as it is written, and it says
    // "agent session" where the tools say "connection".
    expect(MCP_INSTRUCTIONS).toContain(
      "OneCLI's own answers call this connection an agent session.",
    );
  });
});

describe("the tools a chat app is told", () => {
  it("are exactly six", async () => {
    expect([...(await listedTools()).keys()].sort()).toEqual([
      "delete",
      "get_vault",
      "list_services",
      "read",
      "request_service",
      "write",
    ]);
  });

  // What a chat app reads to run a tool without asking the person.
  it.each([
    ["list_services", { readOnlyHint: true, openWorldHint: false }],
    ["request_service", { readOnlyHint: true, openWorldHint: false }],
    ["get_vault", { readOnlyHint: true, openWorldHint: false }],
    ["read", { readOnlyHint: true, openWorldHint: true }],
    [
      "write",
      { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    ],
    [
      "delete",
      { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    ],
  ])("%s says what it may do", async (name, annotations) => {
    expect((await listedTools()).get(name)?.annotations).toEqual(annotations);
  });

  it("read takes an address, headers, a service and GET or HEAD, and no body", async () => {
    const input = inputOf((await listedTools()).get("read"));
    expect(input.names).toEqual(["headers", "method", "service", "url"]);
    expect(input.required).toEqual(["url"]);
    expect(input.properties.method).toMatchObject({
      enum: ["GET", "HEAD"],
      default: "GET",
    });
  });

  it("write takes a body too, and must be told its method", async () => {
    const input = inputOf((await listedTools()).get("write"));
    expect(input.names).toEqual([
      "body",
      "headers",
      "method",
      "service",
      "url",
    ]);
    expect(input.required).toEqual(["method", "url"]);
    expect(input.properties.method).toMatchObject({
      enum: ["POST", "PUT", "PATCH", "GET"],
    });
  });

  it("delete takes no method", async () => {
    const input = inputOf((await listedTools()).get("delete"));
    expect(input.names).toEqual(["body", "headers", "service", "url"]);
    expect(input.required).toEqual(["url"]);
  });

  it("list_services takes a service and a cursor, and needs neither", async () => {
    const input = inputOf((await listedTools()).get("list_services"));
    expect(input.names).toEqual(["cursor", "service"]);
    expect(input.required).toEqual([]);
  });

  it("request_service takes a name", async () => {
    const input = inputOf((await listedTools()).get("request_service"));
    expect(input.names).toEqual(["name"]);
    expect(input.required).toEqual(["name"]);
  });

  it("no tool takes a vault, a session or an organization", async () => {
    for (const listed of (await listedTools()).values()) {
      for (const name of inputOf(listed).names) {
        expect(name).not.toMatch(/vault|session|organi[sz]ation|token/i);
      }
    }
  });

  it("get_vault takes nothing, says what it answers, and is the tool ChatGPT labels a connection with", async () => {
    const listed = (await listedTools()).get("get_vault");
    expect(inputOf(listed).names).toEqual([]);
    expect(listed?.outputSchema).toMatchObject({
      type: "object",
      properties: { id: { type: "string" }, name: { type: "string" } },
      required: ["id", "name"],
      additionalProperties: false,
    });
    expect(listed?._meta).toEqual({ "openai/profile": true });
  });
});

describe("a call refused before anything is sent", () => {
  const ADDRESS_REFUSAL =
    "Use a full https address with no user or password in it, for example https://api.github.com/user.";

  it.each([
    ["plain http", "http://api.github.com/user"],
    ["another scheme", "ftp://api.github.com/user"],
    ["a path alone", "/user"],
    ["a host alone", "api.github.com/user"],
    ["no address", ""],
    ["a user in it", "https://user@api.example.com/user"],
    ["a user and a password in it", "https://user:pass@api.example.com/"],
    ["a password alone in it", "https://:pass@api.example.com/"],
    // Read as a step up the gateway's own path, were it sent.
    ["a host of dots alone", "https://../internal/check"],
    ["that host written encoded", "https://%2e%2e/internal/check"],
    ["a host of one dot", "https://./user"],
  ])("an address that is %s", async (_name, url) => {
    for (const [name, args] of [
      ["read", {}],
      ["write", { method: "POST" }],
      ["delete", {}],
    ] as const) {
      expect(await tool(name, { url, ...args })).toMatchObject({
        isError: true,
        text: ADDRESS_REFUSAL,
      });
    }
    expect(stubs.gateway).not.toHaveBeenCalled();
  });

  it.each([
    ["a newline in its name", "x-a\nx-b"],
    ["a carriage return in its name", "x-a\r"],
    ["a space in its name", "x a"],
    ["a colon in its name", "x-a:"],
    ["a control character in its name", "x-\u0000a"],
    ["no name", ""],
  ])("a header with %s, which is not said back", async (_name, header) => {
    const answer = await tool("read", {
      url: "https://api.github.com/user",
      headers: { accept: "text/plain", [header]: "1" },
    });
    expect(answer).toMatchObject({
      isError: true,
      text: "A header's name has a character a header name cannot hold. Nothing was sent.",
    });
    expect(stubs.gateway).not.toHaveBeenCalled();
  });

  it.each([
    ["a newline in its value", "1\nx-b: 2"],
    ["a carriage return and a newline in its value", "1\r\nhost: b"],
    ["a null in its value", "1\u00002"],
    ["a delete character in its value", "1\u007f"],
    ["a character past Latin-1 in its value", "caf\u20ac"],
  ])("a header with %s", async (_name, value) => {
    const answer = await tool("read", {
      url: "https://api.github.com/user",
      headers: { accept: "text/plain", "x-a": value },
    });
    expect(answer).toMatchObject({
      isError: true,
      text: 'The value of the header "x-a" has a line break or a character a header cannot hold. Nothing was sent.',
    });
    expect(stubs.gateway).not.toHaveBeenCalled();
  });

  it("names at most 64 characters of a header whose value it refuses", async () => {
    const answer = await tool("write", {
      method: "POST",
      url: "https://api.github.com/user",
      headers: { ["n".repeat(200)]: "1\n2" },
    });
    expect(answer.text).toBe(
      `The value of the header "${"n".repeat(64)}" has a line break or a character a header cannot hold. Nothing was sent.`,
    );
    expect(stubs.gateway).not.toHaveBeenCalled();
  });

  it.each([
    ["a space in it", "svc 1"],
    ["a slash in it", "svc/1"],
    ["a newline in it", "svc\n1"],
    ["65 characters", "s".repeat(65)],
    ["nothing in it", ""],
  ])("a service id with %s", async (_name, id) => {
    expect(
      await tool("read", { url: "https://api.github.com/user", service: id }),
    ).toMatchObject({
      isError: true,
      text: "service is not a service id. Take one from list_services.",
    });
    expect(stubs.gateway).not.toHaveBeenCalled();
  });

  it("a service id of the wrong shape written as the gateway's own header", async () => {
    expect(
      await tool("delete", {
        url: "https://api.github.com/user",
        headers: { "X-OneCLI-Service-Id": "svc 1" },
      }),
    ).toMatchObject({
      isError: true,
      text: "service is not a service id. Take one from list_services.",
    });
    expect(stubs.gateway).not.toHaveBeenCalled();
  });

  // The host alone decides, with or without a port: a key a person typed
  // for it is refused as the app's own credential is.
  it.each([
    [
      "AWS",
      "https://ec2.us-east-1.amazonaws.com:443/?Action=TerminateInstances",
    ],
    [
      "Salesforce",
      "https://acme.my.salesforce.com/services/data/v62.0/tooling/executeAnonymous?anonymousBody=x",
    ],
  ])(
    "a GET through read on a host where a GET can change data (%s), with words that name write",
    async (_app, url) => {
      const answer = await tool("read", { url, service: "svc-key" });
      expect(answer).toMatchObject({
        isError: true,
        text: "On this service a GET can change data, so read does not send it. Send it with write (method GET). Nothing was sent.",
      });
      expect(stubs.gateway).not.toHaveBeenCalled();
    },
  );

  it("a HEAD through read on such a host", async () => {
    expect(
      await tool("read", { method: "HEAD", url: "https://s3.amazonaws.com/" }),
    ).toMatchObject({ isError: true });
    expect(stubs.gateway).not.toHaveBeenCalled();
  });

  it.each([
    ["read", "a POST", { url: "https://api.github.com/user", method: "POST" }],
    [
      "read",
      "a DELETE",
      { url: "https://api.github.com/user", method: "DELETE" },
    ],
    ["read", "no address", { method: "GET" }],
    ["write", "no method", { url: "https://api.github.com/user" }],
    [
      "write",
      "a DELETE",
      { url: "https://api.github.com/user", method: "DELETE" },
    ],
    ["write", "a HEAD", { url: "https://api.github.com/user", method: "HEAD" }],
    [
      "delete",
      "an address over 8192 characters",
      { url: `https://api.github.com/${"x".repeat(8192)}` },
    ],
    [
      "read",
      "a header value that is no text",
      { url: "https://api.github.com/user", headers: { a: 1 } },
    ],
  ])("%s with %s", async (name, _what, args) => {
    const answer = await tool(name, args);
    expect(answer.isError).toBe(true);
    expect(stubs.gateway).not.toHaveBeenCalled();
  });
});

describe("what reaches the gateway", () => {
  it("read sends a GET as this caller's session, with this caller's token", async () => {
    await tool("read", {
      url: "https://api.github.com:8443/repos/a/b?page=2",
      headers: { Accept: "application/vnd.github+json" },
      service: "svc-github",
    });
    const call = sentCall();
    expect(call).toMatchObject({
      sessionId: PRINCIPAL.sessionId,
      token: CALLER.token,
      method: "GET",
      headers: { Accept: "application/vnd.github+json" },
      serviceId: "svc-github",
    });
    expect(call.url.href).toBe("https://api.github.com:8443/repos/a/b?page=2");
    expect(call.body).toBeUndefined();
  });

  it("hands the call the signal of the caller's hang-up, still open while it is sent", async () => {
    const hungUp: boolean[] = [];
    stubs.gateway.mockImplementation(async (call) => {
      hungUp.push(call.signal.aborted);
      return answered();
    });
    await tool("read", { url: "https://api.github.com/user" });
    expect(hungUp).toEqual([false]);
  });

  it("read sends a HEAD", async () => {
    await tool("read", { method: "HEAD", url: "https://api.github.com/user" });
    expect(sentCall().method).toBe("HEAD");
  });

  it("read sends no body, whatever came with it", async () => {
    await tool("read", { url: "https://api.github.com/user", body: "{}" });
    expect(sentCall().body).toBeUndefined();
  });

  it("a call with no headers and no service sends none", async () => {
    await tool("read", { url: "https://api.github.com/user" });
    const call = sentCall();
    expect(call.headers).toEqual({});
    expect(call.serviceId).toBeUndefined();
  });

  it.each(["POST", "PUT", "PATCH"])(
    "write sends a %s with its body",
    async (method) => {
      await tool("write", {
        method,
        url: "https://api.github.com/repos/a/b/issues",
        body: '{"title":"x"}',
        headers: { "content-type": "application/json" },
      });
      expect(sentCall()).toMatchObject({
        method,
        body: '{"title":"x"}',
        headers: { "content-type": "application/json" },
        token: CALLER.token,
        sessionId: PRINCIPAL.sessionId,
      });
    },
  );

  it("write sends a GET with no body, whatever came with it", async () => {
    await tool("write", {
      method: "GET",
      url: "https://ec2.amazonaws.com/?Action=RunInstances",
      body: "dropped",
    });
    const call = sentCall();
    expect(call.method).toBe("GET");
    expect(call.body).toBeUndefined();
  });

  it("write and delete send to a host where a GET can change data", async () => {
    await tool("write", { method: "GET", url: "https://ec2.amazonaws.com/" });
    await tool("delete", { url: "https://ec2.amazonaws.com/x" });
    expect(stubs.gateway).toHaveBeenCalledTimes(2);
  });

  it("delete sends a DELETE, with a body when one is given", async () => {
    await tool("delete", {
      url: "https://api.github.com/repos/a/b",
      body: '{"why":"old"}',
    });
    expect(sentCall()).toMatchObject({
      method: "DELETE",
      body: '{"why":"old"}',
      token: CALLER.token,
    });
  });

  it("delete does not take a method of the caller's", async () => {
    await tool("delete", {
      url: "https://api.github.com/repos/a/b",
      method: "POST",
    });
    expect(sentCall().method).toBe("DELETE");
  });

  it("takes the service from the gateway's own header when no argument names one", async () => {
    await tool("read", {
      url: "https://api.github.com/user",
      headers: { "X-OneCLI-Service-Id": "svc-2" },
    });
    expect(sentCall().serviceId).toBe("svc-2");
  });

  it("the service argument wins over the header", async () => {
    await tool("read", {
      url: "https://api.github.com/user",
      service: "svc-1",
      headers: { [SERVICE_ID_HEADER]: "svc-2" },
    });
    expect(sentCall().serviceId).toBe("svc-1");
  });

  it("takes a header value of Latin-1 and tabs", async () => {
    await tool("read", {
      url: "https://api.github.com/user",
      headers: { "x-note": "caf\u00e9\tau lait" },
    });
    expect(sentCall().headers).toEqual({ "x-note": "caf\u00e9\tau lait" });
  });
});

describe("an answered call", () => {
  it("shows the service's status, headers and body, and is no error", async () => {
    stubs.gateway.mockResolvedValue(
      answered({
        status: 404,
        headers: [
          ["content-type", "application/json"],
          ["x-ratelimit-remaining", "59"],
        ],
        text: '{"message":"Not Found"}',
      }),
    );
    expect(
      await tool("read", { url: "https://api.github.com/nope" }),
    ).toMatchObject({
      isError: false,
      text: 'HTTP 404\ncontent-type: application/json\nx-ratelimit-remaining: 59\n\n{"message":"Not Found"}',
    });
  });

  it("shows the status alone for an answer with no headers and no body", async () => {
    stubs.gateway.mockResolvedValue(
      answered({ status: 204, headers: [], text: null }),
    );
    expect(
      await tool("delete", { url: "https://api.github.com/repos/a/b" }),
    ).toMatchObject({ isError: false, text: "HTTP 204" });
  });

  it("shows the note about the body after it", async () => {
    stubs.gateway.mockResolvedValue(
      answered({
        headers: [],
        text: "aaa",
        note: "The body was cut: the first 3 bytes of 9 are shown. Ask the service for less.",
      }),
    );
    expect((await tool("read", { url: "https://a.example.com/" })).text).toBe(
      "HTTP 200\n\naaa\n\n[The body was cut: the first 3 bytes of 9 are shown. Ask the service for less.]",
    );
  });

  it("shows the note alone for a body that is not text", async () => {
    stubs.gateway.mockResolvedValue(
      answered({
        headers: [["content-type", "image/png"]],
        text: null,
        note: "The body is not text (image/png) and is not shown.",
      }),
    );
    expect((await tool("read", { url: "https://a.example.com/" })).text).toBe(
      "HTTP 200\ncontent-type: image/png\n\n[The body is not text (image/png) and is not shown.]",
    );
  });

  it("is no error and names no approve page when the service's own body names an approval", async () => {
    stubs.gateway.mockResolvedValue(
      answered({ text: '{"approval_id":"theirs"}' }),
    );
    const answer = await tool("read", { url: "https://a.example.com/" });
    expect(answer.isError).toBe(false);
    expect(answer.text).not.toContain(APPROVE_URL);
  });
});

describe("a call OneCLI answered itself", () => {
  it("is a tool error in the gateway's own words", async () => {
    stubs.gateway.mockResolvedValue(
      answered({
        status: 403,
        decision: "blocked",
        text: '{"error":"permission_never","message":"The vault never allows this."}',
      }),
    );
    expect(
      await tool("write", { method: "POST", url: "https://a.example.com/" }),
    ).toEqual({
      isError: true,
      structured: undefined,
      text: 'HTTP 403, answered by OneCLI and not by the service (blocked)\ncontent-type: application/json\n\n{"error":"permission_never","message":"The vault never allows this."}',
    });
  });

  it("shows a refusal for a credential the session lacks as the gateway wrote it", async () => {
    // The gateway's words name what is missing and the page that fixes it,
    // so nothing is added to them.
    const text =
      '{"error":"not_in_session","url":"https://app.example.com/v/v1?session=s1"}';
    stubs.gateway.mockResolvedValue(
      answered({ status: 403, decision: "no_credential", headers: [], text }),
    );
    expect(await tool("read", { url: "https://a.example.com/" })).toMatchObject(
      {
        isError: true,
        text: `HTTP 403, answered by OneCLI and not by the service (no_credential)\n\n${text}`,
      },
    );
  });

  it("names the approve page of this session when the answer is about a held call", async () => {
    stubs.gateway.mockResolvedValue(
      answered({
        status: 403,
        decision: "approval_denied",
        headers: [],
        text: '{"error":"approval_denied","approval_id":"apr-1"}',
      }),
    );
    const answer = await tool("delete", { url: "https://a.example.com/x" });
    expect(answer.isError).toBe(true);
    expect(answer.text).toBe(
      `HTTP 403, answered by OneCLI and not by the service (approval_denied)\n\n{"error":"approval_denied","approval_id":"apr-1"}\n\n[A person answers this connection's held calls at ${APPROVE_URL}]`,
    );
    expect(APPROVE_URL).toBe(
      approvePageUrl(PRINCIPAL.vaultId, PRINCIPAL.sessionId),
    );
  });

  it("names the approve page when the answer is in the error format of the service called", async () => {
    stubs.gateway.mockResolvedValue(
      answered({
        // Slack's errors come with a 200.
        status: 200,
        decision: "blocked",
        text: '{"ok":false,"error":"manual_approval_denied","onecli":{"error":"manual_approval_denied","approval_id":"apr-1"}}',
      }),
    );
    const answer = await tool("write", {
      method: "POST",
      url: "https://slack.com/api/chat.postMessage",
    });
    expect(answer.isError).toBe(true);
    expect(answer.text).toContain(
      `[A person answers this connection's held calls at ${APPROVE_URL}]`,
    );
  });

  it.each([
    ["a body that is not JSON", "approval_id: apr-1"],
    ["an approval id that is no string", '{"approval_id":7}'],
    ["a list", '[{"approval_id":"apr-1"}]'],
    ["no body", null],
  ])("names no approve page for %s", async (_name, text) => {
    stubs.gateway.mockResolvedValue(
      answered({ status: 403, decision: "blocked", text }),
    );
    const answer = await tool("read", { url: "https://a.example.com/" });
    expect(answer.isError).toBe(true);
    expect(answer.text).not.toContain("/approve/");
  });

  it("shows the note and the approve page together, each in its own brackets", async () => {
    stubs.gateway.mockResolvedValue(
      answered({
        status: 403,
        decision: "blocked",
        headers: [],
        text: '{"approval_id":"apr-1"}',
        note: "The body was cut.",
      }),
    );
    expect((await tool("read", { url: "https://a.example.com/" })).text).toBe(
      [
        "HTTP 403, answered by OneCLI and not by the service (blocked)",
        '{"approval_id":"apr-1"}',
        "[The body was cut.]",
        `[A person answers this connection's held calls at ${APPROVE_URL}]`,
      ].join("\n\n"),
    );
  });
});

describe("a call with no answer", () => {
  it.each([
    [
      "busy",
      "This connection has 8 calls open, the most at once. Nothing was sent. Send it again when one has finished.",
    ],
    [
      "timed_out",
      "No answer after 190 seconds. The call may have reached the service: check before you send it again.",
    ],
    [
      "failed",
      "The call failed before an answer arrived. It may have reached the service: check before you send it again.",
    ],
  ] as const)(
    "%s is a tool error with its own sentence",
    async (kind, text) => {
      stubs.gateway.mockResolvedValue({ kind });
      expect(
        await tool("write", { method: "PUT", url: "https://a.example.com/" }),
      ).toMatchObject({ isError: true, text });
    },
  );
});

describe("list_services", () => {
  it("answers a page of the session's services, the next cursor and the approve page", async () => {
    stubs.page.mockResolvedValue({
      data: [
        service(),
        service({
          id: "svc-key",
          kind: "api_key",
          name: "Stripe",
          app: null,
          hosts: ["api.stripe.com"],
          allows: [],
          needsApproval: false,
          state: "needs_reconnecting",
        }),
      ],
      nextCursor: "cursor-2",
    });
    const answer = await tool("list_services");
    expect(answer.isError).toBe(false);
    expect(jsonOf(answer.text)).toEqual({
      services: [
        {
          id: "svc-github",
          kind: "app",
          name: "GitHub",
          app: "github",
          hosts: ["api.github.com"],
          allows: ["read", "write"],
          needsApproval: true,
          state: "working",
        },
        {
          id: "svc-key",
          kind: "api_key",
          name: "Stripe",
          app: null,
          hosts: ["api.stripe.com"],
          allows: [],
          needsApproval: false,
          state: "needs_reconnecting",
        },
      ],
      nextCursor: "cursor-2",
      approveUrl: APPROVE_URL,
    });
    expect(stubs.page).toHaveBeenCalledWith(PRINCIPAL, {
      limit: 100,
      cursor: undefined,
    });
    expect(stubs.service).not.toHaveBeenCalled();
  });

  it("passes the cursor on, and answers null after the last page", async () => {
    stubs.page.mockResolvedValue({ data: [], nextCursor: null });
    const answer = await tool("list_services", { cursor: "cursor-2" });
    expect(jsonOf(answer.text)).toEqual({
      services: [],
      nextCursor: null,
      approveUrl: APPROVE_URL,
    });
    expect(stubs.page).toHaveBeenCalledWith(PRINCIPAL, {
      limit: 100,
      cursor: "cursor-2",
    });
  });

  it("never shows the proxy example or when a service was made", async () => {
    stubs.page.mockResolvedValue({ data: [service()], nextCursor: null });
    const { text } = await tool("list_services");
    const { services } = jsonOf(text);
    if (!Array.isArray(services) || !isRecord(services[0])) {
      throw new Error("no service was listed");
    }
    expect(Object.keys(services[0]).sort()).toEqual(LISTED_KEYS);
    expect(text).not.toContain("ONECLI_AGENT_TOKEN");
  });

  it("with a service, answers that one with its actions by name and level, and never where an action is called", async () => {
    const detail: SessionOwnServiceDetail = {
      ...service(),
      otherReads: "allow",
      otherWrites: "ask",
      actions: [
        {
          tool: "issues_create",
          name: "Create an issue",
          description: "Opens an issue in a repository.",
          class: "write",
          level: "ask",
        },
        {
          tool: "repos_delete",
          name: "Delete a repository",
          description: "",
          class: "write",
          level: "never",
        },
        {
          tool: "issues_list",
          name: "List issues",
          description: "Lists a repository's issues.",
          class: "read",
          level: null,
        },
      ],
    };
    stubs.service.mockResolvedValue(detail);
    const answer = await tool("list_services", { service: "svc-github" });
    expect(answer.isError).toBe(false);
    expect(stubs.service).toHaveBeenCalledWith(PRINCIPAL, "svc-github");
    expect(stubs.page).not.toHaveBeenCalled();

    const shown = jsonOf(answer.text);
    expect(Object.keys(shown).sort()).toEqual(
      [...LISTED_KEYS, "actions", "otherReads", "otherWrites"].sort(),
    );
    expect(shown).toMatchObject({
      id: "svc-github",
      otherReads: "allow",
      otherWrites: "ask",
    });
    expect(shown.actions).toEqual([
      {
        name: "Create an issue",
        description: "Opens an issue in a repository.",
        class: "write",
        level: "ask",
      },
      {
        name: "Delete a repository",
        description: "",
        class: "write",
        level: "never",
      },
      {
        name: "List issues",
        description: "Lists a repository's issues.",
        class: "read",
        level: null,
      },
    ]);
    // An action is a name and a level. Never a method, a host or a path.
    const { actions } = shown;
    if (!Array.isArray(actions)) throw new Error("no actions were answered");
    for (const action of actions.filter(isRecord)) {
      expect(Object.keys(action).sort()).toEqual([
        "class",
        "description",
        "level",
        "name",
      ]);
    }
  });

  it("with a service the session was not given, says so", async () => {
    stubs.service.mockRejectedValue(
      new ServiceError("NOT_FOUND", "This session has no such service."),
    );
    expect(await tool("list_services", { service: "svc-other" })).toMatchObject(
      {
        isError: true,
        text: "This session has no such service.",
      },
    );
  });
});

describe("request_service", () => {
  const CALL = {
    method: "GET",
    url: "https://gmail.googleapis.com/gmail/v1/x",
  };

  it("answers that a service is ready", async () => {
    stubs.callFor.mockReturnValue(CALL);
    stubs.check.mockResolvedValue({ kind: "decided", check: check() });
    const answer = await tool("request_service", { name: "gmail" });
    expect(answer.isError).toBe(false);
    expect(jsonOf(answer.text)).toEqual(check());
    expect(stubs.callFor).toHaveBeenCalledWith("gmail");
    expect(stubs.check).toHaveBeenCalledWith(PRINCIPAL, CALL);
  });

  it("answers the link for the person when it is not ready", async () => {
    const notReady = check({
      decision: "no_service",
      service: null,
      reason: "This connection cannot use Gmail yet.",
      code: "not_in_session",
      url: `${APP}/v/vault-a?add=gmail`,
    });
    stubs.callFor.mockReturnValue(CALL);
    stubs.check.mockResolvedValue({ kind: "decided", check: notReady });
    const answer = await tool("request_service", { name: "gmail" });
    expect(answer.isError).toBe(false);
    expect(jsonOf(answer.text)).toMatchObject({
      decision: "no_service",
      url: `${APP}/v/vault-a?add=gmail`,
    });
  });

  it("reads the name with no spaces around it and in lower case", async () => {
    stubs.callFor.mockReturnValue(CALL);
    stubs.check.mockResolvedValue({ kind: "decided", check: check() });
    await tool("request_service", { name: "  API.Stripe.COM " });
    expect(stubs.callFor).toHaveBeenCalledWith("api.stripe.com");
  });

  it("refuses a name that is no app and no host, and asks the gateway nothing", async () => {
    stubs.callFor.mockReturnValue(null);
    expect(await tool("request_service", { name: "My Mail" })).toMatchObject({
      isError: true,
      text: '"my mail" is no app OneCLI knows and no host. Use an app id (gmail) or a host (api.stripe.com).',
    });
    expect(stubs.check).not.toHaveBeenCalled();
  });

  it.each([
    ["no name", {}],
    ["an empty name", { name: "   " }],
    ["a name of 254 characters", { name: "a".repeat(254) }],
  ])("refuses %s before anything is looked up", async (_name, args) => {
    expect((await tool("request_service", args)).isError).toBe(true);
    expect(stubs.callFor).not.toHaveBeenCalled();
    expect(stubs.check).not.toHaveBeenCalled();
  });

  it("says when to try again after too many checks", async () => {
    stubs.callFor.mockReturnValue(CALL);
    stubs.check.mockResolvedValue({ kind: "throttled", retryAfterSeconds: 42 });
    expect(await tool("request_service", { name: "gmail" })).toMatchObject({
      isError: true,
      text: "Too many checks. Try again in 42 seconds.",
    });
  });

  it("says why when the gateway could not tell", async () => {
    stubs.callFor.mockReturnValue(CALL);
    stubs.check.mockResolvedValue({
      kind: "unknown",
      reason: "The gateway could not be asked.",
    });
    expect(await tool("request_service", { name: "gmail" })).toMatchObject({
      isError: true,
      text: "OneCLI could not tell: The gateway could not be asked.",
    });
  });

  it("says to try again when the check took the call for no address", async () => {
    stubs.callFor.mockReturnValue(CALL);
    stubs.check.mockResolvedValue({ kind: "invalid" });
    expect(await tool("request_service", { name: "gmail" })).toMatchObject({
      isError: true,
      text: "OneCLI could not tell. Try again.",
    });
  });
});

describe("get_vault", () => {
  it("answers the vault's id and name, and nothing else of the session", async () => {
    stubs.self.mockResolvedValue({
      id: PRINCIPAL.sessionId,
      name: "Claude",
      vault: { id: PRINCIPAL.vaultId, name: "Work" },
      expiresAt: new Date("2027-01-01T00:00:00Z"),
      gateway: { scheme: "https", address: "gateway.onecli.test" },
    });
    const answer = await tool("get_vault");
    expect(answer.isError).toBe(false);
    expect(answer.structured).toStrictEqual({
      id: PRINCIPAL.vaultId,
      name: "Work",
    });
    expect(jsonOf(answer.text)).toStrictEqual({
      id: PRINCIPAL.vaultId,
      name: "Work",
    });
    expect(stubs.self).toHaveBeenCalledWith(PRINCIPAL);
  });

  it("says the session is gone when it is", async () => {
    stubs.self.mockRejectedValue(
      new ServiceError("NOT_FOUND", "This agent session is gone."),
    );
    expect(await tool("get_vault")).toMatchObject({
      isError: true,
      text: "This agent session is gone.",
    });
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("a tool that breaks", () => {
  const SECRET_DETAIL = "connect ECONNREFUSED 10.0.0.5:5432 as example_user";

  it("answers a service's own refusal in its words, and logs nothing", async () => {
    stubs.page.mockRejectedValue(
      new ServiceError("BAD_REQUEST", "The cursor is not one of this list."),
    );
    expect(await tool("list_services", { cursor: "another" })).toMatchObject({
      isError: true,
      text: "The cursor is not one of this list.",
    });
    expect(logged).not.toHaveBeenCalled();
  });

  it.each([
    ["list_services", {}, () => stubs.page],
    ["list_services", { service: "svc-1" }, () => stubs.service],
    ["get_vault", {}, () => stubs.self],
    ["read", { url: "https://a.example.com/" }, () => stubs.gateway],
    [
      "write",
      { method: "POST", url: "https://a.example.com/" },
      () => stubs.gateway,
    ],
    ["delete", { url: "https://a.example.com/" }, () => stubs.gateway],
  ] as const)(
    "%s %j answers a general sentence for any other error, never its text, and logs it",
    async (name, args, broken) => {
      const error = new Error(SECRET_DETAIL);
      broken().mockRejectedValue(error);
      const answer = await tool(name, args);
      expect(answer).toMatchObject({
        isError: true,
        text: "OneCLI could not answer. Try again.",
      });
      expect(logged).toHaveBeenCalledWith({ err: error }, "an MCP tool failed");
    },
  );

  it("request_service answers the same when the check breaks", async () => {
    stubs.callFor.mockReturnValue({ method: "GET", url: "https://a.test/" });
    stubs.check.mockRejectedValue(new Error(SECRET_DETAIL));
    const answer = await tool("request_service", { name: "gmail" });
    expect(answer.text).toBe("OneCLI could not answer. Try again.");
    expect(logged).toHaveBeenCalledTimes(1);
  });
});

describe("the request itself", () => {
  it("refuses a body over the cap, and runs no tool", async () => {
    const res = await post("tools/call", {
      name: "write",
      arguments: {
        method: "POST",
        url: "https://a.example.com/",
        body: "x".repeat(MAX_MCP_REQUEST_BYTES),
      },
    });
    expect(res.status).toBe(413);
    expect(await res.text()).toContain("1048576");
    expect(stubs.gateway).not.toHaveBeenCalled();
  });

  it("takes a body just under the cap", async () => {
    const answer = await tool("write", {
      method: "POST",
      url: "https://a.example.com/",
      body: "x".repeat(MAX_MCP_REQUEST_BYTES - 1024),
    });
    expect(answer.isError).toBe(false);
    expect(sentCall().body).toHaveLength(MAX_MCP_REQUEST_BYTES - 1024);
  });

  it("answers a tool it does not have as a protocol error", async () => {
    const res = await post("tools/call", { name: "run_shell", arguments: {} });
    expect(lastMessage(await res.text())).toMatchObject({
      error: { code: -32602 },
    });
  });

  it("answers as a stream, so a held call can be kept open", async () => {
    const res = await post("tools/list", {});
    expect(res.headers.get("content-type")).toBe("text/event-stream");
  });

  it("serves two callers at once, each as itself", async () => {
    const other = callerOf("b");
    // Each call to the gateway stays open until the test answers it.
    const open = new Map<string, (result: GatewayCallResult) => void>();
    stubs.gateway.mockImplementation(
      (call) =>
        new Promise<GatewayCallResult>((answer) => {
          open.set(call.token, answer);
        }),
    );
    stubs.page.mockImplementation(async (principal) => ({
      data: [service({ id: `svc-of-${principal.sessionId}` })],
      nextCursor: null,
    }));

    const url = "https://api.github.com/user";
    const first = tool("read", { url }, CALLER);
    const second = tool("read", { url }, other);
    await vi.waitFor(() => expect(open.size).toBe(2));
    // While both are open, each lists its own services.
    const [listA, listB] = await Promise.all([
      tool("list_services", {}, CALLER),
      tool("list_services", {}, other),
    ]);
    expect(listA.text).toContain("svc-of-session-a");
    expect(listA.text).toContain("/approve/vault-a/session-a");
    expect(listB.text).toContain("svc-of-session-b");
    expect(listB.text).toContain("/approve/vault-b/session-b");

    // Answered out of order: the second caller first.
    open.get(other.token)?.(answered({ text: "for b" }));
    expect((await second).text).toContain("for b");
    open.get(CALLER.token)?.(answered({ text: "for a" }));
    expect((await first).text).toContain("for a");

    expect(
      stubs.gateway.mock.calls.map(([call]) => [call.sessionId, call.token]),
    ).toEqual([
      [PRINCIPAL.sessionId, CALLER.token],
      [other.principal.sessionId, other.token],
    ]);
  });
});
