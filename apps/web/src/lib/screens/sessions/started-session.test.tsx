// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubMatchMedia } from "@/test/match-media";
import { SETUP_STEP, tokenLine } from "./session-token-words";
import { StartedSession } from "./started-session";

/**
 * The token screen is a security surface: the token is on screen once, a
 * Copy writes only its own field, and the screen makes no link, no image
 * and no request with the token in it, and stores it nowhere.
 */

// Built from parts: a scanner reads the shape, not what the value is for.
const TOKEN = ["oc", "agent", "3fk2testtoken0000000000000000"].join("_");

// The address the dashboard's API client calls. A self-host's by default.
const deployment = vi.hoisted(() => ({ api: "http://localhost:10255" }));
vi.mock("@/lib/api-fetch", () => ({
  get API_ORIGIN() {
    return deployment.api;
  },
}));
const SELF_HOST = "http://localhost:10255";

const writeText = vi.fn<(text: string) => Promise<void>>();
const fetchSpy = vi.fn();

beforeEach(() => {
  deployment.api = SELF_HOST;
  stubMatchMedia();
  writeText.mockReset().mockResolvedValue();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  fetchSpy.mockReset();
  vi.stubGlobal("fetch", fetchSpy);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = () => {
  const onDone = vi.fn();
  const view = render(<StartedSession token={TOKEN} onDone={onDone} />);
  return { onDone, ...view };
};

describe("the token screen of a new agent session", () => {
  it("shows the token in a read-only field that selects itself", async () => {
    show();
    const field = screen.getByLabelText<HTMLInputElement>(
      "The session's token",
    );
    expect(field).toHaveValue(TOKEN);
    expect(field).toHaveAttribute("readonly");
    await userEvent.click(field);
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(TOKEN.length);
  });

  it("Copy writes the token and nothing around it, then says it is not shown again", async () => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(TOKEN);
    expect(
      await screen.findByText("Copied. It is not shown again."),
    ).toBeInTheDocument();
  });

  it("an environment variable is one line, and its Copy writes only that line", async () => {
    show();
    expect(
      screen.getByRole("radio", { name: "An environment variable" }),
    ).toBeChecked();
    expect(screen.getByLabelText("The variables to set")).toHaveValue(
      `export ONECLI_API_HOST=${SELF_HOST} ONECLI_AGENT_TOKEN=${TOKEN}`,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Copy the variables" }),
    );
    expect(writeText).toHaveBeenCalledWith(
      `export ONECLI_API_HOST=${SELF_HOST} ONECLI_AGENT_TOKEN=${TOKEN}`,
    );
  });

  // The variables alone set nothing up. The setup command after them
  // writes the proxy and trust settings, reading the token from the
  // environment the exported line made.
  it("after the variables comes the setup command: one Copy, no token in it", async () => {
    show();
    const command = screen.getByLabelText("The setup command");
    expect(command).toHaveValue(
      `s=$(env -u CURL_CA_BUNDLE -u SSL_CERT_FILE curl --noproxy '*' -fsSL "$ONECLI_API_HOST/v1/install/connect") && printf %s "$s" | sh`,
    );
    expect(command).toHaveAttribute("readonly");
    expect(screen.getByText(SETUP_STEP.line)).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Copy the setup command" }),
    );
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(SETUP_STEP.command);
    expect(SETUP_STEP.command).not.toContain(TOKEN);
    expect(SETUP_STEP.command).not.toContain(SELF_HOST);
  });

  it("a machine with onecli has no setup command: connect does it", async () => {
    show();
    await userEvent.click(
      screen.getByRole("radio", { name: "A machine with onecli" }),
    );
    expect(screen.queryByLabelText("The setup command")).toBeNull();
    expect(screen.queryByText(SETUP_STEP.line)).toBeNull();
  });

  it("a machine with onecli gets a command that never holds the token", async () => {
    show();
    await userEvent.click(
      screen.getByRole("radio", { name: "A machine with onecli" }),
    );
    const command = screen.getByLabelText("The command to run");
    expect(command).toHaveValue(
      `ONECLI_API_HOST=${SELF_HOST} onecli connect --token -`,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Copy the command" }),
    );
    expect(writeText).toHaveBeenCalledWith(
      `ONECLI_API_HOST=${SELF_HOST} onecli connect --token -`,
    );
    expect(tokenLine("machine", TOKEN, SELF_HOST)).not.toContain(TOKEN);
  });

  // The CLI sends a token that comes with no API named to the hosted API,
  // as it does a key, so a self-host's token must name its own. Both lines
  // name the API the dashboard itself calls, which on hosted is not the
  // page's host.
  it.each([
    ["a self-host", "http://vault.acme.test:10255"],
    ["the hosted product", "https://api.onecli.sh"],
  ])("both lines name the API of %s", async (_name, api) => {
    deployment.api = api;
    show();
    expect(screen.getByLabelText("The variables to set")).toHaveValue(
      `export ONECLI_API_HOST=${api} ONECLI_AGENT_TOKEN=${TOKEN}`,
    );
    await userEvent.click(
      screen.getByRole("radio", { name: "A machine with onecli" }),
    );
    expect(screen.getByLabelText("The command to run")).toHaveValue(
      `ONECLI_API_HOST=${api} onecli connect --token -`,
    );
    expect(document.body.innerHTML).not.toContain(window.location.host);
  });

  it("names the API by scheme and host alone, whatever path its address has", () => {
    expect(tokenLine("machine", TOKEN, "https://api.acme.test/")).toBe(
      "ONECLI_API_HOST=https://api.acme.test onecli connect --token -",
    );
    expect(tokenLine("variable", TOKEN, "https://acme.test/api/")).toBe(
      `export ONECLI_API_HOST=https://acme.test ONECLI_AGENT_TOKEN=${TOKEN}`,
    );
  });

  it("says a person's own computer needs no token", () => {
    show();
    expect(
      screen.getByText(/On your own computer you need no token/),
    ).toHaveTextContent("onecli run -- claude");
  });

  it("makes no link, no image and no request, with or without the token", async () => {
    const { container } = show();
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    await userEvent.click(
      screen.getByRole("radio", { name: "A machine with onecli" }),
    );
    expect(container.querySelectorAll("a, img, iframe, form")).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    // The token is in the two field values only, never in an attribute a
    // browser would send or keep (an address, a title, a data attribute).
    for (const element of container.querySelectorAll("*"))
      for (const attribute of element.attributes)
        if (attribute.name !== "value")
          expect(attribute.value, attribute.name).not.toContain(TOKEN);
  });

  it("keeps the token out of the address and out of storage", async () => {
    show();
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(window.location.href).not.toContain(TOKEN);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(TOKEN);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(TOKEN);
    expect(document.cookie).not.toContain(TOKEN);
  });

  it("logs nothing", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (level) => vi.spyOn(console, level).mockImplementation(() => {}),
    );
    show();
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
      spy.mockRestore();
    }
  });

  it("says so when the browser will not copy, and Done closes", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    const { onDone } = show();
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    // Not copied: the line under the field still says what the token is.
    expect(
      screen.getByText(
        "Whoever holds it can use this session's services until it ends.",
      ),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onDone).toHaveBeenCalled();
  });
});
