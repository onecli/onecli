import { describe, expect, it } from "vitest";
import { MCP_APP_IDS, mcpAppLabelOf, mcpAppName, mcpAppOf } from "./apps";

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CHATGPT = "https://chatgpt.com/oauth/client.json";

describe("mcpAppOf", () => {
  it.each([
    [CHATGPT, "chatgpt"],
    ["https://chatgpt.com/oauth/conn_1234/client.json", "chatgpt"],
    ["https://chatgpt.com/oauth/codex/client.json", "codex"],
    ["https://chatgpt.com/oauth/codex/PnCQK3aHbsO4/client.json", "codex"],
    [CLAUDE, "claude"],
    ["https://claude.ai/oauth/claude-code-client-metadata", "claude-code"],
    ["https://cursor.com/oauth/mcp-client.json", "cursor"],
    ["https://onecli.sh/oauth/muse-client.json", "muse"],
    ["https://vscode.dev/oauth/client-metadata.json", "vscode"],
  ])("%s is %s", (clientId, id) => {
    expect(mcpAppOf(clientId)).toBe(id);
  });

  it.each([
    ["another host", CLAUDE.replace("claude.ai", "claude.ai.example.com")],
    ["a host that ends the same", CLAUDE.replace("claude.ai", "notclaude.ai")],
    ["another path", "https://claude.ai/oauth/other-client-metadata"],
    ["a path under it", `${CLAUDE}/more`],
    ["plain http", CLAUDE.replace("https:", "http:")],
    ["a trailing slash", `${CLAUDE}/`],
    ["an upper case host", CLAUDE.replace("claude.ai", "CLAUDE.AI")],
    ["an upper case path", CLAUDE.replace("/oauth/", "/OAUTH/")],
    ["a port", CLAUDE.replace("claude.ai", "claude.ai:443")],
    ["a query", `${CLAUDE}?x=1`],
    ["a name before the host", CLAUDE.replace("//", "//claude.ai@")],
    ["two segments in ChatGPT's", "https://chatgpt.com/oauth/a/b/client.json"],
    ["an empty segment in ChatGPT's", "https://chatgpt.com/oauth//client.json"],
    [
      "two segments under Codex's",
      "https://chatgpt.com/oauth/codex/a/b/client.json",
    ],
    [
      "an empty segment in Codex's",
      "https://chatgpt.com/oauth/codex//client.json",
    ],
    [
      "a query that ends ChatGPT's path early",
      "https://chatgpt.com/oauth/a?b/client.json",
    ],
    [
      "a fragment that ends Codex's path early",
      "https://chatgpt.com/oauth/codex/a#b/client.json",
    ],
    ["ChatGPT's on another host", CHATGPT.replace(".com", ".com.example.com")],
    ["a query on ChatGPT's", `${CHATGPT}?x=1`],
    ["a line break after ChatGPT's", `${CHATGPT}\n`],
    [
      "Cursor's on its www host",
      "https://www.cursor.com/oauth/mcp-client.json",
    ],
    ["an id of ours", "claude"],
    ["nothing", ""],
  ])("a look-alike with %s is other", (_what, clientId) => {
    expect(mcpAppOf(clientId)).toBe("other");
  });
});

describe("mcpAppName", () => {
  it("names every app, and the rest Other apps", () => {
    expect(MCP_APP_IDS.map((id) => [id, mcpAppName(id)])).toEqual([
      ["chatgpt", "ChatGPT"],
      ["claude", "Claude"],
      ["claude-code", "Claude Code"],
      ["codex", "Codex"],
      ["cursor", "Grok Bot and Cursor"],
      ["muse", "Muse"],
      ["vscode", "VS Code"],
      ["other", "Other apps"],
    ]);
  });
});

describe("mcpAppLabelOf", () => {
  it("gives a known app our own name", () => {
    expect(mcpAppLabelOf(CLAUDE)).toEqual({ id: "claude", name: "Claude" });
  });

  it("gives any other app the host of its client id", () => {
    expect(mcpAppLabelOf("https://app.example.com:8443/client.json")).toEqual({
      id: "other",
      name: "app.example.com:8443",
    });
  });

  it("names a look-alike by its real host, never by the app it copies", () => {
    expect(
      mcpAppLabelOf("https://claude.ai@evil.example.com/oauth/x").name,
    ).toBe("evil.example.com");
  });

  it("gives a client id that is not an address back as it came", () => {
    expect(mcpAppLabelOf("not an address")).toEqual({
      id: "other",
      name: "not an address",
    });
  });
});
