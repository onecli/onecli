import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizationServerDocument,
  bearerChallenge,
  mcpEndpointUrl,
  protectedResourceDocument,
  protectedResourceUrl,
  readMcpResource,
} from "./addresses";

const API = "https://api.onecli.test";
const MCP = "https://mcp.onecli.test";
const VAULT = "0b9f6c1e-52aa-4c1d-9a3e-7d5b8e2f4a10";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each([
  ["with ONECLI_MCP_URL unset, on the API origin", "", API],
  ["with ONECLI_MCP_URL set, on that origin", MCP, MCP],
])("the MCP addresses %s", (_what, setting, origin) => {
  beforeEach(() => {
    vi.stubEnv("API_URL", API);
    vi.stubEnv("ONECLI_MCP_URL", setting);
  });

  it("the main endpoint is /mcp", () => {
    expect(mcpEndpointUrl(null)).toBe(`${origin}/mcp`);
  });

  it("a vault's endpoint is /mcp/<vaultId>", () => {
    expect(mcpEndpointUrl(VAULT)).toBe(`${origin}/mcp/${VAULT}`);
  });

  it("an endpoint's document is at the well-known path, then the endpoint's own", () => {
    expect(protectedResourceUrl(null)).toBe(
      `${origin}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(protectedResourceUrl(VAULT)).toBe(
      `${origin}/.well-known/oauth-protected-resource/mcp/${VAULT}`,
    );
  });

  it("an endpoint's document names the endpoint and who signs its callers in", () => {
    expect(protectedResourceDocument(VAULT)).toEqual({
      resource: `${origin}/mcp/${VAULT}`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "OneCLI",
    });
    expect(protectedResourceDocument(null).resource).toBe(`${origin}/mcp`);
  });

  it("the sign-in server's document has both endpoints, PKCE alone, and both flags", () => {
    expect(authorizationServerDocument()).toEqual({
      issuer: origin,
      authorization_endpoint: `${origin}/mcp/oauth/authorize`,
      token_endpoint: `${origin}/mcp/oauth/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  it("the sign-in server's document offers no registration", () => {
    expect(authorizationServerDocument()).not.toHaveProperty(
      "registration_endpoint",
    );
  });

  it("a call with no token is challenged with the endpoint's document", () => {
    expect(bearerChallenge(null, false)).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(bearerChallenge(VAULT, false)).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/${VAULT}"`,
    );
  });

  it("a call with a token that does not work is told so", () => {
    expect(bearerChallenge(VAULT, true)).toBe(
      `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/${VAULT}"`,
    );
  });

  describe("readMcpResource", () => {
    it("reads the main endpoint", () => {
      expect(readMcpResource(`${origin}/mcp`)).toEqual({ vaultId: null });
    });

    it("reads a vault's endpoint", () => {
      expect(readMcpResource(`${origin}/mcp/${VAULT}`)).toEqual({
        vaultId: VAULT,
      });
    });

    it("reads a trailing slash as the same address", () => {
      expect(readMcpResource(`${origin}/mcp/`)).toEqual({ vaultId: null });
      expect(readMcpResource(`${origin}/mcp/${VAULT}/`)).toEqual({
        vaultId: VAULT,
      });
    });

    it("reads back every address it gives out", () => {
      expect(readMcpResource(mcpEndpointUrl(null))).toEqual({ vaultId: null });
      expect(readMcpResource(mcpEndpointUrl(VAULT))).toEqual({
        vaultId: VAULT,
      });
    });

    it.each([
      ["another origin", "https://mcp.example.com/mcp"],
      ["the origin as the start of another host", `${origin}.example.com/mcp`],
      ["plain http", `${origin.replace("https:", "http:")}/mcp`],
      ["the origin alone", origin],
      ["another path", `${origin}/v2`],
      ["a longer first segment", `${origin}/mcpx`],
      ["a vault id of other characters", `${origin}/mcp/My_Vault`],
      ["an upper case vault id", `${origin}/mcp/${VAULT.toUpperCase()}`],
      ["a path under a vault's", `${origin}/mcp/${VAULT}/more`],
      ["the sign-in address", `${origin}/mcp/oauth/authorize`],
      ["a query", `${origin}/mcp?x=1`],
      ["a fragment", `${origin}/mcp#x`],
      ["nothing", ""],
    ])("refuses %s", (_what, resource) => {
      expect(readMcpResource(resource)).toBeNull();
    });
  });
});

describe("with ONECLI_MCP_URL set", () => {
  it("the API origin's own /mcp is not an MCP address", () => {
    vi.stubEnv("API_URL", API);
    vi.stubEnv("ONECLI_MCP_URL", MCP);
    expect(readMcpResource(`${API}/mcp`)).toBeNull();
  });
});
