// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Named, Usage, UsageDays, UsageFilters } from "@/lib/api/v2-usage";

// The address the screen reads and moves. The router (a real navigation)
// and the shallow pair (a move in place) are apart: see the stand-in.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(nav, "/o/o1/usage"),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
// The page header reads the settings modal; the screen does not need it.
vi.mock("@dashboard/page-header", () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

const usageApi = vi.hoisted(() => ({
  summary: vi.fn<(days: UsageDays, f: UsageFilters) => Promise<Usage>>(),
  vaultNames: vi.fn<() => Promise<Named[]>>(),
  sessionNames: vi.fn<(vault?: string) => Promise<Named[]>>(),
}));
vi.mock("@/lib/api/v2-usage", () => usageApi);

const { UsageScreen } = await import("./usage-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");

const days = (counts: number[]): Usage["byDay"] =>
  counts.map((count, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, "0")}`,
    count,
    byResult: { allowed: 0, approval: 0, blocked: 0 },
  }));

/** A made-up id of an agent session removed since. */
const GONE = "4f7c2a9e-0b1d-4c3e-8a5f-6d7e8f9a0b1c";

/** The 30 UTC days BUSY counts (1 to 30 Nov), as the log's range. */
const SPAN =
  "time=range&from=2026-11-01T00%3A00%3A00.000Z&to=2026-11-30T23%3A59%3A59.999Z";

const ZERO: Usage = {
  days: 30,
  total: 0,
  byDay: days(Array.from({ length: 30 }, () => 0)),
  byVault: [],
  bySession: [],
  byResult: [],
  byService: [],
  extra: {},
};

const BUSY: Usage = {
  days: 30,
  total: 120,
  byDay: days([...Array.from({ length: 29 }, () => 4), 4]),
  byVault: [
    { vaultId: "v1", count: 100 },
    { vaultId: "vault_not_in_page", count: 20 },
  ],
  bySession: [
    { sessionId: "s1", sessionName: "Prod bot", count: 90 },
    { sessionId: "s2", sessionName: "Docs bot", count: 30 },
  ],
  byResult: [
    { result: "allowed", count: 90 },
    { result: "blocked", count: 24 },
    { result: null, count: 6 },
  ],
  byService: [],
  extra: { credits: 7 },
};

const show = (search = "") => {
  nav.start(search);
  const client = new QueryClient({
    // The hook tries a server error once more, by its own rule: at once.
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <UsageScreen orgId="o1" />
    </QueryClientProvider>,
  );
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
  // The chart measures its box.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  usageApi.vaultNames.mockResolvedValue([{ id: "v1", name: "Engineering" }]);
  usageApi.sessionNames.mockResolvedValue([
    { id: "s1", name: "Prod bot" },
    { id: "s2", name: "Docs bot" },
  ]);
});

afterEach(() => {
  vi.clearAllMocks();
  nav.reset();
});

const listOf = (title: string) => {
  const section = screen
    .getByRole("heading", { name: title })
    .closest("section");
  if (!section) throw new Error(`no ${title}`);
  return within(section);
};

/** A tile's number (with its unit), found by its caption. */
const tile = (caption: string) =>
  screen
    .getAllByRole("term")
    .find((term) => term.textContent === caption)
    ?.parentElement?.querySelector("dd")
    ?.textContent?.replace(/\s/g, "");

describe("Usage", () => {
  it("shows a dash, not 0%, for the allowed share before any request", async () => {
    usageApi.summary.mockResolvedValue(ZERO);
    show();
    expect(await screen.findByText("Allowed · 0 blocked")).toBeVisible();
    expect(tile("Allowed · 0 blocked")).toBe("–");
  });

  it("asks for 30 days, and shows the tiles, a chart a day and the three lists", async () => {
    usageApi.summary.mockResolvedValue(BUSY);
    show();
    expect(await screen.findByText("Requests · since 1 Nov")).toBeVisible();
    expect(usageApi.summary).toHaveBeenCalledWith(30, {});
    expect(tile("Requests · since 1 Nov")).toBe("120");
    // Hosted: the API counted credits, so the middle tile is credits.
    expect(tile("Credits used · about 0 a day")).toBe("7");
    expect(screen.queryByText("Requests today (UTC)")).toBeNull();
    expect(tile("Allowed · 24 blocked")).toBe("75%");
    // The chart's counts, for a screen reader, stacked by result.
    expect(
      screen.getByRole("table", { name: "Requests per day, last 30 days" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("figure")).toHaveAttribute("data-stacked", "true");
    // The Requests | Credits toggle is hidden until per-day credits exist.
    expect(screen.queryByRole("button", { name: "Credits" })).toBeNull();
    expect(listOf("By vault").getByText("120 requests")).toBeVisible();

    await waitFor(() =>
      expect(listOf("By vault").getByText("Engineering")).toBeVisible(),
    );
    expect(
      listOf("By vault").getByRole("link", { name: "Engineering" }),
    ).toHaveAttribute("href", `/o/o1/usage/activity?vault=v1&${SPAN}`);
    expect(listOf("By vault").getByText("vault_no…")).toBeVisible();
    expect(listOf("By agent session").getByText("Prod bot")).toBeVisible();
    expect(
      listOf("By agent session").queryByText(/Removed session/),
    ).toBeNull();
    // Counted over every vault: each opens the log of every vault, with
    // no ?vault=.
    const everyVault = /^\/o\/o1\/usage\/activity\?(?!.*vault=)/;
    expect(
      listOf("By result").getByRole("link", { name: "Blocked" }),
    ).toHaveAttribute("href", expect.stringMatching(everyVault));
    // A session opens in its panel, over this page.
    expect(
      listOf("By agent session").getByRole("link", { name: "Prod bot" }),
    ).toHaveAttribute("href", "/o/o1/usage?open=s1");
    expect(
      screen.getByText("Requests · since 1 Nov").closest("a"),
    ).toHaveAttribute("href", expect.stringMatching(everyVault));
    expect(listOf("By result").getByText("Not recorded")).toBeVisible();
    // Allowed first, then blocked, then the unrecorded rest.
    expect(
      listOf("By result")
        .getAllByRole("listitem")
        .map((row) => row.firstChild?.textContent),
    ).toEqual(["Allowed", "Blocked", "Not recorded"]);
  });

  it("on the public build (no credits) shows Requests today (UTC) in the middle tile", async () => {
    usageApi.summary.mockResolvedValue({ ...BUSY, extra: {} });
    show("?vault=v1");
    expect(await screen.findByText("Requests today (UTC)")).toBeVisible();
    expect(tile("Requests today (UTC)")).toBe("4");
    expect(screen.queryByText(/credits/i)).toBeNull();
    expect(screen.getAllByRole("term")).toHaveLength(3);
    // Today's tile opens today's requests, not all time.
    expect(
      screen.getByText("Requests today (UTC)").closest("a"),
    ).toHaveAttribute(
      "href",
      "/o/o1/usage/activity?vault=v1&time=range&from=2026-11-30T00%3A00%3A00.000Z&to=2026-11-30T23%3A59%3A59.999Z",
    );
  });

  it("opens the vault's log over what each count counted: the page's session and days", async () => {
    usageApi.summary.mockResolvedValue(BUSY);
    show("?vault=v1&session=s1");
    await screen.findByText("Requests · since 1 Nov");
    expect(
      screen.getByText("Requests · since 1 Nov").closest("a"),
    ).toHaveAttribute(
      "href",
      `/o/o1/usage/activity?vault=v1&session=s1&${SPAN}`,
    );
    expect(
      screen.getByText("Allowed · 24 blocked").closest("a"),
    ).toHaveAttribute(
      "href",
      `/o/o1/usage/activity?vault=v1&session=s1&result=allowed&${SPAN}`,
    );
    expect(
      within(screen.getByRole("list", { name: "Requests by day" })).getByRole(
        "link",
        { name: "2 Nov, 4 requests" },
      ),
    ).toHaveAttribute(
      "href",
      "/o/o1/usage/activity?vault=v1&session=s1&time=range&from=2026-11-02T00%3A00%3A00.000Z&to=2026-11-02T23%3A59%3A59.999Z",
    );
    // The By cards: a vault row keeps the page's session (its count is that
    // session's), a result row opens the page's vault.
    const href = (name: string) =>
      screen.getByRole("link", { name }).getAttribute("href") ?? "";
    const query = (name: string) =>
      new URLSearchParams(href(name).split("?")[1]);
    expect(href("Engineering")).toMatch(/^\/o\/o1\/usage\/activity\?/);
    expect(query("Engineering").get("vault")).toBe("v1");
    expect(query("Engineering").get("session")).toBe("s1");
    expect(query("Engineering").get("time")).toBe("range");
    // A session opens in its panel here, the page's filters kept.
    expect(href("Docs bot")).toBe("/o/o1/usage?vault=v1&session=s1&open=s2");
    expect(href("Blocked")).toBe(
      `/o/o1/usage/activity?vault=v1&session=s1&result=blocked&${SPAN}`,
    );
  });

  it("stacks the chart by result: allowed, asked first, blocked", async () => {
    const byDay = BUSY.byDay.map((day) => ({
      ...day,
      byResult: { allowed: 2, approval: 1, blocked: 1 },
    }));
    usageApi.summary.mockResolvedValue({ ...BUSY, byDay });
    show();
    const figure = await screen.findByRole("figure");
    expect(figure).toHaveAttribute("data-stacked", "true");
    const legend = within(
      within(figure).getByRole("list", { name: "Legend" }),
    ).getAllByRole("listitem");
    expect(legend.map((item) => item.textContent)).toEqual([
      "Allowed",
      "Asked first",
      "Blocked",
    ]);
  });

  it("has Summary | Activity, and the Vault and Agent session filters go along", async () => {
    usageApi.summary.mockResolvedValue(BUSY);
    show("?vault=v1&session=s1&cursor=x");
    await screen.findByText("Requests · since 1 Nov");
    const pages = within(
      screen.getByRole("navigation", { name: "Usage pages" }),
    );
    expect(pages.getByRole("link", { name: "Summary" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    // The filters both pages have, never the page of a list.
    expect(pages.getByRole("link", { name: "Activity" })).toHaveAttribute(
      "href",
      "/o/o1/usage/activity?vault=v1&session=s1",
    );
    // The span is text, not a control.
    expect(screen.getByText("Last 30 days").tagName).toBe("SPAN");
  });

  it("has a zero state for the chart and the lists", async () => {
    usageApi.summary.mockResolvedValue(ZERO);
    show();
    expect(
      await screen.findByText("No requests in the last 30 days."),
    ).toBeVisible();
    expect(screen.queryByRole("table")).toBeNull();
    expect(
      listOf("By vault").getByText("No vault has had a request."),
    ).toBeVisible();
    expect(
      listOf("By agent session").getByText("No session has made a request."),
    ).toBeVisible();
    expect(
      listOf("By result").getByText("No request has a result yet."),
    ).toBeVisible();
  });

  it("reads Vault and Agent session from the URL, and a pick goes to the URL", async () => {
    usageApi.summary.mockResolvedValue(BUSY);
    show("?vault=v1");
    await screen.findByText("Requests · since 1 Nov");
    expect(usageApi.summary).toHaveBeenCalledWith(30, { vault: "v1" });
    // The session filter lists the picked vault's sessions, not every vault's.
    await waitFor(() => expect(usageApi.sessionNames).toHaveBeenCalled());
    expect(usageApi.sessionNames.mock.calls).toEqual([["v1"]]);
    await userEvent.click(
      screen.getByRole("combobox", { name: "Agent session" }),
    );
    await userEvent.click(
      await screen.findByRole("option", { name: "Docs bot" }),
    );
    // A filter is its own history entry, made in place.
    expect(nav.shallow.push.mock.calls).toEqual([
      ["/o/o1/usage?vault=v1&session=s2"],
    ]);
    await waitFor(() =>
      expect(usageApi.summary).toHaveBeenLastCalledWith(30, {
        vault: "v1",
        session: "s2",
      }),
    );
    await userEvent.click(screen.getByRole("combobox", { name: "Vault" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "All vaults" }),
    );
    expect(nav.shallow.push).toHaveBeenLastCalledWith("/o/o1/usage?session=s2");
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    // A move in place: a navigation would fetch the page's server render again.
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
    // No vault picked: every vault's sessions.
    await waitFor(() =>
      expect(usageApi.sessionNames).toHaveBeenLastCalledWith(undefined),
    );
  });

  it("picking a vault drops a picked session: it may be another vault's", async () => {
    usageApi.summary.mockResolvedValue(BUSY);
    usageApi.vaultNames.mockResolvedValue([
      { id: "v1", name: "Engineering" },
      { id: "v2", name: "Support" },
    ]);
    show("?vault=v1&session=a2");
    await screen.findByText("Requests · since 1 Nov");
    await userEvent.click(screen.getByRole("combobox", { name: "Vault" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "Support" }),
    );
    // One move, so Back returns to the vault and session picked before. A
    // shallow one: the page is not fetched again.
    expect(nav.shallow.push).toHaveBeenCalledTimes(1);
    expect(nav.shallow.push).toHaveBeenLastCalledWith("/o/o1/usage?vault=v2");
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(usageApi.summary).toHaveBeenLastCalledWith(30, { vault: "v2" }),
    );
  });

  it("shows a failure with its request id, and Try again reads it again", async () => {
    usageApi.summary.mockRejectedValue(
      new V2ApiError({
        status: 500,
        code: null,
        message: "No.",
        details: [],
        requestId: "req-u",
      }),
    );
    show();
    expect(await screen.findByText("req-u", { exact: false })).toBeVisible();
    usageApi.summary.mockResolvedValue(ZERO);
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(
      await screen.findByText("No requests in the last 30 days."),
    ).toBeVisible();
  });

  it("names a session removed since as the Activity log does, and links to its requests", async () => {
    usageApi.summary.mockResolvedValue({
      ...BUSY,
      bySession: [
        { sessionId: "s1", sessionName: "Prod bot", count: 90 },
        { sessionId: GONE, sessionName: null, count: 30 },
      ],
    });
    show("?vault=v1");
    await screen.findByRole("heading", { name: "By agent session" });
    const gone = await listOf("By agent session").findByRole("link", {
      name: "Removed session 4f7c2a9e…",
    });
    expect(gone).toHaveAttribute("title", "Removed session 4f7c2a9e…");
    // Its requests are still in the log, under its id.
    expect(gone.getAttribute("href")).toContain(`session=${GONE}`);
    // Quieter, as in the log.
    expect(gone).toHaveClass("text-muted-foreground");
    expect(
      listOf("By agent session").getByRole("link", { name: "Prod bot" }),
    ).not.toHaveClass("text-muted-foreground");
  });

  it("shows a session filtered on that is not in the names by its short id", async () => {
    usageApi.summary.mockResolvedValue(BUSY);
    show(`?session=${GONE}`);
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Agent session" }),
      ).toHaveTextContent("4f7c2a9e…"),
    );
  });

  it("names every session from the counts, before and without the names list", async () => {
    // The names list holds the first page of agents only, and is still on
    // its way: the counts name their agents themselves.
    usageApi.sessionNames.mockReturnValue(new Promise(() => undefined));
    usageApi.summary.mockResolvedValue({
      ...BUSY,
      bySession: [{ sessionId: "s250", sessionName: "Session 250", count: 3 }],
    });
    show("?vault=v1");
    await screen.findByRole("heading", { name: "By agent session" });
    expect(
      listOf("By agent session").getByRole("link", { name: "Session 250" }),
    ).toBeVisible();
  });
});
