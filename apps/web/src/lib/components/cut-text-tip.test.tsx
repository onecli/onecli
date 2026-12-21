// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CutTextTip } from "./cut-text-tip";

afterEach(cleanup);

const NAME = "Production read-only analytics warehouse token";

/** jsdom lays nothing out: the test says how wide the text is drawn. */
const drawn = (element: HTMLElement, text: number, box: number) => {
  Object.defineProperty(element, "scrollWidth", { value: text });
  Object.defineProperty(element, "clientWidth", { value: box });
};

const show = () =>
  render(
    <CutTextTip text={NAME}>
      <a href="/s/1" className="truncate">
        {NAME}
      </a>
    </CutTextTip>,
  );

describe("CutTextTip", () => {
  it("says the whole name in a tooltip on keyboard focus, while the name is cut", async () => {
    show();
    const link = screen.getByRole("link", { name: NAME });
    drawn(link, 400, 120);

    act(() => link.focus());

    expect(await screen.findByRole("tooltip")).toHaveTextContent(NAME);
  });

  it("says nothing more for a name that fits", () => {
    show();
    const link = screen.getByRole("link", { name: NAME });
    drawn(link, 120, 120);

    act(() => link.focus());

    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("leaves the browser's own tooltip out", () => {
    show();
    expect(screen.getByRole("link", { name: NAME }).hasAttribute("title")).toBe(
      false,
    );
  });
});
