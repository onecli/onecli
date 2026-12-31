// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { aMachine } from "./machine-fixtures";
import { MachinesTable } from "./machines-table";

const NOW = Date.parse("2026-12-01T10:00:00.000Z");

describe("a vault's machines table", () => {
  it("says who connected each machine, and that they left", () => {
    render(
      <MachinesTable
        orgId="o1"
        vaultId="v1"
        now={NOW}
        machines={[
          aMachine({ id: "m1", name: "Muse" }),
          aMachine({
            id: "m2",
            name: "Rio",
            createdBy: { person: "Sam Ortiz", keyName: null, left: true },
          }),
        ]}
      />,
    );
    const [, muse, rio] = screen.getAllByRole("row");
    // The column says "Connected by" once: each row names the person.
    expect(
      screen.getByRole("columnheader", { name: "Connected by" }),
    ).toBeVisible();
    expect(muse).toHaveTextContent("Dana Levi");
    expect(muse).not.toHaveTextContent("Connected by");
    expect(muse).not.toHaveTextContent("(left)");
    expect(rio).toHaveTextContent("Sam Ortiz (left)");
  });
});
