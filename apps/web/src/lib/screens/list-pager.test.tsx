// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ListPager } from "./list-pager";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

afterEach(cleanup);

const show = (props: Partial<React.ComponentProps<typeof ListPager>> = {}) =>
  render(
    <ListPager
      noun="sessions"
      range="1 to 50"
      previousHref={null}
      firstHref={null}
      nextHref={null}
      onNext={() => {}}
      {...props}
    />,
  );

describe("ListPager", () => {
  it("draws a step with nowhere to go as a named, disabled button, not a link", () => {
    show();
    const pager = within(
      screen.getByRole("navigation", { name: "Pages of sessions" }),
    );
    for (const name of ["Go to previous page", "Go to next page"]) {
      const off = pager.getByRole("button", { name });
      expect(off).toBeDisabled();
      expect(off).toHaveAttribute("aria-disabled", "true");
      expect(pager.queryByRole("link", { name })).toBeNull();
    }
    // axe aria-prohibited-attr: an <a> with no href has no link role and
    // may not carry a name.
    const named = document.querySelectorAll("a:not([href])[aria-label]");
    expect(named).toHaveLength(0);
  });

  it("keeps the steps that go somewhere as links", () => {
    show({ previousHref: "/x?cursor=a", nextHref: "/x?cursor=c" });
    expect(
      screen.getByRole("link", { name: "Go to previous page" }),
    ).toHaveAttribute("href", "/x?cursor=a");
    expect(
      screen.getByRole("link", { name: "Go to next page" }),
    ).toHaveAttribute("href", "/x?cursor=c");
  });
});
