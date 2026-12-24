import { describe, expect, it } from "vitest";
import { mcpAppOffMessage } from "./mcp-app-off-message";

describe("mcpAppOffMessage", () => {
  it("names an app OneCLI knows, and where an admin turns it on", () => {
    expect(mcpAppOffMessage({ id: "chatgpt", name: "ChatGPT" })).toBe(
      "Your organization does not let ChatGPT connect. An admin can turn it on in Settings, under MCP.",
    );
  });

  it("names the switch for other apps, and never the address of an app OneCLI does not know", () => {
    const message = mcpAppOffMessage({ id: "other", name: "app.example.com" });
    expect(message).toBe(
      "Your organization only lets the chat apps OneCLI knows connect. An admin can allow other apps in Settings, under MCP.",
    );
    expect(message).not.toContain("app.example.com");
  });
});
