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

  it("draws only the blocked end of a split side's bar in red", () => {
    const { container } = render(
      <AccessWord
        word="Write"
        side={{ access: "allow", mix: { allow: 2, ask: 0, never: 3 } }}
      />,
    );

    const red = [...container.querySelectorAll<HTMLElement>(`.${RED}`)];
    expect(red.map((part) => part.style.flexGrow)).toEqual(["3"]);
  });
});
