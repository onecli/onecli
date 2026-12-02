// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Counts } from "@/lib/api/v2-counts";
import type { Usage, UsageDays, UsageFilters } from "@/lib/api/v2-usage";

const usageApi = vi.hoisted(() => ({
  summary: vi.fn<(days: UsageDays, f: UsageFilters) => Promise<Usage>>(),
  vaultNames: vi.fn(),
  agentNames: vi.fn(),
}));
vi.mock("@/lib/api/v2-usage", () => usageApi);
const countsApi = vi.hoisted(() => ({ read: vi.fn<() => Promise<Counts>>() }));
vi.mock("@/lib/api/v2-counts", () => countsApi);

const { OverviewTiles } = await import("./overview-tiles");
const { V2ApiError } = await import("@/lib/api/v2-client");

const day = (
  date: string,
  allowed: number,
  approval: number,
  blocked: number,
) => ({
  date,
  count: allowed + approval + blocked,
  byResult: { allowed, approval, blocked },
});

const USAGE: Usage = {
  days: 14,
  total: 1000,
  byDay: [
    ...Array.from({ length: 10 }, (_, i) => day(`2026-11-${14 + i}`, 0, 0, 0)),
    day("2026-11-24", 100, 0, 0),
    day("2026-11-25", 100, 0, 99),
    day("2026-11-26", 100, 0, 0),
    // Today: 445 requests, 15 blocked. An older row with no result is in
    // the count only.
    { ...day("2026-11-27", 400, 29, 15), count: 445 },
  ],
  byVault: [],
  byAgent: [],
  byResult: [],
  byItem: [],
  extra: {},
};

const COUNTS: Counts = {
  vaults: 2,
  sharedVaults: 1,
  items: 8,
  itemVaults: 2,
  agents: 4,
  agentsNeverSeen: 2,
};

const fail = (requestId: string) =>
  new V2ApiError({
    status: 500,
    code: null,
    message: "No.",
    details: [],
    requestId,
  });

const show = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <OverviewTiles />
    </QueryClientProvider>,
  );
};

/** A cell's number and detail, by its label. */
const tile = (label: string) => {
  const term = screen.getByText(label, { selector: "dt" });
  const box = term.parentElement;
  if (!box) throw new Error(`no cell ${label}`);
  return within(box)
    .getAllByRole("definition")
    .map((d) => d.textContent);
};

afterEach(() => {
  vi.clearAllMocks();
});

describe("the Overview's totals strip", () => {
  it("shows today's requests with today's blocked count, not the 14 days'", async () => {
    usageApi.summary.mockResolvedValue(USAGE);
    countsApi.read.mockResolvedValue(COUNTS);
    show();
    await screen.findByText("445");
    expect(tile("Requests today")).toEqual(["445"]);
    expect(usageApi.summary).toHaveBeenCalledWith(14, {});
  });

  it("shows each total as its number alone", async () => {
    usageApi.summary.mockResolvedValue(USAGE);
    countsApi.read.mockResolvedValue(COUNTS);
    show();
    await screen.findByText("8");
    expect(tile("Vaults")).toEqual(["2"]);
    expect(tile("Items protected")).toEqual(["8"]);
    expect(tile("Agents")).toEqual(["4"]);
  });

  it("is one strip, in the order Requests today, Agents, Items protected, Vaults", async () => {
    usageApi.summary.mockResolvedValue(USAGE);
    countsApi.read.mockResolvedValue(COUNTS);
    show();
    await screen.findByText("8");
    const labels = screen.getAllByRole("term").map((t) => t.textContent);
    expect(labels).toEqual([
      "Requests today",
      "Agents",
      "Items protected",
      "Vaults",
    ]);
    // Every cell sits in the one list, so the strip is one card.
    const lists = new Set(
      screen.getAllByRole("term").map((t) => t.parentElement?.parentElement),
    );
    expect(lists.size).toBe(1);
  });

  it("shows zeros for a new organization", async () => {
    usageApi.summary.mockResolvedValue({
      ...USAGE,
      total: 0,
      byDay: USAGE.byDay.map((d) => day(d.date, 0, 0, 0)),
    });
    countsApi.read.mockResolvedValue({
      vaults: 1,
      sharedVaults: 0,
      items: 0,
      itemVaults: 0,
      agents: 0,
      agentsNeverSeen: 0,
    });
    show();
    await waitFor(() => expect(tile("Vaults")).toEqual(["1"]));
    expect(tile("Requests today")).toEqual(["0"]);
    expect(tile("Items protected")).toEqual(["0"]);
    expect(tile("Agents")).toEqual(["0"]);
  });

  it("shows skeletons while loading", () => {
    usageApi.summary.mockReturnValue(new Promise(() => undefined));
    countsApi.read.mockReturnValue(new Promise(() => undefined));
    const { container } = show();
    expect(container.querySelectorAll('[aria-busy="true"]')).toHaveLength(4);
  });

  it("a failed counts read fails alone, with Try again; the usage tile stays", async () => {
    usageApi.summary.mockResolvedValue(USAGE);
    countsApi.read.mockRejectedValue(fail("req-c"));
    show();
    expect(
      await screen.findByText("req-c", { exact: false }, { timeout: 4000 }),
    ).toBeVisible();
    expect(tile("Requests today")).toEqual(["445"]);
    // The strip keeps its four cells: the three counts say they failed.
    expect(tile("Vaults")).toEqual(["?", "Could not load"]);
    expect(screen.getAllByRole("term")).toHaveLength(4);
    countsApi.read.mockResolvedValue(COUNTS);
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    await waitFor(() => expect(tile("Vaults")).toEqual(["2"]));
  });

  it("a failed usage read leaves the counts, and says the tile could not load", async () => {
    usageApi.summary.mockRejectedValue(fail("req-u"));
    countsApi.read.mockResolvedValue(COUNTS);
    show();
    expect(
      await screen.findByText("Could not load", {}, { timeout: 4000 }),
    ).toBeVisible();
    expect(tile("Vaults")).toEqual(["2"]);
  });
});
