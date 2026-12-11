// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InPlaceLink } from "./in-place-link";

const pushUrl = vi.hoisted(() => vi.fn());
vi.mock("@/lib/shallow-url", () => ({ pushUrl }));

afterEach(() => {
  cleanup();
  pushUrl.mockClear();
});

const show = (onClick?: React.MouseEventHandler<HTMLAnchorElement>) =>
  render(
    <InPlaceLink href="/o/o1/usage?open=s1" onClick={onClick}>
      release-bot
    </InPlaceLink>,
  );

describe("InPlaceLink", () => {
  it("is a real link, so a new tab or a copied link opens the same state", () => {
    show();
    expect(screen.getByRole("link", { name: "release-bot" })).toHaveAttribute(
      "href",
      "/o/o1/usage?open=s1",
    );
  });

  it("moves the address in place on a plain click", () => {
    show();
    const click = fireEvent.click(
      screen.getByRole("link", { name: "release-bot" }),
      { button: 0 },
    );
    // `fireEvent` answers false when the default was prevented: no load.
    expect(click).toBe(false);
    expect(pushUrl).toHaveBeenCalledWith("/o/o1/usage?open=s1");
  });

  it("leaves a click with a key held to the browser (a new tab, a new window)", () => {
    show();
    const link = screen.getByRole("link", { name: "release-bot" });
    for (const held of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
    ]) {
      expect(fireEvent.click(link, { button: 0, ...held })).toBe(true);
    }
    expect(pushUrl).not.toHaveBeenCalled();
  });

  it("runs its own click first, and stays put when that one prevents the move", () => {
    const onClick = vi.fn((event: React.MouseEvent) => event.preventDefault());
    show(onClick);
    fireEvent.click(screen.getByRole("link", { name: "release-bot" }), {
      button: 0,
    });
    expect(onClick).toHaveBeenCalledOnce();
    expect(pushUrl).not.toHaveBeenCalled();
  });
});
