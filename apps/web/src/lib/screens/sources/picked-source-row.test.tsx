// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KeySource, ServiceSource } from "@/lib/api/v2-sources";
import { TOOLTIP_REST_MS } from "@/lib/components/tooltip-rest";
import { SourceValue } from "@/lib/screens/services/source-value";
import { PickedSourceRow } from "./picked-source-row";

afterEach(cleanup);

// An item titled in a paragraph (about 300 characters): the picked row and
// the key's detail keep it to two lines, and say it whole in a tooltip
// while it is cut.
const LONG = `Warehouse ${"analytics read-only production token ".repeat(8)}`
  .slice(0, 300)
  .trim();

/** jsdom lays nothing out: the test says how tall the text is drawn. */
const drawnTaller = (element: HTMLElement) => {
  Object.defineProperty(element, "scrollHeight", { value: 400 });
  Object.defineProperty(element, "clientHeight", { value: 32 });
};

const picked = (label: string[]): KeySource => ({
  provider: "onepassword",
  ref: "op://v/i/f",
  label,
});

const showRow = (source: KeySource) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PickedSourceRow picked={source} sourceId={null} onClear={vi.fn()} />
    </QueryClientProvider>,
  );

describe("a picked source's long label", () => {
  it("keeps the item's name to two lines, whole in a tooltip", async () => {
    showRow(picked(["Engineering", LONG, "credential"]));
    const where = screen.getByText(`Engineering / ${LONG}`);
    expect(where).toHaveClass("line-clamp-2", "wrap-anywhere");
    expect(screen.getByText("credential")).toHaveClass("line-clamp-2");
    drawnTaller(where);
    await userEvent.hover(where);
    expect(
      await screen.findByRole("tooltip", {}, { timeout: 3000 }),
    ).toHaveTextContent(LONG);
  });

  it("opens the tooltip to the keyboard: Tab reaches the cut name", async () => {
    showRow(picked(["Engineering", LONG, "credential"]));
    const where = screen.getByText(`Engineering / ${LONG}`);
    drawnTaller(where);
    await userEvent.tab();
    await userEvent.tab();
    expect(where).toHaveFocus();
    expect(
      await screen.findByRole("tooltip", {}, { timeout: 3000 }),
    ).toHaveTextContent(LONG);
  });

  it("draws a short name as before, with no tooltip", async () => {
    showRow(picked(["Engineering", "OpenAI", "credential"]));
    const where = screen.getByText("Engineering / OpenAI");
    await userEvent.hover(where);
    await new Promise((resolve) => setTimeout(resolve, TOOLTIP_REST_MS * 2));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keeps the key's detail line to two lines too, reached by Tab", async () => {
    const source: ServiceSource = {
      provider: "onepassword",
      ref: "op://v/i/f",
      label: ["Engineering", LONG, "credential"],
    };
    render(<SourceValue source={source} />);
    const fact = screen.getByText(new RegExp(LONG.slice(0, 40)));
    expect(fact).toHaveClass("line-clamp-2");
    drawnTaller(fact);
    await userEvent.tab();
    expect(fact).toHaveFocus();
    expect(
      await screen.findByRole("tooltip", {}, { timeout: 3000 }),
    ).toHaveTextContent(LONG);
  });
});
