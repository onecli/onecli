import { describe, expect, it } from "vitest";
import { buildLoginCommand, CLI_INSTALL_COMMAND } from "./cli-commands";

describe("the CLI lines of the first-run page", () => {
  it("installs from onecli.sh over https", () => {
    expect(CLI_INSTALL_COMMAND).toBe(
      "curl -fsSL https://onecli.sh/cli/install | sh",
    );
  });

  it("signs in with no address on the hosted API, the CLI's own default", () => {
    expect(buildLoginCommand("https://api.onecli.sh")).toBe("onecli login");
    expect(buildLoginCommand("https://api.onecli.sh/")).toBe("onecli login");
  });

  it("names a self-host's API, with no path, in front of the sign-in", () => {
    expect(buildLoginCommand("http://localhost:10256/a/path")).toBe(
      "ONECLI_API_HOST=http://localhost:10256 onecli login",
    );
  });

  it("names an IPv6 API in its brackets, plain in a shell assignment", () => {
    expect(buildLoginCommand("http://[::1]:10256")).toBe(
      "ONECLI_API_HOST=http://[::1]:10256 onecli login",
    );
  });

  it.each([
    "javascript:alert(1)",
    "https://api.$(id).test",
    "https://api.`id`.test",
    "https://a;echo.test",
    "",
  ])("gives no line for an address a shell cannot carry: %s", (origin) => {
    expect(buildLoginCommand(origin)).toBeNull();
  });
});
