// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { CountList } from "./count-list";

afterEach(cleanup);

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    key: `s${i}`,
    label: `session-${i}`,
    count: n - i,
  }));

describe("CountList with a limit", () => {
  it("shows the largest rows first, and the rest on Show all", async () => {
    render(
      <CountList
        title="By agent session"
        empty="None."
        rows={rows(12)}
        limit={10}
      />,
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(screen.getByText("session-9")).toBeInTheDocument();
    expect(screen.queryByText("session-10")).toBeNull();

    const more = screen.getByRole("button", { name: "Show all 12" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(more);
    expect(screen.getAllByRole("listitem")).toHaveLength(12);

    await userEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
  });

  it("has no button when every row already shows", () => {
    render(
      <CountList
        title="By agent session"
        empty="None."
        rows={rows(10)}
        limit={10}
      />,
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
