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
    kind: "vault",
    paused: false,
    deleted: false,
    ...identity,
  },
  ...over,
});

const show = (startedBy: AgentSessionStartedBy) =>
  render(<StartedBy orgId="o1" vaultId="v1" startedBy={startedBy} />);

describe("who started a session, as drawn", () => {
  it("links a vault's identity to its page, on the session's vault", () => {
    show(by({}));
    expect(screen.getByRole("link", { name: "ci-runner" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/identities/idn%2F1",
    );
  });

  // A computer has no page, and a deleted identity has none any more.
  it.each([
    ["a computer", by({ kind: "computer", name: "ada-mbp" }), "ada-mbp"],
    ["a deleted identity", by({ deleted: true }), "ci-runner, deleted"],
    [
      "a person",
      by(null, { via: "dashboard", person: "Ada Lovelace" }),
      "Ada Lovelace, in the dashboard",
    ],
  ])("draws %s as words, with no link", (_, startedBy, words) => {
    show(startedBy);
    expect(screen.getByText(words)).toBeVisible();
    expect(screen.queryByRole("link")).toBeNull();
  });
});
