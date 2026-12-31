// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { aSessionSummary } from "./session-fixtures";
import { SessionsTable } from "./sessions-table";

const table = (sessions: Parameters<typeof SessionsTable>[0]["sessions"]) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionsTable
        hrefOf={(session) => `/sessions/${session.id}`}
        sessions={sessions}
        onRename={() => {}}
        onChangeEnd={() => {}}
        onEnd={() => {}}
      />
    </QueryClientProvider>,
  );

/** The cell of `row` under the column named `column`. */
const cellUnder = (row: HTMLElement, column: string) => {
  const at = screen
    .getAllByRole("columnheader")
    .findIndex((head) => head.textContent === column);
  return within(row).getAllByRole("cell")[at]!;
};

describe("the sessions table's Requests column", () => {
  it("stands next to Services", () => {
    table([aSessionSummary({ services: [], serviceCount: 0 })]);
    const heads = screen
      .getAllByRole("columnheader")
      .map((head) => head.textContent);
    expect(heads.indexOf("Requests")).toBe(heads.indexOf("Services") + 1);
  });

  it("says how many requests each session has sent", () => {
    table([
      aSessionSummary({
        id: "s1",
        name: "busy",
        services: [],
        serviceCount: 0,
        requestCount: 1000,
        requestCountCapped: true,
      }),
      aSessionSummary({
        id: "s2",
        name: "quiet",
        services: [],
        serviceCount: 0,
        requestCount: 0,
      }),
    ]);
    const [, busy, quiet] = screen.getAllByRole("row");
    expect(cellUnder(busy!, "Requests")).toHaveTextContent(
      `${(1000).toLocaleString()}+`,
    );
    expect(cellUnder(quiet!, "Requests")).toHaveTextContent(/^0$/);
  });
});
