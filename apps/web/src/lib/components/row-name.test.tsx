// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RowName } from "./row-name";

afterEach(cleanup);

const tile = <span data-testid="tile" />;

describe("RowName", () => {
  it("opens from its whole place, with an arrow for the eye alone and no words", () => {
    const { container } = render(
      <RowName name="kkk" href="/v/1/services?open=1" tile={tile}>
        <span>API key</span>
      </RowName>,
    );

    const link = screen.getByRole("link", { name: "kkk" });
    expect(link.getAttribute("href")).toBe("/v/1/services?open=1");
    // The link's box reaches over the place: its tile, its lines.
    expect(link.className).toContain("after:inset-0");
    expect(link.hasAttribute("title")).toBe(false);
    const arrow = container.querySelector("svg");
    expect(arrow?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByText("See details")).toBeNull();
    expect(screen.getByText("API key")).toBeVisible();
  });

  it("draws the name as text, with no arrow, where the row opens nothing", () => {
    const { container } = render(<RowName name="kkk" tile={tile} />);

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("kkk").hasAttribute("title")).toBe(false);
    expect(container.querySelector("svg")).toBeNull();
  });

  it("cuts a name at one line, or at two when asked", () => {
    render(
      <>
        <RowName name="one" href="/a" tile={tile} />
        <RowName name="two" href="/b" tile={tile} lines={2} />
      </>,
    );

    expect(screen.getByRole("link", { name: "one" }).className).toContain(
      "truncate",
    );
    expect(screen.getByRole("link", { name: "two" }).className).toContain(
      "line-clamp-2",
    );
  });

  // The tooltip measures the link itself: both kinds of link must hand it
  // their element.
  it.each([
    ["another page", false],
    ["a panel in place", true],
  ])(
    "says a cut name whole on keyboard focus, from a link to %s",
    async (_, inPlace) => {
      const long = "Production read-only analytics warehouse token";
      render(<RowName name={long} href="/a" inPlace={inPlace} tile={tile} />);
      const link = screen.getByRole("link", { name: long });
      Object.defineProperty(link, "scrollWidth", { value: 400 });
      Object.defineProperty(link, "clientWidth", { value: 120 });

      act(() => link.focus());

      expect(await screen.findByRole("tooltip")).toHaveTextContent(long);
    },
  );
});
