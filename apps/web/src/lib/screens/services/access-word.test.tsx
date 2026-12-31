// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AccessWord } from "./access-word";

afterEach(cleanup);

const RED = "text-destructive-foreground";
const GREY = "text-muted-foreground";

describe("AccessWord", () => {
  it("draws a blocked side's mark in red and leaves its word grey and struck through", () => {
    const { container } = render(
      <AccessWord word="Write" side={{ access: "never", mix: null }} />,
    );

    expect(container.querySelector("svg")).toHaveClass(RED);
    const word = screen.getByText("Write");
    expect(word).toHaveClass("line-through");
    expect(word.closest("[data-access]")).toHaveClass(GREY);
    expect(word.closest(`.${RED}`)).toBeNull();
  });

  it("draws a side with no permission grey, since nobody blocked it", () => {
    const { container } = render(
      <AccessWord word="Write" side={{ access: "missing", mix: null }} />,
    );

    expect(container.querySelector("svg")).toHaveClass(GREY);
    expect(container.querySelector(`.${RED}`)).toBeNull();
    expect(screen.getByText("Write")).toHaveClass("line-through");
  });

  it.each([
    [["allow", "ask"]],
    [["allow", "never"]],
    [["ask", "never"]],
    [["allow", "ask", "never"]],
  ] as const)("gives each level of a split side an equal part: %j", (mix) => {
    const { container } = render(
      <AccessWord word="Read" side={{ access: mix[0], mix }} />,
    );

    const parts = [...container.querySelectorAll("[data-level]")];
    expect(parts.map((part) => part.getAttribute("data-level"))).toEqual(mix);
    for (const part of parts) {
      expect(part).toHaveClass("flex-1");
      expect(part).not.toHaveAttribute("style");
    }
  });

  it("draws only the blocked part of a split side's bar in red", () => {
    const { container } = render(
      <AccessWord
        word="Write"
        side={{ access: "allow", mix: ["allow", "never"] }}
      />,
    );

    const red = [...container.querySelectorAll(`.${RED}`)];
    expect(red.map((part) => part.getAttribute("data-level"))).toEqual([
      "never",
    ]);
  });
});
