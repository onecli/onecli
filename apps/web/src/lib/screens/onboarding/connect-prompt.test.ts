import { describe, expect, it } from "vitest";
import { AGENT_QUICKSTART_URL, buildConnectPrompt } from "./connect-prompt";

describe("the manager prompt", () => {
  it("is one line that sends the agent to the quickstart, with no secret and no steps", () => {
    const text = buildConnectPrompt("https://api.onecli.sh");
    expect(text).toBe(`Curl ${AGENT_QUICKSTART_URL} and sign in as me.`);
    expect(text).not.toMatch(/oc_connect_|oc_agent_|Bearer |api\.onecli\.sh/);
    expect(text).toBe(buildConnectPrompt("https://api.onecli.sh/"));
  });
  it("reads the page over https from the docs site", () => {
    expect(AGENT_QUICKSTART_URL).toBe(
      "https://onecli.sh/docs/agent-quickstart.md",
    );
  });
  it("names a self-host API address on its own line", () => {
    expect(
      buildConnectPrompt("http://localhost:10256/a/path")?.split("\n"),
    ).toEqual([
      expect.stringContaining(AGENT_QUICKSTART_URL),
      "My OneCLI API is at http://localhost:10256",
    ]);
  });
  it.each([
    "javascript:alert(1)",
    "https://api.$(id).test",
    "https://api.`id`.test",
    "https://a'quote.test",
    "",
    "not an origin",
    "https://a;echo.test",
  ])("refuses unsafe shell origin %s", (origin) => {
    expect(buildConnectPrompt(origin)).toBeNull();
  });
  it("drops credentials, paths, queries and fragments rather than placing them in shell text", () => {
    const text = buildConnectPrompt(
      "https://person:password@api.example.test/path?q='bad'#x",
    );
    expect(text).toContain("My OneCLI API is at https://api.example.test");
    expect(text).not.toMatch(/password|person|bad|\/path|#x/);
  });
});
