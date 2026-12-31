// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ServicePermissionsSkeleton } from "./service-permissions-skeleton";

afterEach(cleanup);

/** The rows of each section, top to bottom, as they load. */
const rowsPerSection = (reads: number, writes: number) => {
  render(
    <ServicePermissionsSkeleton
      isKey={false}
      inSheet
      reads={reads}
      writes={writes}
      searchable={false}
    />,
  );
  const counts = new Map<Element | null, number>();
  for (const row of screen.getAllByTestId("loading-row")) {
    const section = row.parentElement;
    counts.set(section, (counts.get(section) ?? 0) + 1);
  }
  return [...counts.values()];
};

describe("the permissions while they load", () => {
  it.each([
    // Postgres: one tool that reads, two that write.
    [1, 2, [1, 2, 1]],
    [12, 1, [12, 1, 1]],
    // A group with no tools is not drawn.
    [3, 0, [3, 1]],
    // An app that lists no tools has one row for every request.
    [0, 0, [1]],
  ])("%i that read, %i that write: a row each", (reads, writes, rows) => {
    expect(rowsPerSection(reads, writes)).toEqual(rows);
  });

  it("draws what limits the app, not to be pressed yet, and no gap without", () => {
    const loading = (limit: ReactNode) => (
      <ServicePermissionsSkeleton
        isKey={false}
        inSheet
        reads={1}
        writes={0}
        searchable={false}
        limit={limit}
      />
    );
    const { rerender } = render(loading(<button>Choose</button>));
    const slot = screen.getByText("Choose").parentElement;
    expect(slot).toHaveAttribute("inert");
    // An app with no limit: nothing in it, and `empty:hidden` takes its gap.
    const None = () => null;
    rerender(loading(<None />));
    expect(slot).toBeEmptyDOMElement();
    expect(slot).toHaveClass("empty:hidden");
  });

  it("keeps the note's place when something is missing, and no row when nothing can be used", () => {
    const loading = (over: { note?: boolean; noneUsable?: boolean }) => (
      <ServicePermissionsSkeleton
        isKey={false}
        inSheet
        reads={0}
        writes={0}
        searchable={false}
        {...over}
      />
    );
    const { rerender } = render(loading({}));
    expect(screen.queryByTestId("loading-note")).toBeNull();
    rerender(loading({ note: true }));
    expect(screen.getByTestId("loading-note")).toBeInTheDocument();
    expect(screen.getAllByTestId("loading-row")).toHaveLength(1);
    rerender(loading({ note: true, noneUsable: true }));
    expect(screen.getByTestId("loading-note")).toBeInTheDocument();
    expect(screen.queryAllByTestId("loading-row")).toEqual([]);
  });

  it("keeps the place of the line on the plan, for a key and for an app", () => {
    const loading = (over: {
      isKey: boolean;
      lockNote?: boolean;
      noneUsable?: boolean;
    }) => (
      <ServicePermissionsSkeleton
        inSheet
        reads={1}
        writes={0}
        searchable={false}
        {...over}
      />
    );
    const { rerender } = render(loading({ isKey: false }));
    expect(screen.queryByTestId("loading-lock-note")).toBeNull();
    for (const isKey of [true, false]) {
      rerender(loading({ isKey, lockNote: true }));
      expect(screen.getByTestId("loading-lock-note")).toBeInTheDocument();
    }
    // Nothing can be used, so no level lands and nothing is said of the plan.
    rerender(loading({ isKey: false, lockNote: true, noneUsable: true }));
    expect(screen.queryByTestId("loading-lock-note")).toBeNull();
  });

  it("sizes the note's place by its button, which cannot be reached yet", () => {
    render(
      <ServicePermissionsSkeleton
        isKey={false}
        inSheet
        reads={1}
        writes={0}
        searchable={false}
        note
        noteAction={<button type="button">Add permissions</button>}
      />,
    );
    expect(screen.getByTestId("loading-note")).toContainElement(
      screen.getByText("Add permissions"),
    );
    expect(screen.queryByRole("button")).toBeNull();
  });
});
