// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TabsAction, TabsActionRow, TabsBeside } from "./tabs-action";
import { TabsActionRowSkeleton } from "./tabs-action-row-skeleton";

describe("a tab's button on the tabs' line", () => {
  it("is drawn in the row, after the tabs and before the panel", () => {
    render(
      <TabsActionRow tabs={<nav aria-label="Tabs">Users</nav>}>
        <section aria-label="Panel">
          <TabsAction>
            <button type="button">Add people</button>
          </TabsAction>
          <p>the list</p>
        </section>
      </TabsActionRow>,
    );
    const button = screen.getByRole("button", { name: "Add people" });
    const tabs = screen.getByRole("navigation", { name: "Tabs" });
    const panel = screen.getByRole("region", { name: "Panel" });
    // On the tabs' line: in the row that holds the tabs, not in the panel.
    expect(tabs.parentElement?.parentElement).toBe(
      button.parentElement?.parentElement,
    );
    expect(panel).not.toContainElement(button);
    const after = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(tabs.compareDocumentPosition(button) & after).toBeTruthy();
    expect(button.compareDocumentPosition(panel) & after).toBeTruthy();
  });

  it("holds the open tab's button alone", () => {
    const row = (open: "users" | "machines") => (
      <TabsActionRow tabs={<nav aria-label="Tabs">tabs</nav>}>
        {open === "users" ? (
          <TabsAction>
            <button type="button">Add people</button>
          </TabsAction>
        ) : (
          <TabsAction>
            <button type="button">New machine</button>
          </TabsAction>
        )}
      </TabsActionRow>
    );
    const { rerender } = render(row("users"));
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Add people",
    ]);
    rerender(row("machines"));
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "New machine",
    ]);
  });

  it("keeps the place when the open tab has no button", () => {
    const { container } = render(
      <TabsActionRow tabs={<nav aria-label="Tabs">tabs</nav>}>
        <p>the list</p>
      </TabsActionRow>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector(".min-h-8")).not.toBeNull();
  });

  it("is drawn where it stands when no row is above it", () => {
    render(
      <section aria-label="Panel">
        <TabsAction>
          <button type="button">Add people</button>
        </TabsAction>
      </section>,
    );
    expect(screen.getByRole("region", { name: "Panel" })).toContainElement(
      screen.getByRole("button", { name: "Add people" }),
    );
  });
});

describe("the separator between the tabs and the search", () => {
  // The row as laid out: the tabs end at 200px. What is beside them starts
  // past that on their line, or at the row's start on a line of its own.
  let besideLeft = 225;
  const observers: Array<() => void> = [];
  const lay = () => {
    observers.length = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.querySelector("nav")) return new DOMRect(0, 0, 200, 40);
        if (this.querySelector("[data-slot=tabs-separator]"))
          return new DOMRect(besideLeft, 0, 288, 32);
        return new DOMRect();
      },
    );
  };
  afterEach(() => {
    besideLeft = 225;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const separatorOf = (container: HTMLElement) =>
    container.querySelector("[data-slot=tabs-separator]");
  const tabs = <nav aria-label="Tabs">tabs</nav>;

  it("is drawn while the search shares the tabs' line, and not on a line of its own", () => {
    lay();
    const { container } = render(
      <TabsActionRow tabs={tabs} beside={<input aria-label="Search" />}>
        <p>the list</p>
      </TabsActionRow>,
    );
    const separator = separatorOf(container);
    expect(separator).toHaveAttribute("aria-hidden", "true");
    expect(separator).toHaveAttribute("data-line", "shared");
    // The window narrows: the search goes under the tabs.
    besideLeft = 0;
    act(() => observers.forEach((fire) => fire()));
    expect(separator).toHaveAttribute("data-line", "own");
    // And back.
    besideLeft = 225;
    act(() => observers.forEach((fire) => fire()));
    expect(separator).toHaveAttribute("data-line", "shared");
  });

  it("reads a tab's own search the same way, and the loading row's", () => {
    besideLeft = 0;
    lay();
    const { container, unmount } = render(
      <TabsActionRow tabs={tabs}>
        <TabsBeside>
          <input aria-label="Search" />
        </TabsBeside>
      </TabsActionRow>,
    );
    expect(separatorOf(container)).toHaveAttribute("data-line", "own");
    unmount();
    const loading = render(
      <TabsActionRowSkeleton tabs={tabs} beside={<span>search</span>} />,
    );
    expect(separatorOf(loading.container)).toHaveAttribute("data-line", "own");
  });

  it("is not drawn with no tabs to stand apart from", () => {
    lay();
    const { container } = render(
      <TabsActionRow tabs={null} beside={<input aria-label="Search" />}>
        <p>the list</p>
      </TabsActionRow>,
    );
    expect(separatorOf(container)).toHaveAttribute("data-line", "own");
  });

  it("takes no room of its own: it stands in the tabs' room, and nothing moves when it goes", () => {
    lay();
    const { container } = render(
      <TabsActionRow tabs={tabs} beside={<input aria-label="Search" />}>
        <p>the list</p>
      </TabsActionRow>,
    );
    expect(separatorOf(container)).toHaveClass("absolute", "-left-3.25");
    expect(container.querySelector("nav")?.parentElement).toHaveClass(
      "sm:group-has-[[data-slot=tabs-separator]]/tabs-row:pr-3.25",
    );
  });
});

describe("the row on a phone", () => {
  const rowOf = (container: HTMLElement) => {
    const row = container.firstElementChild;
    if (!(row instanceof HTMLElement)) throw new Error("no row drawn");
    return row;
  };

  it("gives the tabs the whole line and the one hairline, and right-aligns the controls", () => {
    const { container } = render(
      <TabsActionRow tabs={<nav>Tabs</nav>} beside={<input />}>
        <p>Panel</p>
      </TabsActionRow>,
    );
    const row = rowOf(container);
    expect(row).toHaveClass("sm:border-b");
    expect(row).not.toHaveClass("border-b");
    const [tabs, beside, place] = Array.from(row.children);
    expect(tabs).toHaveClass("w-full", "max-sm:empty:hidden", "sm:w-auto");
    expect(beside).toHaveClass(
      "max-sm:hidden",
      "max-sm:has-[>:not([data-slot=tabs-separator])]:flex",
      "max-sm:justify-end",
      // A line of its own on a phone: a search and its skeleton (which
      // has no width of its own) wrap the same way.
      "max-sm:basis-full",
    );
    expect(place).toHaveClass("max-sm:empty:hidden", "max-sm:ml-auto");
  });

  it("leaves the beside place holding only its separator or nothing, so it hides", () => {
    const { container } = render(
      <TabsActionRow tabs={<nav>Tabs</nav>}>
        <p>Panel</p>
      </TabsActionRow>,
    );
    const [, beside, place] = Array.from(rowOf(container).children);
    expect(beside?.children).toHaveLength(0);
    expect(place?.childNodes).toHaveLength(0);
  });
});
