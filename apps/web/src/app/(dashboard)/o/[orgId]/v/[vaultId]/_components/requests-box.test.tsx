// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Usage, UsageDays, UsageFilters } from "@/lib/api/v2-usage";

const usageApi = vi.hoisted(() => ({
  summary: vi.fn<(days: UsageDays, f: UsageFilters) => Promise<Usage>>(),
  vaultNames: vi.fn(),
}));
vi.mock("@/lib/api/v2-usage", () => usageApi);
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => "/o/o1/v/v1",
}));

const { RequestsBox } = await import("./requests-box");
const { V2ApiError } = await import("@/lib/api/v2-client");

const DAY_MS = 24 * 60 * 60 * 1000;
const LAST = Date.UTC(2026, 10, 27);

/**
 * 14 days of [allowed, asked first, blocked], ending 27 Nov. Given fewer,
 * the first days are empty: the tests write the last four.
 */
const usage = (last: [number, number, number][]): Usage => {
  const days: [number, number, number][] = [
    ...Array.from(
      { length: 14 - last.length },
      (): [number, number, number] => [0, 0, 0],
    ),
    ...last,
  ];
  return {
    days: 14,
    total: days.reduce((sum, [a, b, c]) => sum + a + b + c, 0),
    byDay: days.map(([allowed, approval, blocked], i) => ({
      date: new Date(LAST - (13 - i) * DAY_MS).toISOString().slice(0, 10),
      count: allowed + approval + blocked,
      byResult: { allowed, approval, blocked },
    })),
    byVault: [],
    bySession: [],
    byResult: [],
    byService: [],
    extra: {},
  };
};

const show = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <main>
        <RequestsBox orgId="o1" vaultId="v1" />
        <p>The rest of the Overview</p>
      </main>
    </QueryClientProvider>,
  );
};

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("a vault Overview's requests chart", () => {
  it("stacks the vault's 14 days by result, with each day in a table for a screen reader", async () => {
    usageApi.summary.mockResolvedValue(
      usage([
        [150, 4, 6],
        [270, 8, 2],
        [600, 12, 10],
        [430, 6, 9],
      ]),
    );
    show();
    const table = await screen.findByRole("table", {
      name: "Requests a day by result, last 14 days",
    });
    // This vault's requests, not the organization's.
    expect(usageApi.summary).toHaveBeenCalledWith(14, { vault: "v1" });
    const rows = within(table).getAllByRole("row");
    expect(rows.map((row) => row.textContent)).toEqual([
      "DayAllowedAsked firstBlocked",
      ...["14", "15", "16", "17", "18", "19", "20", "21", "22", "23"].map(
        (d) => `${d} Nov000`,
      ),
      "24 Nov15046",
      "25 Nov27082",
      "26 Nov6001210",
      // The last day is Today.
      "Today43069",
    ]);
  });

  it("shows each result's total over the 14 days, each opening the vault's Activity", async () => {
    usageApi.summary.mockResolvedValue(
      usage([
        [150, 4, 6],
        [270, 8, 2],
        [600, 12, 10],
        [435, 36, 27],
      ]),
    );
    show();
    const legend = await screen.findByRole("list", {
      name: "Totals by result",
    });
    expect(
      within(legend)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Allowed1,455", "Asked first60", "Blocked45"]);
    // The span opens Usage on this vault, over the same days.
    expect(screen.getByRole("link", { name: "Last 14 days" })).toHaveAttribute(
      "href",
      "/o/o1/usage?vault=v1&days=14",
    );
    // A total opens the vault's log over exactly the 14 UTC days, at that
    // result.
    expect(
      within(legend).getByRole("link", { name: /Blocked/ }),
    ).toHaveAttribute(
      "href",
      "/o/o1/usage/activity?vault=v1&result=blocked&time=range&from=2026-11-14T00%3A00%3A00.000Z&to=2026-11-27T23%3A59%3A59.999Z",
    );
  });

  it("keeps Blocked as a plain total when rate limited requests are in it", async () => {
    // The chart folds rate limited into Blocked; the log filters one
    // result, so a link would list fewer rows than the total says.
    usageApi.summary.mockResolvedValue({
      ...usage([
        [150, 4, 6],
        [270, 8, 2],
        [600, 12, 10],
        [435, 36, 27],
      ]),
      byResult: [
        { result: "blocked", count: 40 },
        { result: "rate_limited", count: 5 },
      ],
    });
    show();
    const legend = await screen.findByRole("list", {
      name: "Totals by result",
    });
    expect(within(legend).getByText("Blocked")).toBeVisible();
    expect(within(legend).queryByRole("link", { name: /Blocked/ })).toBeNull();
    expect(
      within(legend).getByRole("link", { name: /Allowed/ }),
    ).toBeInTheDocument();
  });

  it("opens one day of the vault's Activity from that day's column, for the keyboard", async () => {
    usageApi.summary.mockResolvedValue(
      usage([
        [150, 4, 6],
        [0, 0, 0],
        [600, 12, 10],
        [430, 6, 9],
      ]),
    );
    show();
    const days = await screen.findByRole("list", { name: "Requests by day" });
    // A day with no requests opens nothing.
    expect(within(days).getAllByRole("link")).toHaveLength(3);
    expect(
      within(days).getByRole("link", { name: "26 Nov, 622 requests" }),
    ).toHaveAttribute(
      "href",
      "/o/o1/usage/activity?vault=v1&time=range&from=2026-11-26T00%3A00%3A00.000Z&to=2026-11-26T23%3A59%3A59.999Z",
    );
  });

  it("draws the empty chart with zeros in the legend, and no usage link, when there are none", async () => {
    usageApi.summary.mockResolvedValue(usage([]));
    show();
    const legend = await screen.findByRole("list", {
      name: "Totals by result",
    });
    expect(
      within(legend)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Allowed0", "Asked first0", "Blocked0"]);
    // A zero total opens no log, as a day with none opens none.
    expect(within(legend).queryAllByRole("link")).toHaveLength(0);
    expect(screen.getByText("Last 14 days")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Last 14 days" })).toBeNull();
    // The chart is drawn, with every day's column and no day to open.
    expect(
      screen.getByRole("table", {
        name: "Requests a day by result, last 14 days",
      }),
    ).toBeInTheDocument();
    const days = screen.getByRole("list", { name: "Requests by day" });
    expect(days.children).toHaveLength(14);
    expect(within(days).queryAllByRole("link")).toHaveLength(0);
  });

  it("shows a skeleton while loading", () => {
    usageApi.summary.mockReturnValue(new Promise(() => undefined));
    show();
    expect(screen.getByText("Loading requests")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("fails alone, with its request id and Try again in the box", async () => {
    usageApi.summary.mockRejectedValue(
      new V2ApiError({
        status: 500,
        code: null,
        message: "No.",
        details: [],
        requestId: "req-o",
      }),
    );
    show();
    expect(
      await screen.findByText("req-o", { exact: false }, { timeout: 4000 }),
    ).toBeVisible();
    expect(screen.getByText("The rest of the Overview")).toBeVisible();
    usageApi.summary.mockResolvedValue(
      usage([
        [1, 0, 0],
        [2, 0, 0],
        [3, 0, 0],
        [4, 0, 0],
      ]),
    );
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(
      await screen.findByRole("table", {
        name: "Requests a day by result, last 14 days",
      }),
    ).toBeInTheDocument();
  });
});
