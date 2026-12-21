import { describe, expect, it } from "vitest";
import { AGENT_QUICKSTART_URL, buildConnectPrompt } from "./connect-prompt";

describe("the manager prompt", () => {
  it("is one line that sends the agent to the quickstart, with no secret and no steps", () => {
    const text = buildConnectPrompt("https://api.onecli.sh");
    expect(text).toBe(
      `Use curl to read ${AGENT_QUICKSTART_URL}, then follow it to set up OneCLI for me.`,
    );
    expect(text).not.toMatch(/oc_agent_|oc_key_|Bearer |api\.onecli\.sh/);
    expect(text).toBe(buildConnectPrompt("https://api.onecli.sh/"));
  });
  it("reads the page over https from the docs site", () => {
    expect(AGENT_QUICKSTART_URL).toBe("https://onecli.sh/docs/quickstart.md");
  });
  it("names a self-host API address right after the first sentence, with no line break", () => {
    expect(buildConnectPrompt("http://localhost:10256/a/path")).toBe(
      `Use curl to read ${AGENT_QUICKSTART_URL}, then follow it to set up OneCLI for me. My OneCLI API is at http://localhost:10256`,
    );
  });
  it("names an IPv6 API address in its brackets", () => {
    expect(buildConnectPrompt("http://[::1]:10256")).toBe(
      `Use curl to read ${AGENT_QUICKSTART_URL}, then follow it to set up OneCLI for me. My OneCLI API is at http://[::1]:10256`,
    );
    expect(buildConnectPrompt("https://[2001:DB8::1]/x")).toContain(
      "My OneCLI API is at https://[2001:db8::1]",
    );
  });
  it.each([
    "javascript:alert(1)",
    "https://api.$(id).test",
    "https://api.`id`.test",
    "https://a'quote.test",
    "",
    "not an origin",
    "https://a;echo.test",
    "http://[fe80::1%25eth0]:10256",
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
