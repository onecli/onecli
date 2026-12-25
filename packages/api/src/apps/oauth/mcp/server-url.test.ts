import { describe, expect, it } from "vitest";
import {
  builtInAppForHost,
  mcpServerUrlOf,
  parseMcpServerUrl,
} from "./server-url";

describe("a pasted MCP server URL", () => {
  it("is stored in one spelling", () => {
    expect(parseMcpServerUrl("  https://MCP.Example.com/mcp/ ")).toEqual({
      ok: true,
      url: "https://mcp.example.com/mcp",
      host: "mcp.example.com",
    });
    expect(parseMcpServerUrl("https://mcp.example.com")).toEqual({
      ok: true,
      url: "https://mcp.example.com",
      host: "mcp.example.com",
    });
  });

  it.each([
    ["", "empty"],
    ["mcp.example.com/mcp", "no scheme"],
    ["http://mcp.example.com/mcp", "plain http"],
    ["https://user:pw@mcp.example.com/mcp", "a password"],
    ["https://mcp.example.com:8443/mcp", "a port"],
    ["https://mcp.example.com/mcp?x=1", "a query"],
    ["https://mcp.example.com/mcp#x", "a fragment"],
    ["https://127.0.0.1/mcp", "an IPv4 address"],
    ["https://[::1]/mcp", "an IPv6 address"],
    ["https://localhost/mcp", "one label"],
    ["https://db.internal/mcp", "an internal name"],
    ["https://printer.local/mcp", "a local name"],
    ["https://remote-mcp.onecli.invalid/mcp", "a reserved name"],
    ["https://mcp.example.com/a/../b", "a dot segment"],
    ["https://mcp.example.com/a*", "a wildcard"],
    ["https://mcp.example.com/a%2Fb", "an escape"],
    ["https://mcp.example.com//mcp", "an empty segment"],
  ])("refuses %s (%s)", (raw) => {
    expect(parseMcpServerUrl(raw).ok).toBe(false);
  });

  it("names the built-in app a host belongs to", () => {
    expect(builtInAppForHost("api.github.com")).toBe("github");
    expect(builtInAppForHost("mcp.example.com")).toBeNull();
    // A vendor's hosted MCP server is not the API its app is built for.
    expect(builtInAppForHost("shop.example.com")).toBeNull();
  });

  it("reads a connection's server from its metadata only when it is text", () => {
    expect(mcpServerUrlOf({ mcp_server_url: "https://a.example.com" })).toBe(
      "https://a.example.com",
    );
    expect(mcpServerUrlOf({ mcp_server_url: 3 })).toBeNull();
    expect(mcpServerUrlOf(["https://a.example.com"])).toBeNull();
    expect(mcpServerUrlOf(null)).toBeNull();
  });
});
