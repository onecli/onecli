import { describe, expect, it } from "vitest";
import type {
  SafeRequest,
  SafeRequestResult,
  SafeRequester,
} from "../../../lib/safe-fetch";
import { McpDiscoveryError, discoverMcpServer } from "./discovery";

const SERVER = "https://mcp.example.com/mcp";

interface Answer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** A stand-in for the guarded request: each URL has one answer. */
const web = (answers: Record<string, Answer>) => {
  const asked: { url: string; request: SafeRequest | undefined }[] = [];
  const request: SafeRequester = async (url, req) => {
    asked.push({ url, request: req });
    const answer = answers[url];
    if (!answer) return { ok: true, status: 404, body: "", header: () => null };
    const result: SafeRequestResult = {
      ok: true,
      status: answer.status,
      body:
        typeof answer.body === "string"
          ? answer.body
          : JSON.stringify(answer.body ?? ""),
      header: (name) => answer.headers?.[name.toLowerCase()] ?? null,
    };
    return result;
  };
  return { request, asked };
};

const RESOURCE_DOC =
  "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";
const SERVER_DOC =
  "https://auth.example.com/.well-known/oauth-authorization-server";

const resourceDoc = {
  resource: SERVER,
  authorization_servers: ["https://auth.example.com"],
  scopes_supported: ["read", "write"],
};
const serverDoc = {
  issuer: "https://auth.example.com",
  authorization_endpoint: "https://auth.example.com/authorize",
  token_endpoint: "https://auth.example.com/token",
  registration_endpoint: "https://auth.example.com/register",
  code_challenge_methods_supported: ["S256"],
  response_types_supported: ["code"],
  token_endpoint_auth_methods_supported: ["client_secret_basic", "none"],
};

const issueOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof McpDiscoveryError) return error.issue;
    throw error;
  }
  return null;
};

describe("discovering an MCP server's sign-in", () => {
  it("follows the 401 to the resource document, then to the server's", async () => {
    const { request, asked } = web({
      [SERVER]: {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="${RESOURCE_DOC}", scope="read"`,
        },
      },
      [RESOURCE_DOC]: { status: 200, body: resourceDoc },
      [SERVER_DOC]: { status: 200, body: serverDoc },
    });
    expect(await discoverMcpServer(SERVER, request)).toEqual({
      resource: SERVER,
      issuer: "https://auth.example.com",
      authorizationEndpoint: "https://auth.example.com/authorize",
      tokenEndpoint: "https://auth.example.com/token",
      registrationEndpoint: "https://auth.example.com/register",
      returnsIssuer: false,
      // What this request was asked for, not all the server lists.
      scopes: ["read"],
    });
    // The probe is an MCP call with no token.
    expect(asked[0]?.request?.method).toBe("POST");
    expect(asked[0]?.request?.headers).not.toHaveProperty("authorization");
  });

  it("reads the Bearer challenge among others, in any order", async () => {
    // Somewhere no well-known address would find it.
    const elsewhere = "https://mcp.example.com/meta/resource";
    for (const header of [
      `Basic realm="x", Bearer resource_metadata="${elsewhere}", scope="read"`,
      `Bearer resource_metadata="${elsewhere}", scope="read", Basic realm="x"`,
      `Negotiate, bearer scope="read", resource_metadata="${elsewhere}"`,
      `Basic realm="a, Bearer b", Bearer scope="read", resource_metadata="${elsewhere}"`,
    ]) {
      const { request } = web({
        [SERVER]: { status: 401, headers: { "www-authenticate": header } },
        [elsewhere]: { status: 200, body: resourceDoc },
        [SERVER_DOC]: { status: 200, body: serverDoc },
      });
      const found = await discoverMcpServer(SERVER, request);
      expect(found.scopes, header).toEqual(["read"]);
    }
  });

  it("takes nothing from a challenge that is not Bearer", async () => {
    const elsewhere = "https://mcp.example.com/meta/resource";
    for (const header of [
      `Basic realm="x", resource_metadata="${elsewhere}", scope="read"`,
      `Bearer realm="x", Digest resource_metadata="${elsewhere}", scope="read"`,
      `Basic realm="Bearer resource_metadata=\\"${elsewhere}\\""`,
    ]) {
      const { request, asked } = web({
        [SERVER]: { status: 401, headers: { "www-authenticate": header } },
        [elsewhere]: { status: 200, body: resourceDoc },
        [RESOURCE_DOC]: { status: 200, body: resourceDoc },
        [SERVER_DOC]: { status: 200, body: serverDoc },
      });
      const found = await discoverMcpServer(SERVER, request);
      expect(found.scopes, header).toEqual(["read", "write"]);
      expect(asked.map((one) => one.url)).not.toContain(elsewhere);
    }
  });

  it("finds the resource document at its well-known address", async () => {
    const { request } = web({
      [SERVER]: { status: 401 },
      [RESOURCE_DOC]: { status: 200, body: resourceDoc },
      [SERVER_DOC]: { status: 200, body: serverDoc },
    });
    const found = await discoverMcpServer(SERVER, request);
    expect(found.scopes).toEqual(["read", "write"]);
  });

  it("takes a document for the whole API the server is part of", async () => {
    const { request } = web({
      [SERVER]: { status: 401 },
      "https://mcp.example.com/.well-known/oauth-protected-resource": {
        status: 200,
        body: { ...resourceDoc, resource: "https://mcp.example.com" },
      },
      [SERVER_DOC]: { status: 200, body: serverDoc },
    });
    expect((await discoverMcpServer(SERVER, request)).resource).toBe(
      "https://mcp.example.com",
    );
  });

  it("treats an older server as its own authorization server", async () => {
    const { request } = web({
      [SERVER]: { status: 401 },
      "https://mcp.example.com/.well-known/oauth-authorization-server": {
        status: 200,
        body: {
          ...serverDoc,
          issuer: "https://mcp.example.com",
          token_endpoint_auth_methods_supported: undefined,
        },
      },
    });
    const found = await discoverMcpServer(SERVER, request);
    expect(found.resource).toBe(SERVER);
  });

  it("reads OpenID discovery for an issuer with a path", async () => {
    const { request } = web({
      [SERVER]: { status: 401 },
      [RESOURCE_DOC]: {
        status: 200,
        body: {
          ...resourceDoc,
          authorization_servers: ["https://auth.example.com/tenant"],
        },
      },
      "https://auth.example.com/tenant/.well-known/openid-configuration": {
        status: 200,
        body: { ...serverDoc, issuer: "https://auth.example.com/tenant" },
      },
    });
    expect((await discoverMcpServer(SERVER, request)).issuer).toBe(
      "https://auth.example.com/tenant",
    );
  });

  it("says each way a server cannot be connected", async () => {
    const unreachable: SafeRequester = async () => ({
      ok: false,
      reason: "private address",
    });
    expect(await issueOf(discoverMcpServer(SERVER, unreachable))).toBe(
      "unreachable",
    );
    expect(
      await issueOf(
        discoverMcpServer(SERVER, web({ [SERVER]: { status: 200 } }).request),
      ),
    ).toBe("no_sign_in");
    expect(
      await issueOf(
        discoverMcpServer(SERVER, web({ [SERVER]: { status: 401 } }).request),
      ),
    ).toBe("not_oauth");
    expect(
      await issueOf(
        discoverMcpServer(SERVER, web({ [SERVER]: { status: 404 } }).request),
      ),
    ).toBe("not_oauth");
    // A document that could not be read is not a missing one: the server is
    // not taken for an older one.
    const answered = web({ [SERVER]: { status: 401 } }).request;
    const cut: SafeRequester = (url, req) =>
      url === SERVER
        ? answered(url, req)
        : Promise.resolve({ ok: false, reason: "timeout" });
    expect(await issueOf(discoverMcpServer(SERVER, cut))).toBe("unreachable");
  });

  it("refuses a resource document that speaks for another server", async () => {
    for (const resource of [
      "https://other.example.com/mcp",
      "https://mcp.example.com/mc",
      "https://mcp.example.com/mcp/deeper",
    ]) {
      const { request } = web({
        [SERVER]: { status: 401 },
        [RESOURCE_DOC]: { status: 200, body: { ...resourceDoc, resource } },
        [SERVER_DOC]: { status: 200, body: serverDoc },
      });
      expect(await issueOf(discoverMcpServer(SERVER, request))).toBe(
        "mismatch",
      );
    }
  });

  it("refuses a server document for another issuer", async () => {
    const { request } = web({
      [SERVER]: { status: 401 },
      [RESOURCE_DOC]: { status: 200, body: resourceDoc },
      [SERVER_DOC]: {
        status: 200,
        body: { ...serverDoc, issuer: "https://evil.example.com" },
      },
    });
    expect(await issueOf(discoverMcpServer(SERVER, request))).toBe("mismatch");
  });

  it("refuses a sign-in without PKCE, and an endpoint that is not https", async () => {
    const without = web({
      [SERVER]: { status: 401 },
      [RESOURCE_DOC]: { status: 200, body: resourceDoc },
      [SERVER_DOC]: {
        status: 200,
        body: { ...serverDoc, code_challenge_methods_supported: ["plain"] },
      },
    });
    expect(await issueOf(discoverMcpServer(SERVER, without.request))).toBe(
      "no_pkce",
    );
    const plain = web({
      [SERVER]: { status: 401 },
      [RESOURCE_DOC]: { status: 200, body: resourceDoc },
      [SERVER_DOC]: {
        status: 200,
        body: { ...serverDoc, token_endpoint: "http://auth.example.com/token" },
      },
    });
    expect(await issueOf(discoverMcpServer(SERVER, plain.request))).toBe(
      "not_oauth",
    );
  });

  it("never puts what a server answered in its error", async () => {
    const { request } = web({
      [SERVER]: { status: 401 },
      [RESOURCE_DOC]: { status: 200, body: "<script>alert(1)</script>" },
    });
    const error = await discoverMcpServer(SERVER, request).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(McpDiscoveryError);
    expect(String(error)).not.toContain("script");
  });
});
