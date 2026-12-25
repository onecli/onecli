import { describe, expect, it } from "vitest";
import type { SafeRequest, SafeRequester } from "../../../lib/safe-fetch";
import {
  McpClientError,
  McpTokenError,
  exchangeMcpCode,
  registerMcpClient,
} from "./client";
import type { McpDiscovery } from "./discovery";

const discovery: McpDiscovery = {
  resource: "https://mcp.example.com/mcp",
  issuer: "https://auth.example.com",
  authorizationEndpoint: "https://auth.example.com/authorize",
  tokenEndpoint: "https://auth.example.com/token",
  registrationEndpoint: "https://auth.example.com/register",
  returnsIssuer: false,
  scopes: ["read"],
};

const REDIRECT_URI = "http://localhost:10254/v1/apps/remote-mcp/callback";

const answering = (status: number, body: unknown) => {
  const asked: { url: string; request: SafeRequest | undefined }[] = [];
  const request: SafeRequester = async (url, req) => {
    asked.push({ url, request: req });
    return {
      ok: true,
      status,
      body: typeof body === "string" ? body : JSON.stringify(body),
      header: () => null,
    };
  };
  return { request, asked };
};

const never: SafeRequester = async () => {
  throw new Error("no request was expected");
};

describe("registering with an MCP server", () => {
  it("registers itself as a public client", async () => {
    const { request, asked } = answering(201, { client_id: "abc" });
    expect(await registerMcpClient(discovery, REDIRECT_URI, request)).toBe(
      "abc",
    );
    expect(asked[0]?.url).toBe("https://auth.example.com/register");
    expect(JSON.parse(asked[0]?.request?.body ?? "{}")).toMatchObject({
      // A return address on this machine is a native client's.
      application_type: "native",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
      scope: "read",
    });
  });

  it("refuses a registration with no id, or one that needs a secret", async () => {
    for (const [status, body] of [
      [400, { error: "invalid_redirect_uri" }],
      [201, {}],
      [201, "not json"],
      [
        201,
        { client_id: "abc", token_endpoint_auth_method: "client_secret_post" },
      ],
      // No method named and a secret given: `client_secret_basic`.
      [201, { client_id: "abc", client_secret: "s3cret" }],
    ] as const) {
      const { request } = answering(status, body);
      const error = await registerMcpClient(
        discovery,
        REDIRECT_URI,
        request,
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(McpClientError);
      expect(error).toMatchObject({ issue: "registration_refused" });
    }
  });

  it("refuses a server that registers no client", async () => {
    await expect(
      registerMcpClient(
        { ...discovery, registrationEndpoint: null },
        REDIRECT_URI,
        never,
      ),
    ).rejects.toMatchObject({ issue: "no_registration" });
  });
});

describe("exchanging a code", () => {
  const server = {
    tokenEndpoint: "https://auth.example.com/token",
    resource: "https://mcp.example.com/mcp",
    clientId: "abc",
  };
  const grant = {
    code: "the-code",
    codeVerifier: "the-verifier",
    redirectUri: REDIRECT_URI,
  };
  const NOW = 1_700_000_000_000;

  it("sends the verifier and the resource, and reads the tokens", async () => {
    const { request, asked } = answering(200, {
      access_token: "at",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "rt",
      scope: "read write",
    });
    expect(await exchangeMcpCode(server, grant, request, NOW)).toEqual({
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: 1_700_003_600,
      scopes: ["read", "write"],
    });
    const form = new URLSearchParams(asked[0]?.request?.body);
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: REDIRECT_URI,
      client_id: "abc",
      code_verifier: "the-verifier",
      resource: "https://mcp.example.com/mcp",
    });
    expect(asked[0]?.request?.headers).not.toHaveProperty("authorization");
  });

  it("gives no end date to a token the server gave none", async () => {
    const { request } = answering(200, { access_token: "at" });
    expect(await exchangeMcpCode(server, grant, request, NOW)).toEqual({
      accessToken: "at",
      refreshToken: null,
      expiresAt: null,
      scopes: null,
    });
  });

  it("refuses what is not a bearer token, and quotes no answer", async () => {
    const cases = [
      // The client itself: its registration is gone at the server.
      [401, { error: "invalid_client" }, "client_refused"],
      [
        400,
        { error: "invalid_grant", error_description: "<b>who?</b>" },
        "refused",
      ],
      [200, { access_token: "at", token_type: "mac" }, "refused"],
      [200, "<html>", "refused"],
    ] as const;
    for (const [status, body, issue] of cases) {
      const error = await exchangeMcpCode(
        server,
        grant,
        answering(status, body).request,
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(McpTokenError);
      expect(error).toMatchObject({ issue });
      expect(String(error)).not.toContain("who?");
    }
    const down: SafeRequester = async () => ({ ok: false, reason: "timeout" });
    await expect(exchangeMcpCode(server, grant, down)).rejects.toMatchObject({
      issue: "unreachable",
    });
  });
});
