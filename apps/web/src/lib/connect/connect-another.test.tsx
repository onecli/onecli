// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ConnectDone } from "./connect-done";

describe("an app that is in the vault already", () => {
  it("names its accounts and offers to connect another", () => {
    render(
      <ConnectDone
        name="Gmail"
        vault={{ id: "v1", name: "Engineering" }}
        orgId="o1"
        already
        titled
        accounts={["sam@acme.example"]}
        anotherHref="/o/o1/v/v1/connect?add=gmail&another=1"
      />,
    );
    expect(screen.getByText("sam@acme.example")).toBeInTheDocument();
    // The page's title says it. Only a screen reader hears it here.
    expect(screen.getByText("Gmail is already in Engineering.")).toHaveClass(
      "sr-only",
    );
    expect(
      screen
        .getByRole("link", { name: "Connect another account" })
        .getAttribute("href"),
    ).toBe("/o/o1/v/v1/connect?add=gmail&another=1");
  });
});
