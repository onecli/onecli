// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChartDayLinks, plotInset } from "./chart-day-links";

// One link a day over a chart. A day with no requests keeps its column but
// is neither a link nor a list item a screen reader counts.
describe("ChartDayLinks", () => {
  it("links the days with requests and leaves the empty ones out of the list", () => {
    render(
      <ChartDayLinks
        days={[
          { date: "2026-11-01", label: "1 Nov", count: 3 },
          { date: "2026-11-02", label: "2 Nov", count: 0 },
          { date: "2026-11-03", label: "3 Nov", count: 1 },
        ]}
        dayHref={(date) => `/log?day=${date}`}
        inset={plotInset(30)}
      />,
    );
    const list = screen.getByRole("list", { name: "Requests by day" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(
      within(list)
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual(["1 Nov, 3 requests", "3 Nov, 1 requests"]);
    // The empty day still holds its column, so the links line up with bars.
    expect(list.children).toHaveLength(3);
  });
});
