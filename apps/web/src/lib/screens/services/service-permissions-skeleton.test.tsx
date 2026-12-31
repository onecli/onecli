// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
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
});
