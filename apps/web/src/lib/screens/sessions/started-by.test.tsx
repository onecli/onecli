// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AgentSessionStartedBy } from "@/lib/api/v2-agent-sessions";
import { StartedBy } from "./started-by";

type Starter = NonNullable<AgentSessionStartedBy["identity"]>;

const by = (
  identity: Partial<Starter> | null,
  over: Partial<AgentSessionStartedBy> = {},
): AgentSessionStartedBy => ({
  via: "identity",
  person: null,
  keyName: null,
  yourKey: null,
  identity: identity && {
    id: "idn/1",
    name: "ci-runner",
    kind: "machine",
    paused: false,
    deleted: false,
    ...identity,
  },
  mcpApp: null,
  ...over,
});

const show = (startedBy: AgentSessionStartedBy) =>
  render(<StartedBy orgId="o1" vaultId="v1" startedBy={startedBy} />);

describe("who started a session, as drawn", () => {
  it("links a vault's machine to its page, on the session's vault", () => {
    show(by({}));
    expect(screen.getByRole("link", { name: "ci-runner" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/access/machines/idn%2F1",
    );
  });

  // A device has no page, and a deleted machine has none any more.
  it.each([
    ["a device", by({ kind: "device", name: "ada-mbp" }), "ada-mbp"],
    ["a deleted machine", by({ deleted: true }), "ci-runner, deleted"],
    [
      "a person",
      by(null, { via: "dashboard", person: "Ada Lovelace" }),
      "Ada Lovelace",
    ],
    [
      "a person who connected a chat app",
      by(null, {
        via: "mcp",
        person: "Ada Lovelace",
        mcpApp: { id: "claude", name: "Claude" },
      }),
      "Ada Lovelace from Claude",
    ],
    [
      "a removed account",
      by(null, { via: "dashboard", person: null }),
      "A removed account",
    ],
  ])("draws %s as words, with no link", (_, startedBy, words) => {
    show(startedBy);
    expect(screen.getByText(words)).toBeVisible();
    expect(screen.queryByRole("link")).toBeNull();
  });

  // A session is often named after the device: the person leads.
  it("draws a person's device as the person, with the device under them", () => {
    const { container } = show(
      by({ kind: "device", name: "ada-mbp" }, { person: "Ada Lovelace" }),
    );
    expect(
      [...container.querySelectorAll("span > span")].map(
        (line) => line.textContent,
      ),
    ).toEqual(["Ada Lovelace", "ada-mbp"]);
    expect(screen.queryByText(/'s device/)).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("says so under the person when their device is deleted", () => {
    show(
      by(
        { kind: "device", name: "ada-mbp", deleted: true },
        { person: "Ada Lovelace" },
      ),
    );
    expect(screen.getByText("ada-mbp, deleted")).toBeVisible();
  });
});
