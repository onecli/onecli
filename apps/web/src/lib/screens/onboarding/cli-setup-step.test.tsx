// @vitest-environment jsdom
import { renderToString } from "react-dom/server";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CliSetupStep } from "./cli-setup-step";

const api = vi.hoisted(() => ({ origin: "https://api.example.test" }));
vi.mock("@/lib/api-fetch", async (original) => ({
  ...(await original<typeof import("@/lib/api-fetch")>()),
  get API_ORIGIN() {
    return api.origin;
  },
}));

describe("the CLI step", () => {
  it("sends the install line from the server, and a placeholder for the sign-in, never its address", () => {
    api.origin = "https://api.example.test";
    const html = renderToString(<CliSetupStep />);
    expect(html).toContain("curl -fsSL https://onecli.sh/cli/install | sh");
    expect(html).not.toContain("api.example.test");
    expect(html).not.toContain("onecli login");
  });

  it("shows the sign-in line with the browser's address once it runs in the browser", () => {
    api.origin = "https://api.example.test";
    render(<CliSetupStep />);
    expect(screen.getByRole("textbox", { name: "Sign in" })).toHaveValue(
      "ONECLI_API_HOST=https://api.example.test onecli login",
    );
    expect(
      screen.getByRole("button", { name: "Copy the sign-in command" }),
    ).toBeEnabled();
  });

  it("says so, and offers nothing to copy, for an address a shell cannot carry", () => {
    api.origin = "https://api.$(id).test";
    render(<CliSetupStep />);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not show the command. Check the API address.",
    );
    expect(screen.queryByRole("textbox", { name: "Sign in" })).toBeNull();
  });
});
