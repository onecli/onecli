// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectDone } from "./connect-done";

afterEach(cleanup);

describe("the done screen's way into the vault", () => {
  it("opens the vault at once when the organization is known", () => {
    render(
      <ConnectDone
        name="Gmail"
        vault={{ id: "v1", name: "Home" }}
        orgId="o1"
      />,
    );
    expect(
      screen.getByRole("link", { name: "Open Home" }).getAttribute("href"),
    ).toBe("/o/o1/v/v1");
  });

  it("falls back to the short link, which finds the organization", () => {
    render(<ConnectDone name="Gmail" vault={{ id: "v1", name: null }} />);
    expect(
      screen.getByRole("link", { name: "Open the vault" }).getAttribute("href"),
    ).toBe("/v/v1");
  });
});
