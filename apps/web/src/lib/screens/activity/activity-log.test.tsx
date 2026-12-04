// @vitest-environment jsdom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ActivityFilters, ActivityRow } from "@/lib/api/v2-activity";
import type { App } from "@/lib/api/v2-apps";
import type { V2Page } from "@/lib/api/v2-client";
import type { Named } from "@/lib/api/v2-usage";

// A small stand-in for the router: `push` changes the URL the log reads.
const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { path: "/o/o1/activity", search: "" };
  const go = (href: string) => {
    const at = href.indexOf("?");
    state.path = at === -1 ? href : href.slice(0, at);
    state.search = at === -1 ? "" : href.slice(at);
    for (const listener of listeners) listener();
  };
  return { state, listeners, push: vi.fn(go), go };
});
// The shallow URL moves (tabs, filters, pages of a list) land where the
// router's do.
vi.mock("@/lib/shallow-url", () => ({
  pushUrl: nav.push,
  replaceUrl: nav.push,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.push }),
  usePathname: () => nav.state.path,
  useSearchParams: () =>
    new URLSearchParams(
      useSyncExternalStore(
        (listener) => {
          nav.listeners.add(listener);
          return () => nav.listeners.delete(listener);
        },
        () => nav.state.search,
      ),
    ),
}));

const activityApi = vi.hoisted(() => ({
  list: vi.fn<
    (f: ActivityFilters, cursor: string | null) => Promise<V2Page<ActivityRow>>
  >(),
}));
vi.mock("@/lib/api/v2-activity", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-activity")>()),
  list: activityApi.list,
}));

const usageApi = vi.hoisted(() => ({
  vaultNames: vi.fn<() => Promise<Named[]>>(),
  agentNames: vi.fn<() => Promise<Named[]>>(),
  summary: vi.fn(),
}));
vi.mock("@/lib/api/v2-usage", () => usageApi);

const appsApi = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<App>>>(),
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: appsApi.list,
}));

const GITHUB: App = {
  id: "github",
  name: "GitHub",
  description: "An app.",
  icon: "/icons/github.svg",
  darkIcon: "/icons/github-light.svg",
  connection: "oauth",
  database: false,
  setup: "ready",
  available: true,
};

const { ActivityLog } = await import("./activity-log");
const { V2ApiError } = await import("@/lib/api/v2-client");

const row = (n: number, over: Partial<ActivityRow> = {}): ActivityRow => ({
  id: `r${n}`,
  createdAt: "2026-11-26T10:00:00.000Z",
  vaultId: "v1",
  agentId: "a1",
  agentName: "Prod bot",
  method: "GET",
  host: "api.github.com",
  path: `/repos/${n}`,
  provider: "github",
  status: 200,
  latencyMs: 41,
  result: "allowed",
  itemIds: ["i1"],
  items: [{ id: "i1", name: "GitHub" }],
  ...over,
});

const page = (
  data: ActivityRow[],
  nextCursor: string | null = null,
): V2Page<ActivityRow> => ({ data, nextCursor });

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "No.",
    details: [],
    requestId: "req-9",
  });

const show = (search = "", fixedVault?: string) => {
  nav.go(`${fixedVault ? "/o/o1/v/v1" : "/o/o1/activity"}${search}`);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ActivityLog orgId="o1" fixedVault={fixedVault} />
    </QueryClientProvider>,
  );
};

beforeAll(() => {
  // The Select's pointer handling, which jsdom does not have.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  usageApi.vaultNames.mockResolvedValue([{ id: "v1", name: "Engineering" }]);
  usageApi.agentNames.mockResolvedValue([{ id: "a1", name: "Prod bot" }]);
  appsApi.list.mockResolvedValue({ data: [GITHUB], nextCursor: null });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("the request log", () => {
  it("shows Time, Agent, Vault, Method, Endpoint, Provider, Status and Latency, with names and links", async () => {
    activityApi.list.mockResolvedValue(
      page([
        row(1),
        row(2, {
          agentName: null,
          agentId: "agent_0123456789",
          vaultId: "vault_unknown_99",
          method: "POST",
          host: "api.anthropic.com",
          path: "/v1/messages",
          provider: "anthropic",
          status: 429,
          latencyMs: 130,
          result: "blocked",
          itemIds: [],
          items: [],
        }),
        row(3, {
          host: "internal.example.com:443",
          path: "/health",
          provider: "",
          status: 502,
          result: null,
        }),
        // Ids the caller may not see named: never an id in the table.
        row(4, { result: "approval", itemIds: ["x1", "x2"], items: [] }),
      ]),
    );
    show();
    const table = await screen.findByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual([
      "Time",
      "Agent",
      "Vault",
      "Method",
      "Endpoint",
      "Provider",
      "Status",
      "Latency",
    ]);
    await waitFor(() =>
      expect(
        within(table)
          .getAllByRole("link")
          .find(
            (link) => link.getAttribute("href") === "/o/o1/v/v1?tab=activity",
          )?.textContent,
      ).toBe("Engineering"),
    );
    expect(
      within(table).getAllByRole("link", { name: "Prod bot" })[0],
    ).toHaveAttribute("href", "/o/o1/a/a1");
    // Method as an outlined badge; host over path; the whole request in
    // the endpoint's title.
    expect(within(table).getAllByText("GET")[0]).toHaveAttribute(
      "data-variant",
      "outline",
    );
    const request = within(table).getByTitle(
      "GET api.github.com/repos/1 · 200 · 41ms",
    );
    expect(request).toHaveTextContent("api.github.com");
    expect(within(request).getByText("/repos/1")).toHaveClass("font-mono");
    // Provider: the app of the catalogue by name, once loaded.
    await waitFor(() =>
      expect(within(table).getAllByText("GitHub").length).toBeGreaterThan(0),
    );
    // An LLM provider by its name; a provider nobody names, by its host.
    expect(within(table).getByText("Anthropic")).toBeVisible();
    expect(within(table).getAllByText("internal.example.com")).toHaveLength(2);
    // Status numbers, coloured by class: 2xx quiet, 4xx plain, 5xx red.
    expect(within(table).getAllByText("200")[0]).toHaveClass(
      "text-muted-foreground",
    );
    expect(within(table).getByText("429")).toHaveClass("text-foreground");
    expect(within(table).getByText("502")).toHaveClass("text-destructive");
    expect(within(table).getByText("130ms")).toBeVisible();
    // A removed agent and an unknown vault: short ids, never a dead link.
    expect(within(table).getByText("Removed agent agent_01…")).toBeVisible();
    expect(
      within(table).getByRole("link", { name: "vault_un…" }),
    ).toBeVisible();
    // The outcome stands by the status only when the gateway stepped in:
    // an allowed or older row has none. No Item column: no item id.
    expect(within(table).getByText("Blocked")).toHaveAttribute(
      "data-variant",
      "never",
    );
    expect(within(table).getByText("Asked for approval")).toHaveAttribute(
      "data-variant",
      "ask",
    );
    expect(within(table).queryByText(/Allowed|Not recorded/)).toBeNull();
    expect(within(table).queryByText(/x1|x2/)).toBeNull();
    expect(activityApi.list).toHaveBeenCalledWith({}, null);
  });

  it("never draws a field the row does not name, even if an answer carries one", async () => {
    const leaked = {
      ...row(1),
      requestHeaders: "Authorization: Bearer sk-live-LEAK",
      body: "LEAKED-BODY",
    };
    activityApi.list.mockResolvedValue(page([leaked]));
    const { container } = show();
    await screen.findByRole("table");
    expect(container.textContent).not.toContain("LEAK");
    // Nor do its details.
    await userEvent.click(screen.getByText("41ms"));
    expect(await screen.findByRole("dialog")).not.toHaveTextContent("LEAK");
  });

  it("says No requests yet when the log is empty", async () => {
    activityApi.list.mockResolvedValue(page([]));
    show();
    expect(await screen.findByText("No requests yet")).toBeVisible();
  });

  it("says No requests match when a filter empties it", async () => {
    activityApi.list.mockResolvedValue(page([]));
    show("?result=blocked");
    expect(await screen.findByText("No requests match")).toBeVisible();
    expect(activityApi.list).toHaveBeenCalledWith({ result: "blocked" }, null);
  });

  it("reads every filter from the URL, and a filter change starts the list over", async () => {
    activityApi.list.mockResolvedValue(page([row(1)], "c2"));
    show(
      "?vault=v1&agent=a1&result=approval&time=day&from=2026-11-25T10%3A00%3A00.000Z&cursor=c9",
    );
    await screen.findByRole("table");
    expect(activityApi.list).toHaveBeenCalledWith(
      {
        vault: "v1",
        agent: "a1",
        result: "approval",
        from: "2026-11-25T10:00:00.000Z",
      },
      "c9",
    );
    await userEvent.click(screen.getByRole("combobox", { name: "Result" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "Rate limited" }),
    );
    const url = new URL(nav.push.mock.lastCall?.[0] ?? "", "http://x");
    expect(url.pathname).toBe("/o/o1/activity");
    expect(url.searchParams.get("result")).toBe("rate_limited");
    expect(url.searchParams.get("vault")).toBe("v1");
    expect(url.searchParams.has("cursor")).toBe(false);
  });

  it("shows a range of days from a link by its days, and a picked span drops its end", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show(
      "?time=range&from=2026-11-26T00%3A00%3A00.000Z&to=2026-11-26T23%3A59%3A59.999Z",
    );
    await screen.findByRole("table");
    expect(activityApi.list).toHaveBeenCalledWith(
      {
        from: "2026-11-26T00:00:00.000Z",
        to: "2026-11-26T23:59:59.999Z",
      },
      null,
    );
    expect(screen.getByRole("combobox", { name: "Time" })).toHaveTextContent(
      "26 Nov",
    );
    await userEvent.click(screen.getByRole("combobox", { name: "Time" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "Last 7 days" }),
    );
    const url = new URL(nav.push.mock.lastCall?.[0] ?? "", "http://x");
    expect(url.searchParams.get("time")).toBe("week");
    expect(url.searchParams.has("to")).toBe(false);
  });

  it("ignores a stray ?to= unless the span is a range of days", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show(
      "?time=day&from=2026-11-25T10%3A00%3A00.000Z&to=2026-11-26T00%3A00%3A00.000Z",
    );
    await screen.findByRole("table");
    expect(activityApi.list).toHaveBeenCalledWith(
      { from: "2026-11-25T10:00:00.000Z" },
      null,
    );
  });

  it("the time filter keeps the instant it was picked at", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T12:00:00.000Z"));
    try {
      activityApi.list.mockResolvedValue(page([row(1)]));
      show();
      await screen.findByRole("table");
      await userEvent.click(screen.getByRole("combobox", { name: "Time" }));
      await userEvent.click(
        await screen.findByRole("option", { name: "Last hour" }),
      );
      const url = new URL(nav.push.mock.lastCall?.[0] ?? "", "http://x");
      expect(url.searchParams.get("time")).toBe("hour");
      expect(url.searchParams.get("from")).toBe("2026-11-26T11:00:00.000Z");
      await waitFor(() =>
        expect(activityApi.list).toHaveBeenLastCalledWith(
          { from: "2026-11-26T11:00:00.000Z" },
          null,
        ),
      );
      // Any time drops both.
      await userEvent.click(screen.getByRole("combobox", { name: "Time" }));
      await userEvent.click(
        await screen.findByRole("option", { name: "Any time" }),
      );
      expect(nav.push.mock.lastCall?.[0]).toBe("/o/o1/activity");
    } finally {
      vi.useRealTimers();
    }
  });

  it("walks to the next page and back, with the cursor in the URL", async () => {
    const first = Array.from({ length: 50 }, (_, i) => row(i + 1));
    activityApi.list.mockImplementation(async (_, cursor) =>
      cursor === "c2" ? page([row(51)]) : page(first, "c2"),
    );
    show();
    expect(await screen.findByText("Showing 1 to 50")).toBeVisible();
    await userEvent.click(screen.getByRole("link", { name: /next/i }));
    expect(nav.push).toHaveBeenLastCalledWith("/o/o1/activity?cursor=c2");
    expect(await screen.findByText("Showing 51")).toBeVisible();
    await userEvent.click(screen.getByRole("link", { name: /previous/i }));
    expect(nav.push).toHaveBeenLastCalledWith("/o/o1/activity");
    // Slow, not stuck: it renders a full page of 50 rows, then the next.
    // Measured 3.0 s on an idle machine and 2.5 to 5.5 s under load (4
    // timeouts in 16 loaded runs of the web suite).
  }, 20_000);

  it("a cursor the API no longer takes is a dead link, not a failure", async () => {
    activityApi.list.mockRejectedValue(refusal(400));
    show("?cursor=stale");
    expect(await screen.findByText("Nothing on this page")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Go to the first page" }),
    ).toHaveAttribute("href", "/o/o1/activity");
  });

  it("shows a failure with its request id, and Try again reads it again", async () => {
    // The hook tries a 500 twice, a second apart, before it shows it.
    activityApi.list.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText("req-9", { exact: false }, { timeout: 4000 }),
    ).toBeVisible();
    activityApi.list.mockResolvedValue(page([row(1)]));
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(await screen.findByRole("table")).toBeVisible();
  });
});

/** The value beside a term in the open details. */
const fact = (dialog: HTMLElement, term: string): HTMLElement => {
  const value = within(dialog).getByText(term, {
    selector: "dt",
  }).nextElementSibling;
  if (!(value instanceof HTMLElement)) throw new Error(`No value for ${term}`);
  return value;
};

describe("a request's details", () => {
  it("opens from a click on its row: the request as the title, then what happened, by whom, where and when", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show();
    await screen.findByRole("table");
    await waitFor(() =>
      expect(screen.getAllByText("GitHub").length).toBeGreaterThan(0),
    );
    await userEvent.click(screen.getByText("41ms"));
    const dialog = await screen.findByRole("dialog", {
      name: "GET api.github.com",
    });
    expect(within(dialog).getByText("/repos/1")).toHaveClass("font-mono");
    expect(fact(dialog, "Result")).toHaveTextContent("Allowed");
    expect(fact(dialog, "Status")).toHaveTextContent("200");
    expect(
      within(dialog).getByRole("link", { name: "GitHub" }),
    ).toHaveAttribute("href", "/o/o1/i/i1");
    expect(fact(dialog, "Provider")).toHaveTextContent("GitHub");
    expect(
      within(dialog).getByRole("link", { name: "Prod bot" }),
    ).toHaveAttribute("href", "/o/o1/a/a1");
    await waitFor(() =>
      expect(
        within(dialog).getByRole("link", { name: "Engineering" }),
      ).toHaveAttribute("href", "/o/o1/v/v1?tab=activity"),
    );
    expect(fact(dialog, "Latency")).toHaveTextContent("41ms");
    // To the second, whatever the zone the test runs in: UTC is always one
    // of its lines.
    expect(fact(dialog, "Time")).toHaveTextContent("26 Nov 2026, 10:00:00 UTC");
  });

  it("says what the gateway did, leaves out a fact the row lacks, and never links a removed agent", async () => {
    activityApi.list.mockResolvedValue(
      page([
        row(2, {
          agentName: null,
          agentId: "agent_0123456789",
          host: "internal.example.com:443",
          path: "",
          provider: "",
          status: 403,
          result: "blocked",
          itemIds: ["x1"],
          items: [],
        }),
        row(3, { result: null, latencyMs: 77 }),
      ]),
    );
    show();
    await screen.findByRole("table");
    await userEvent.click(screen.getByText("41ms"));
    const blocked = await screen.findByRole("dialog", {
      name: "GET internal.example.com",
    });
    expect(within(blocked).getByText("/")).toBeVisible();
    expect(
      within(fact(blocked, "Result")).getByText("Blocked"),
    ).toHaveAttribute("data-variant", "never");
    // No item it may name, and a provider that would only repeat the host.
    expect(within(blocked).queryByText(/^Items?$/)).toBeNull();
    expect(within(blocked).queryByText("Provider")).toBeNull();
    expect(within(blocked).queryByText(/x1/)).toBeNull();
    expect(fact(blocked, "Agent")).toHaveTextContent("Removed agent agent_01…");
    expect(within(blocked).queryByRole("link", { name: /agent/i })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await userEvent.click(screen.getByText("77ms"));
    const older = await screen.findByRole("dialog");
    expect(fact(older, "Result")).toHaveTextContent("Not recorded");
  });

  it("opens from the keyboard on the endpoint, and gives focus back to it on close", async () => {
    activityApi.list.mockResolvedValue(
      page([row(1, { latencyMs: 12 }), row(2)]),
    );
    show();
    await screen.findByRole("table");
    const endpoint = screen.getByRole("button", {
      name: "Details of GET api.github.com/repos/2",
    });
    expect(endpoint).toHaveAttribute("aria-haspopup", "dialog");
    endpoint.focus();
    await userEvent.keyboard("{Enter}");
    expect(
      await screen.findByRole("dialog", { name: "GET api.github.com" }),
    ).toHaveTextContent("/repos/2");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(endpoint).toHaveFocus();

    // A click elsewhere on the row hands focus back to its endpoint too.
    await userEvent.click(screen.getByText("12ms"));
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      screen.getByRole("button", {
        name: "Details of GET api.github.com/repos/1",
      }),
    ).toHaveFocus();
  });

  it("keeps a click on the row's own link, and a text selection, from opening them", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show();
    const table = await screen.findByRole("table");
    const agent = within(table).getByRole("link", { name: "Prod bot" });
    // The link's own navigation is not under test here.
    agent.addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(agent);
    expect(screen.queryByRole("dialog")).toBeNull();

    // The click that ends a text selection is the selecting, not a pick.
    const latency = within(table).getByText("41ms");
    const range = document.createRange();
    range.selectNodeContents(latency);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    try {
      fireEvent.click(latency);
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      window.getSelection()?.removeAllRanges();
    }
  });

  it("draws the log's own columns while the first page loads", async () => {
    activityApi.list.mockReturnValue(new Promise(() => {}));
    show("?tab=activity", "v1");
    expect(await screen.findByText("Loading requests")).toBeInTheDocument();
    const skeleton = screen.getByRole("table", { hidden: true });
    expect(
      within(skeleton)
        .getAllByRole("columnheader", { hidden: true })
        .map((cell) => cell.textContent),
    ).toEqual([
      "Time",
      "Agent",
      "Method",
      "Endpoint",
      "Provider",
      "Status",
      "Latency",
    ]);
  });
});

describe("a vault's Activity tab", () => {
  it("reads this vault's log only, with no Vault filter or column, and keeps ?tab=", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show("?tab=activity", "v1");
    const table = await screen.findByRole("table");
    expect(activityApi.list).toHaveBeenCalledWith({ vault: "v1" }, null);
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual([
      "Time",
      "Agent",
      "Method",
      "Endpoint",
      "Provider",
      "Status",
      "Latency",
    ]);
    expect(screen.queryByRole("combobox", { name: "Vault" })).toBeNull();
    // Its details leave out the vault too, and keep the agent.
    await userEvent.click(within(table).getByText("41ms"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText("Vault", { selector: "dt" })).toBeNull();
    expect(fact(dialog, "Agent")).toHaveTextContent("Prod bot");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("combobox", { name: "Result" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "Blocked" }),
    );
    expect(nav.push).toHaveBeenLastCalledWith(
      "/o/o1/v/v1?tab=activity&result=blocked",
    );
  });

  it("a ?vault= in the URL cannot widen the tab to another vault", async () => {
    activityApi.list.mockResolvedValue(page([]));
    show("?tab=activity&vault=v2", "v1");
    expect(await screen.findByText("No requests yet")).toBeVisible();
    expect(activityApi.list).toHaveBeenCalledWith({ vault: "v1" }, null);
  });
});
