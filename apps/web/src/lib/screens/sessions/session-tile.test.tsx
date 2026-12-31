// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AgentSessionStartedBy } from "@/lib/api/v2-agent-sessions";
import { MachineTile } from "@/lib/screens/machines/machine-tile";
import { SessionTile } from "./session-tile";

type Starter = NonNullable<AgentSessionStartedBy["identity"]>;

/** An identity that started a session: a machine unless `over` says not. */
const identity = (over: Partial<Starter> = {}): Starter => ({
  id: "mch1",
  name: "ci-runner",
  kind: "machine",
  paused: false,
  deleted: false,
  ...over,
});

const by = (over: Partial<AgentSessionStartedBy>): AgentSessionStartedBy => ({
  via: "dashboard",
  person: "Ada Lovelace",
  keyName: null,
  yourKey: null,
  identity: null,
  mcpApp: null,
  ...over,
});

const byMachine = (over: Partial<Starter> = {}) =>
  by({ via: "identity", person: null, identity: identity(over) });

/** The session's picture, found as a person meets it: by what it says. */
const pictureOf = (startedBy: AgentSessionStartedBy | null, name: string) => {
  render(<SessionTile startedBy={startedBy} />);
  return screen.getByRole("img", { name });
};

/** The squares a machine's own tile draws. */
const machineImageOf = (id: string) =>
  render(<MachineTile id={id} />).container.querySelector("svg")?.innerHTML;

describe("a session's picture", () => {
  it("is its machine's image, when a machine started it", () => {
    const picture = pictureOf(byMachine(), "Started by: ci-runner");
    expect(picture).not.toHaveAttribute("title");
    expect(picture.querySelector("svg")?.innerHTML).toBe(
      machineImageOf("mch1"),
    );
  });

  it("stays the machine's through a rename and a delete, and differs from another machine's", () => {
    const renamed = pictureOf(
      byMachine({ name: "nightly" }),
      "Started by: nightly",
    );
    const deleted = pictureOf(
      byMachine({ deleted: true }),
      "Started by: ci-runner, deleted",
    );
    const other = pictureOf(
      byMachine({ id: "mch2", name: "staging" }),
      "Started by: staging",
    );
    const own = machineImageOf("mch1");
    expect(renamed.querySelector("svg")?.innerHTML).toBe(own);
    expect(deleted.querySelector("svg")?.innerHTML).toBe(own);
    expect(other.querySelector("svg")?.innerHTML).not.toBe(own);
  });

  it.each(["dashboard", "key", "request"] as const)(
    "is the person's initials, when they started it from %s",
    (via) => {
      const picture = pictureOf(by({ via }), "Started by: Ada Lovelace");
      expect(picture).toHaveTextContent("AL");
      expect(picture.querySelector("svg")).toBeNull();
    },
  );

  it("is the person's, named for the device, when their signed-in device started it", () => {
    const picture = pictureOf(
      by({
        via: "identity",
        identity: identity({ id: "dev1", name: "ada-mbp", kind: "device" }),
      }),
      "Started by: ada-mbp, Ada Lovelace's device",
    );
    expect(picture).toHaveTextContent("AL");
  });

  it("is a robot when the session is gone, and who started it with it", () => {
    const picture = pictureOf(null, "Started by: not known");
    expect(picture.textContent).toBe("");
    expect(picture.querySelector("svg")).not.toBeNull();
  });

  it("is a robot when the account that started it is gone", () => {
    const picture = pictureOf(
      by({ person: null }),
      "Started by: A removed account",
    );
    expect(picture.textContent).toBe("");
    expect(picture.querySelector("svg")).not.toBeNull();
  });
});
