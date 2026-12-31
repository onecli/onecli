// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
import type { ActivityFilters, ActivityRow } from "@/lib/api/v2-activity";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import type { App } from "@/lib/api/v2-apps";
import type { V2Page } from "@/lib/api/v2-client";
import type { Named } from "@/lib/api/v2-usage";
import { aSummary } from "@/lib/screens/services/service-fixtures";

// The address the log reads and moves. The router (a real navigation)
// and the shallow pair (a move in place) are apart: see the stand-in.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(
    nav,
    "/o/o1/v/v1/activity",
  ),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);

const activityApi = vi.hoisted(() => ({
  list: vi.fn<
    (f: ActivityFilters, cursor: string | null) => Promise<V2Page<ActivityRow>>
  >(),
}));
// Read only where the log has the waiting box over it.
const approvalsApi = vi.hoisted(() => ({
  list: vi.fn<() => Promise<unknown>>(),
}));
vi.mock("@/lib/api/v2-approvals", () => approvalsApi);
vi.mock("@/lib/api/v2-activity", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-activity")>()),
  list: activityApi.list,
}));

// The build's shared services, as the seam gives them. Empty: what the
// open-source build's stand-in answers, a build with no shared services.
const sharedSeam = vi.hoisted(() => ({
  options:
    [] as import("@/lib/screens/sessions/session-service-words").PickableService[],
  failed: false,
  canOpen: false,
}));
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: () => null,
  useSharedServiceOptions: () => ({
    data: sharedSeam.failed ? undefined : sharedSeam.options,
    isError: sharedSeam.failed,
    error: null,
  }),
  useCanOpenSharedServices: () => sharedSeam.canOpen,
}));
const servicesApi = vi.hoisted(() => ({
  list: vi.fn(),
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  list: servicesApi.list,
}));

const usageApi = vi.hoisted(() => ({
  vaultNames: vi.fn<() => Promise<Named[]>>(),
  summary: vi.fn(),
}));
vi.mock("@/lib/api/v2-usage", () => usageApi);

// The session a link names, read by its id for its name.
const sessionsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<AgentSession>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  get: sessionsApi.get,
}));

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
const { aSession } = await import("@/lib/screens/sessions/session-fixtures");
const { V2ApiError } = await import("@/lib/api/v2-client");

const row = (n: number, over: Partial<ActivityRow> = {}): ActivityRow => ({
  id: `r${n}`,
  createdAt: "2026-11-26T10:00:00.000Z",
  vaultId: "v1",
  sessionId: "a1",
  sessionName: "Prod bot",
  sessionStartedBy: { person: "Ada Lovelace", identity: null, mcpApp: null },
  method: "GET",
  host: "api.github.com",
  path: `/repos/${n}`,
  provider: "github",
  status: 200,
  latencyMs: 41,
  result: "allowed",
  approval: null,
  answeredBy: null,
  serviceIds: ["svc1"],
  services: [{ id: "svc1", name: "GitHub" }],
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

/** The log is always a vault's: v1, on its Activity tab. */
const show = (search = "") => {
  nav.start(search);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const shown = render(
    <QueryClientProvider client={client}>
      <ActivityLog orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
  return {
    ...shown,
    /** Reads the log again behind what is shown, as a change notice does. */
    readAgain: () => act(() => client.invalidateQueries()),
  };
};

/** Does `move` with the clock stopped: the rows it holds still are held for
 *  the whole test, however slow the machine. How long they are held is
 *  `use-just-pointed-at.test.ts`'s. */
const clockStopped = (move: () => void) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    move();
    // A dialog gives focus back on the next tick.
    act(() => vi.advanceTimersByTime(1));
  } finally {
    vi.useRealTimers();
  }
};

beforeAll(() => {
  // The Select's pointer handling, which jsdom does not have.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  usageApi.vaultNames.mockResolvedValue([{ id: "v1", name: "Engineering" }]);
  sessionsApi.get.mockResolvedValue(aSession({ id: "a1", name: "Prod bot" }));
  appsApi.list.mockResolvedValue({ data: [GITHUB], nextCursor: null });
});

afterEach(() => {
  vi.clearAllMocks();
  nav.reset();
});

describe("the log's search", () => {
  it("asks for what was typed once typing rests, and keeps it in the URL", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show();
    await screen.findByRole("table");
    await userEvent.type(
      screen.getByRole("searchbox", { name: "Search requests" }),
      "github",
      { delay: null },
    );
    await waitFor(() =>
      expect(nav.shallow.replace).toHaveBeenLastCalledWith(
        expect.stringContaining("q=github"),
      ),
    );
    // One move for the rested text, not one a letter.
    expect(nav.shallow.replace).toHaveBeenCalledTimes(1);
  });

  it("reads the search from the URL, and sends it with the other filters", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show("?q=repos&result=blocked");
    await screen.findByRole("table");
    expect(screen.getByRole("searchbox")).toHaveValue("repos");
    expect(activityApi.list.mock.calls[0]?.[0]).toMatchObject({
      q: "repos",
      result: "blocked",
    });
  });

  it("says so when the search finds nothing", async () => {
    activityApi.list.mockResolvedValue(page([]));
    show("?q=nothing");
    expect(
      await screen.findByText("No request matches this search."),
    ).toBeVisible();
  });

  // A session is found by typing its name: no list to pick one from.
  it("takes the room up to the filters, on one line with a session's mark", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show();
    await screen.findByRole("table");
    // From a tablet up its box has no width of its own: it grows from the
    // width a list's search has, so no gap is left before the filters.
    const box = screen
      .getByRole("searchbox", { name: "Search requests" })
      .closest('[data-slot="input-group"]')?.parentElement;
    expect(box).toHaveClass("sm:grow", "sm:basis-72");
    expect(box).not.toHaveClass("sm:w-72");
    // The line it shares with a session's mark does not wrap there: the
    // search gives way to the mark, and the filters stay on the line.
    expect(box?.parentElement).toHaveClass("sm:flex-nowrap");
  });

  it("has no list of sessions to pick from, and reads no session", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show();
    await screen.findByRole("table");
    expect(
      screen.queryByRole("combobox", { name: "Agent session" }),
    ).toBeNull();
    expect(sessionsApi.get).not.toHaveBeenCalled();
  });
});

describe("a log a link narrowed to one session", () => {
  it("names the session beside the search, and a press shows every session's", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show("?session=a1");
    await screen.findByRole("table");
    expect(activityApi.list.mock.calls[0]?.[0]).toMatchObject({
      session: "a1",
    });
    const mark = await screen.findByRole("button", {
      name: "Showing one session's requests: Prod bot. Show every session's",
    });
    // The session is read by its id for its name.
    expect(sessionsApi.get.mock.calls).toEqual([["a1"]]);
    await userEvent.click(mark);
    const moved = nav.shallow.push.mock.calls.at(-1)?.[0] ?? "";
    expect(moved).not.toContain("session=");
  });

  it("names a session of any age, even with no request to show", async () => {
    // An old session: past any first page of names, and nothing in range.
    activityApi.list.mockResolvedValue(page([]));
    sessionsApi.get.mockResolvedValue(
      aSession({ id: "a1", name: "Nightly import" }),
    );
    show("?session=a1");
    expect(
      await screen.findByRole("button", {
        name: "Showing one session's requests: Nightly import. Show every session's",
      }),
    ).toHaveTextContent("Nightly import");
  });

  it("holds the name's room while it is read, with no word that changes", async () => {
    activityApi.list.mockResolvedValue(page([]));
    sessionsApi.get.mockReturnValue(new Promise(() => {}));
    show("?session=a1");
    const mark = await screen.findByRole("button", {
      name: /^Showing one session's requests/,
    });
    expect(mark).not.toHaveTextContent("One session");
    expect(mark.querySelector('[data-slot="skeleton"]')).not.toBeNull();
  });

  it("a session that is gone keeps the name its requests carry, or says One session", async () => {
    sessionsApi.get.mockRejectedValue(refusal(404));
    activityApi.list.mockResolvedValue(page([row(1)]));
    const { unmount } = show("?session=a1");
    expect(
      await screen.findByRole("button", {
        name: "Showing one session's requests: Prod bot. Show every session's",
      }),
    ).toBeInTheDocument();
    unmount();

    activityApi.list.mockResolvedValue(page([]));
    show("?session=a1");
    expect(
      await screen.findByRole("button", {
        name: "Showing one session's requests: One session. Show every session's",
      }),
    ).toHaveTextContent("One session");
  });
});

describe("the request log", () => {
  it("shows Time, Session, Method, Endpoint with its provider's mark, Status, Result and Latency, with names and links", async () => {
    activityApi.list.mockResolvedValue(
      page([
        row(1),
        row(2, {
          sessionName: null,
          sessionId: "agent_0123456789",
          method: "POST",
          host: "api.anthropic.com",
          path: "/v1/messages",
          provider: "anthropic",
          status: 429,
          latencyMs: 130,
          result: "blocked",
          serviceIds: [],
          services: [],
        }),
        row(3, {
          host: "internal.example.com:443",
          path: "/health",
          provider: "",
          status: 502,
          result: null,
        }),
        // Ids the caller may not see named: never an id in the table.
        row(4, { result: "approval", serviceIds: ["x1", "x2"], services: [] }),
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
      "Session",
      "Method",
      "Endpoint",
      "Status",
      "Result",
      "Latency",
    ]);
    // No link to the vault: the page is the vault's.
    expect(
      within(table)
        .getAllByRole("link")
        .filter((link) => link.getAttribute("href") === "/o/o1/v/v1/activity"),
    ).toEqual([]);
    expect(
      within(table).getAllByRole("link", { name: "Prod bot" })[0],
    ).toHaveAttribute("href", "/o/o1/v/v1/sessions?open=a1");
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
    // The provider's mark is named for a screen reader: the app of the
    // catalogue, once loaded.
    await waitFor(() =>
      expect(within(table).getAllByText("GitHub").length).toBeGreaterThan(0),
    );
    // An LLM provider by its name; a provider nobody names, by its host.
    expect(within(table).getByText("Anthropic")).toBeVisible();
    expect(
      within(table).getAllByText("internal.example.com").length,
    ).toBeGreaterThan(0);
    // Status numbers, coloured by class: 2xx quiet, 4xx plain, 5xx red.
    expect(within(table).getAllByText("200")[0]).toHaveClass(
      "text-muted-foreground",
    );
    expect(within(table).getByText("429")).toHaveClass("text-foreground");
    expect(within(table).getByText("502")).toHaveClass("text-destructive");
    expect(within(table).getByText("130ms")).toBeVisible();
    // A removed session: its short id, never a dead link.
    expect(within(table).getByText("Removed session agent_01…")).toBeVisible();
    // The Result column: a badge where the gateway stepped in, "Allowed"
    // in quiet words where it let the request through, and nothing for an
    // older row with no result. No Service column: no service id.
    expect(within(table).getByText("Blocked")).toHaveAttribute(
      "data-variant",
      "never",
    );
    expect(within(table).getByText("Asked for approval")).toHaveAttribute(
      "data-variant",
      "ask",
    );
    const allowed = within(table).getAllByText("Allowed");
    expect(allowed.length).toBeGreaterThan(0);
    for (const word of allowed) {
      expect(word).toHaveClass("text-muted-foreground");
      expect(word).not.toHaveAttribute("data-variant");
    }
    expect(within(table).queryByText("Not recorded")).toBeNull();
    expect(within(table).queryByText(/x1|x2/)).toBeNull();
    expect(activityApi.list).toHaveBeenCalledWith({ vault: "v1" }, null);
  });

  it("shows the picture of what started each session, named, in every row", async () => {
    const machine = (name: string, deleted = false) => ({
      person: null,
      identity: {
        id: `id-${name}`,
        name,
        kind: "machine" as const,
        paused: false,
        deleted,
      },
      mcpApp: null,
    });
    activityApi.list.mockResolvedValue(
      page([
        row(1),
        row(2, { sessionStartedBy: machine("ci-runner") }),
        row(3, { sessionStartedBy: machine("old-ci", true) }),
        row(4, {
          sessionStartedBy: { person: null, identity: null, mcpApp: null },
        }),
        // The session is gone, and who started it with it.
        row(5, { sessionName: null, sessionStartedBy: null }),
      ]),
    );
    show();
    const table = await screen.findByRole("table");
    const cells = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((line) => within(line).getAllByRole("cell")[1]!);
    expect(
      cells.map((cell) =>
        within(cell).getByRole("img").getAttribute("aria-label"),
      ),
    ).toEqual([
      "Started by: Ada Lovelace",
      "Started by: ci-runner",
      "Started by: old-ci, deleted",
      "Started by: A removed account",
      "Started by: not known",
    ]);
    // The name still cuts short beside it, and stays the row's link.
    const name = within(cells[0]!).getByRole("link", { name: "Prod bot" });
    expect(name.parentElement).toHaveClass("min-w-0", "truncate");
  });

  it("a held request says how it ended: Approved, Denied, Ran out or Cancelled, and Asked for approval while that is not known", async () => {
    activityApi.list.mockResolvedValue(
      page([
        row(1, { result: "approval", approval: "approved" }),
        row(2, { result: "approval", approval: "denied", status: 403 }),
        row(3, { result: "approval", approval: "expired", status: 403 }),
        row(4, { result: "approval", approval: null }),
        row(5, { result: "blocked", status: 403 }),
        // Cancelled by its agent: nothing was sent, so it keeps its 202.
        row(6, { result: "approval", approval: "cancelled", status: 202 }),
      ]),
    );
    show();
    const table = await screen.findByRole("table");
    const badges = [...table.querySelectorAll("tbody [data-slot=badge]")]
      .map((badge) => [badge.textContent, badge.getAttribute("data-variant")])
      .filter(([, variant]) => variant !== "outline");
    expect(badges).toEqual([
      ["Approved", "allow"],
      ["Denied", "never"],
      ["Ran out", "ask"],
      ["Asked for approval", "ask"],
      ["Blocked", "never"],
      ["Cancelled", "ask"],
    ]);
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
    expect(activityApi.list).toHaveBeenCalledWith(
      { vault: "v1", result: "blocked" },
      null,
    );
  });

  it("reads every filter from the URL, and a filter change starts the list over", async () => {
    activityApi.list.mockResolvedValue(page([row(1)], "c2"));
    show(
      "?session=a1&result=approval&time=day&from=2026-11-25T10%3A00%3A00.000Z&cursor=c9",
    );
    await screen.findByRole("table");
    expect(activityApi.list).toHaveBeenCalledWith(
      {
        vault: "v1",
        session: "a1",
        result: "approval",
        from: "2026-11-25T10:00:00.000Z",
      },
      "c9",
    );
    await userEvent.click(screen.getByRole("combobox", { name: "Result" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "Rate limited" }),
    );
    const url = new URL(nav.shallow.push.mock.lastCall?.[0] ?? "", "http://x");
    expect(url.pathname).toBe("/o/o1/v/v1/activity");
    expect(url.searchParams.get("result")).toBe("rate_limited");
    expect(url.searchParams.get("session")).toBe("a1");
    expect(url.searchParams.has("vault")).toBe(false);
    expect(url.searchParams.has("cursor")).toBe(false);
    // A filter is a place Back returns to.
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    // In place: a navigation would fetch the page's server render again.
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
  });

  it("shows a range of days from a link by its days, and a picked span drops its end", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show(
      "?time=range&from=2026-11-26T00%3A00%3A00.000Z&to=2026-11-26T23%3A59%3A59.999Z",
    );
    await screen.findByRole("table");
    expect(activityApi.list).toHaveBeenCalledWith(
      {
        vault: "v1",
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
    const url = new URL(nav.shallow.push.mock.lastCall?.[0] ?? "", "http://x");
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
      { vault: "v1", from: "2026-11-25T10:00:00.000Z" },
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
      const url = new URL(
        nav.shallow.push.mock.lastCall?.[0] ?? "",
        "http://x",
      );
      expect(url.searchParams.get("time")).toBe("hour");
      expect(url.searchParams.get("from")).toBe("2026-11-26T11:00:00.000Z");
      await waitFor(() =>
        expect(activityApi.list).toHaveBeenLastCalledWith(
          { vault: "v1", from: "2026-11-26T11:00:00.000Z" },
          null,
        ),
      );
      // Any time drops both.
      await userEvent.click(screen.getByRole("combobox", { name: "Time" }));
      await userEvent.click(
        await screen.findByRole("option", { name: "Any time" }),
      );
      expect(nav.shallow.push.mock.lastCall?.[0]).toBe("/o/o1/v/v1/activity");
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
    expect(nav.shallow.push).toHaveBeenLastCalledWith(
      "/o/o1/v/v1/activity?cursor=c2",
    );
    expect(await screen.findByText("Showing 51")).toBeVisible();
    await userEvent.click(screen.getByRole("link", { name: /previous/i }));
    expect(nav.shallow.push).toHaveBeenLastCalledWith("/o/o1/v/v1/activity");
    // A page of the list is a place Back returns to.
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    // In place, as a filter is.
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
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
    ).toHaveAttribute("href", "/o/o1/v/v1/activity");
  });

  it("shows a failure with its request id, and Try again reads it again", async () => {
    // The hook tries a 500 twice, a second apart, before it shows it.
    activityApi.list.mockRejectedValue(refusal(500));
    show();
    expect(await screen.findByText("req-9", { exact: false })).toBeVisible();
    activityApi.list.mockResolvedValue(page([row(1)]));
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(await screen.findByRole("table")).toBeVisible();
  });

  it("keeps its rows when one read behind them fails, and shows the next one's", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    const { readAgain } = show();
    await screen.findByText("/repos/1");

    activityApi.list.mockRejectedValue(refusal(500));
    await readAgain();
    expect(screen.getByText("/repos/1")).toBeVisible();
    expect(screen.queryByText("Could not load the requests")).toBeNull();

    activityApi.list.mockResolvedValue(page([row(2), row(1)]));
    await readAgain();
    expect(await screen.findByText("/repos/2")).toBeVisible();
  });

  describe("under a pointer on its way to a row", () => {
    const paths = () =>
      screen.getAllByText(/^\/repos\//).map((path) => path.textContent);

    /** A log of one row, with the pointer on it as another one lands. */
    const pointedAtAsOneLands = async () => {
      activityApi.list.mockResolvedValue(page([row(1)]));
      const shown = show();
      await screen.findByText("/repos/1");
      clockStopped(() => fireEvent.pointerMove(screen.getByText("41ms")));
      activityApi.list.mockResolvedValue(
        page([row(2), row(1, { latencyMs: 42 })]),
      );
      await shown.readAgain();
      expect(await screen.findByText("42ms")).toBeVisible();
      return shown;
    };

    it("keeps its rows in place, each with its newest answer, until the pointer leaves", async () => {
      await pointedAtAsOneLands();
      expect(paths()).toEqual(["/repos/1"]);

      fireEvent.pointerLeave(screen.getByText("42ms").closest("tbody")!);
      expect(paths()).toEqual(["/repos/2", "/repos/1"]);
    });

    it("keeps them too when a whole page of newer requests came in", async () => {
      const { readAgain } = await pointedAtAsOneLands();
      activityApi.list.mockResolvedValue(page([row(8), row(9)]));
      await readAgain();
      expect(paths()).toEqual(["/repos/1"]);
    });

    it("draws another list at once, though it has the same row", async () => {
      await pointedAtAsOneLands();
      activityApi.list.mockResolvedValue(page([row(9), row(1)]));
      // Back, or a filter from the keyboard: the pointer has not left.
      act(() => nav.shallow.push("?result=blocked"));
      expect(await screen.findByText("/repos/9")).toBeVisible();
      expect(paths()).toEqual(["/repos/9", "/repos/1"]);
    });
  });

  it("takes its rows away once the API refuses them", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    const { readAgain } = show();
    await screen.findByText("/repos/1");

    activityApi.list.mockRejectedValue(refusal(403));
    await readAgain();
    expect(
      await screen.findByText("Could not load the requests"),
    ).toBeVisible();
    expect(screen.queryByText("/repos/1")).toBeNull();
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

/** A page of the vault's own services: the link asks only for their ids. */
const own = (ids: string[]) => ({
  data: ids.map((id) => ({ id })),
  nextCursor: null,
});

describe("a request's details", () => {
  beforeEach(() => {
    sharedSeam.options = [];
    sharedSeam.failed = false;
    sharedSeam.canOpen = false;
    // The vault's own services: the row's GitHub is one of them.
    servicesApi.list.mockReset().mockResolvedValue(own(["svc1"]));
  });

  it("a service that is not the vault's own is text for a member, and links to the organization's page for an admin", async () => {
    // The row names a shared service: the vault's own list does not have it.
    servicesApi.list.mockResolvedValue(own([]));
    sharedSeam.options = [
      {
        id: "svc1",
        kind: "app",
        app: "github",
        name: "GitHub",
        state: "ready",
        permissionSummary: aSummary(),
        shared: { usable: true },
      },
    ];
    activityApi.list.mockResolvedValue(page([row(1)]));
    const first = show();
    await screen.findByRole("table");
    await userEvent.click(await screen.findByText("41ms"));
    const dialog = await screen.findByRole("dialog");
    expect(fact(dialog, "Service")).toHaveTextContent("GitHub");
    expect(within(dialog).queryByRole("link", { name: "GitHub" })).toBeNull();
    first.unmount();

    sharedSeam.canOpen = true;
    show();
    await screen.findByRole("table");
    await userEvent.click(await screen.findByText("41ms"));
    expect(
      await within(await screen.findByRole("dialog")).findByRole("link", {
        name: "GitHub",
      }),
    ).toHaveAttribute("href", "/o/o1/settings/shared-services/svc1");
  });

  it("a service neither list has is text: never a link that could be Not found", async () => {
    servicesApi.list.mockResolvedValue(own([]));
    activityApi.list.mockResolvedValue(page([row(1)]));
    show();
    await screen.findByRole("table");
    await userEvent.click(await screen.findByText("41ms"));
    const dialog = await screen.findByRole("dialog");
    expect(fact(dialog, "Service")).toHaveTextContent("GitHub");
    expect(within(dialog).queryByRole("link", { name: "GitHub" })).toBeNull();
  });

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
      await within(dialog).findByRole("link", { name: "GitHub" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services?open=svc1");
    expect(fact(dialog, "Provider")).toHaveTextContent("GitHub");
    expect(
      within(dialog).getByRole("link", { name: "Prod bot" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/sessions?open=a1");
    // In words, where the log has only a picture.
    expect(fact(dialog, "Started by")).toHaveTextContent("Ada Lovelace");
    // No Vault fact: the page is the vault's.
    expect(within(dialog).queryByText("Vault", { selector: "dt" })).toBeNull();
    expect(fact(dialog, "Latency")).toHaveTextContent("41ms");
    // To the second, whatever the zone the test runs in: UTC is always one
    // of its lines.
    expect(fact(dialog, "Time")).toHaveTextContent("26 Nov 2026, 10:00:00 UTC");
  });

  it("says what the gateway did, leaves out a fact the row lacks, and never links a removed session", async () => {
    activityApi.list.mockResolvedValue(
      page([
        row(2, {
          sessionName: null,
          sessionStartedBy: null,
          sessionId: "agent_0123456789",
          host: "internal.example.com:443",
          path: "",
          provider: "",
          status: 403,
          result: "blocked",
          serviceIds: ["x1"],
          services: [],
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
    // No service it may name, and a provider that would only repeat the host.
    expect(within(blocked).queryByText(/^Services?$/)).toBeNull();
    expect(within(blocked).queryByText("Provider")).toBeNull();
    expect(within(blocked).queryByText(/x1/)).toBeNull();
    expect(fact(blocked, "Session")).toHaveTextContent(
      "Removed session agent_01…",
    );
    expect(
      within(blocked).queryByRole("link", { name: /session/i }),
    ).toBeNull();
    // Who started it went with it: nothing to say, so no fact.
    expect(within(blocked).queryByText("Started by")).toBeNull();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await userEvent.click(screen.getByText("77ms"));
    const older = await screen.findByRole("dialog");
    expect(fact(older, "Result")).toHaveTextContent("Not recorded");
  });

  it("says how a held request ended, in the list's own words and colour", async () => {
    activityApi.list.mockResolvedValue(
      page([
        row(1, {
          result: "approval",
          approval: "denied",
          status: 403,
          latencyMs: 51,
        }),
        row(2, { result: "approval", approval: "approved", latencyMs: 52 }),
        row(3, {
          result: "approval",
          approval: "expired",
          status: 403,
          latencyMs: 53,
        }),
        row(4, { result: "approval", approval: null, latencyMs: 54 }),
        row(5, {
          result: "approval",
          approval: "cancelled",
          status: 202,
          latencyMs: 55,
        }),
      ]),
    );
    show();
    const table = await screen.findByRole("table");
    for (const [latency, words, variant] of [
      ["51ms", "Denied", "never"],
      ["52ms", "Approved", "allow"],
      ["53ms", "Ran out", "ask"],
      ["54ms", "Asked for approval", "ask"],
      ["55ms", "Cancelled", "ask"],
    ] as const) {
      await userEvent.click(within(table).getByText(latency));
      const dialog = await screen.findByRole("dialog");
      const result = fact(dialog, "Result");
      expect(result).toHaveTextContent(new RegExp(`^${words}$`));
      expect(within(result).getByText(words)).toHaveAttribute(
        "data-variant",
        variant,
      );
      // The same words as the row it was opened from.
      expect(within(table).getByText(words)).toHaveAttribute(
        "data-variant",
        variant,
      );
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
  });

  it("says who approved or denied a held request, in the log and in its details", async () => {
    activityApi.list.mockResolvedValue(
      page([
        row(1, {
          result: "approval",
          approval: "approved",
          answeredBy: { person: "Dana Levi", left: false },
          latencyMs: 51,
        }),
        row(2, {
          result: "approval",
          approval: "denied",
          answeredBy: { person: "Sam Ortiz", left: true },
          latencyMs: 52,
        }),
        row(3, {
          result: "approval",
          approval: "approved",
          answeredBy: { person: null, left: true },
          latencyMs: 53,
        }),
        // Who answered is not known, and nobody answered: no such line.
        row(4, { result: "approval", approval: "approved", latencyMs: 54 }),
        row(5, { result: "approval", approval: "expired", latencyMs: 55 }),
      ]),
    );
    show();
    const table = await screen.findByRole("table");
    for (const [latency, term, words] of [
      ["51ms", "Approved by", "Dana Levi"],
      ["52ms", "Denied by", "Sam Ortiz (left)"],
      ["53ms", "Approved by", "A former member"],
      ["54ms", null, null],
      ["55ms", null, null],
    ] as const) {
      const cell = within(table).getByText(latency);
      if (words) expect(cell.closest("tr")).toHaveTextContent(words);
      await userEvent.click(cell);
      const dialog = await screen.findByRole("dialog");
      if (term) expect(fact(dialog, term)).toHaveTextContent(words);
      else
        expect(
          within(dialog).queryByText(/^(Approved|Denied) by$/, {
            selector: "dt",
          }),
        ).toBeNull();
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
  });

  it("follows a held request that is answered while they are open, even once its row is off the page", async () => {
    const held = row(1, { result: "approval", status: 202 });
    activityApi.list.mockResolvedValue(page([held]));
    const { readAgain } = show();
    await screen.findByRole("table");
    await userEvent.click(screen.getByText("41ms"));
    const dialog = await screen.findByRole("dialog");
    expect(fact(dialog, "Result")).toHaveTextContent("Asked for approval");

    // Newer requests fill the page, and then it is answered.
    let now = held;
    activityApi.list.mockImplementation(async ({ from }) =>
      page(from === held.createdAt ? [now] : [row(3), row(2)]),
    );
    await readAgain();
    expect(fact(dialog, "Result")).toHaveTextContent("Asked for approval");
    now = row(1, { result: "approval", approval: "approved" });
    await readAgain();
    await waitFor(() =>
      expect(fact(dialog, "Result")).toHaveTextContent("Approved"),
    );
    expect(fact(dialog, "Status")).toHaveTextContent("200");
    expect(activityApi.list).toHaveBeenLastCalledWith(
      {
        vault: "v1",
        session: "a1",
        result: "approval",
        from: held.createdAt,
        to: held.createdAt,
      },
      null,
    );
  });

  it("reads nothing more of a request that is over", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show();
    await screen.findByRole("table");
    await userEvent.click(screen.getByText("41ms"));
    await screen.findByRole("dialog");
    expect(activityApi.list).toHaveBeenCalledTimes(1);
  });

  it("holds the log still behind them, so closing finds their row where it was", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    const { readAgain } = show();
    await screen.findByRole("table");
    await userEvent.click(screen.getByText("41ms"));
    const dialog = await screen.findByRole("dialog");

    activityApi.list.mockResolvedValue(page([row(2), row(1)]));
    await readAgain();
    expect(screen.queryByText("/repos/2")).toBeNull();

    clockStopped(() => fireEvent.keyDown(dialog, { key: "Escape" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Details of GET api.github.com/repos/1",
        }),
      ).toHaveFocus(),
    );
    expect(screen.queryByText("/repos/2")).toBeNull();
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
    const session = within(table).getByRole("link", { name: "Prod bot" });
    // The link's own navigation is not under test here.
    session.addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(session);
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
    show();
    expect(await screen.findByText("Loading requests")).toBeInTheDocument();
    const skeleton = screen.getByRole("table", { hidden: true });
    expect(
      within(skeleton)
        .getAllByRole("columnheader", { hidden: true })
        .map((cell) => cell.textContent),
    ).toEqual([
      "Time",
      "Session",
      "Method",
      "Endpoint",
      "Status",
      "Result",
      "Latency",
    ]);
  });
});

describe("a vault's Activity", () => {
  it("reads this vault's log only, with no Vault filter or column", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    show();
    const table = await screen.findByRole("table");
    expect(activityApi.list).toHaveBeenCalledWith({ vault: "v1" }, null);
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual([
      "Time",
      "Session",
      "Method",
      "Endpoint",
      "Status",
      "Result",
      "Latency",
    ]);
    expect(screen.queryByRole("combobox", { name: "Vault" })).toBeNull();
    // With no Vault filter, the log never reads the vaults' names.
    expect(usageApi.vaultNames).not.toHaveBeenCalled();
    // Its details leave out the vault too, and keep the session.
    await userEvent.click(within(table).getByText("41ms"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText("Vault", { selector: "dt" })).toBeNull();
    expect(fact(dialog, "Session")).toHaveTextContent("Prod bot");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("combobox", { name: "Result" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "Blocked" }),
    );
    expect(nav.shallow.push).toHaveBeenLastCalledWith(
      "/o/o1/v/v1/activity?result=blocked",
    );
  });

  it("a ?vault= in the URL cannot widen the page to another vault", async () => {
    activityApi.list.mockResolvedValue(page([]));
    show("?vault=v2");
    expect(await screen.findByText("No requests yet")).toBeVisible();
    expect(activityApi.list).toHaveBeenCalledWith({ vault: "v1" }, null);
  });
});

describe("a session's own log (a narrow place)", () => {
  const showNarrow = () => {
    nav.start("");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={client}>
        <ActivityLog
          orgId="o1"
          vaultId="v1"
          fixedSession="a1"
          paramPrefix="log"
          compact
        />
      </QueryClientProvider>,
    );
  };

  it("has no Method column: the method stands before the path", async () => {
    activityApi.list.mockResolvedValue(
      page([row(1, { method: "DELETE", path: "/repos/1" })]),
    );
    showNarrow();
    const table = await screen.findByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toEqual(["Time", "Endpoint", "Status", "Result"]);
    // One cell a column, in the rows too.
    const [, line] = within(table).getAllByRole("row");
    expect(within(line!).getAllByRole("cell")).toHaveLength(4);
    // The method is read with the path, and the request is still named
    // whole for a screen reader.
    const details = within(table).getByRole("button", {
      name: "Details of DELETE api.github.com/repos/1",
    });
    expect(details).toHaveTextContent("api.github.comDELETE /repos/1");
  });

  /** The service's mark in a log: its tile, found by the name a screen
   *  reader hears. */
  const markOf = async (table: HTMLElement) => {
    const name = await within(table).findByText("GitHub", {
      selector: ".sr-only",
    });
    return name.parentElement!;
  };

  it("draws a smaller service mark than the full log does", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    const narrow = showNarrow();
    const small = await markOf(await screen.findByRole("table"));
    expect(small).toHaveClass("size-5");
    expect(small).not.toHaveClass("size-6");
    await waitFor(() =>
      expect(small.querySelector("img")).toHaveAttribute("width", "12"),
    );
    narrow.unmount();

    // The full log keeps the size it had.
    show();
    const usual = await markOf(await screen.findByRole("table"));
    expect(usual).toHaveClass("size-6");
    expect(usual).not.toHaveClass("size-5");
    await waitFor(() =>
      expect(usual.querySelector("img")).toHaveAttribute("width", "14"),
    );
  });

  it("draws those same columns, and a row's own endpoint, while the first page loads", async () => {
    activityApi.list.mockReturnValue(new Promise(() => {}));
    showNarrow();
    expect(await screen.findByText("Loading requests")).toBeInTheDocument();
    const skeleton = screen.getByRole("table", { hidden: true });
    const names = within(skeleton).getAllByRole("columnheader", {
      hidden: true,
    });
    expect(names.map((cell) => cell.textContent)).toEqual([
      "Time",
      "Endpoint",
      "Status",
      "Result",
    ]);
    // Result is as wide as the full log's, room for its widest badge: a
    // page with one lands without moving a column.
    expect(names[3]).toHaveClass("w-40");
    const [, line] = within(skeleton).getAllByRole("row", { hidden: true });
    const cells = within(line!).getAllByRole("cell", { hidden: true });
    expect(cells).toHaveLength(4);
    // The narrow row's smaller mark, and its host over the path at their
    // height (a small line over an xs one), so the rows land in place.
    const square = cells[1]!.querySelector("[data-slot=skeleton]");
    expect(square).toHaveClass("size-5");
    expect(square?.nextElementSibling).toHaveClass("h-9");
  });
});

describe("the log over every vault (Usage's Activity)", () => {
  const showAll = (
    search = "",
    sessionHref?: (sessionId: string) => string,
  ) => {
    nav.start(search);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={client}>
        <ActivityLog orgId="o1" sessionHref={sessionHref} />
      </QueryClientProvider>,
    );
  };

  it("opens a session's panel in place from its name, in the log and in a request's details", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    // As the page's own link does: the filters stay, the panel opens.
    const panel = "/o/o1/usage/activity?vault=v1&open=a1";
    showAll(
      "?vault=v1",
      (sessionId) => `/o/o1/usage/activity?vault=v1&open=${sessionId}`,
    );
    const table = await screen.findByRole("table");
    const name = within(table).getByRole("link", { name: "Prod bot" });
    expect(name).toHaveAttribute("href", panel);
    await userEvent.click(name);
    expect(nav.shallow.push).toHaveBeenCalledWith(panel);
    expect(nav.router.push).not.toHaveBeenCalled();
    // No request's details opened under the panel.
    expect(screen.queryByRole("dialog")).toBeNull();

    nav.shallow.push.mockClear();
    await userEvent.click(
      within(await screen.findByRole("table")).getByRole("button", {
        name: /^Details of GET/,
      }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(
      within(dialog).getByRole("link", { name: "Prod bot" }),
    );
    expect(nav.shallow.push).toHaveBeenCalledWith(panel);
    // The details close first: the panel is not opened under them.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("reads every vault's requests, names each row's vault, and has a Vault filter", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    showAll();
    const table = await screen.findByRole("table");
    // No vault asked for: the API answers every vault the person can use.
    expect(activityApi.list).toHaveBeenCalledWith({}, null);
    expect(await within(table).findByText("Engineering")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Vault" })).toHaveTextContent(
      "All vaults",
    );
  });

  it("keeps room for each row's vault while the first page and the names load", async () => {
    let answer: (names: Named[]) => void = () => {};
    usageApi.vaultNames.mockReturnValue(
      new Promise((resolve) => (answer = resolve)),
    );
    let log: (rows: ReturnType<typeof page>) => void = () => {};
    activityApi.list.mockReturnValue(new Promise((resolve) => (log = resolve)));
    // The session cell's bars: its picture, and one for each line.
    const bars = () =>
      screen
        .getAllByRole("cell", { hidden: true })[1]!
        .querySelectorAll("[data-slot=skeleton]");
    showAll();
    expect(await screen.findByText("Loading requests")).toBeInTheDocument();
    expect(bars()).toHaveLength(3);

    // The rows are here before the names: the line is empty, not missing.
    log(page([row(1)]));
    const name = await screen.findByRole("link", { name: "Prod bot" });
    expect(name.nextElementSibling).toHaveClass("min-h-4");
    expect(name.nextElementSibling).toBeEmptyDOMElement();
    answer([{ id: "v1", name: "Engineering" }]);
    await waitFor(() =>
      expect(name.nextElementSibling).toHaveTextContent("Engineering"),
    );
  });

  it("draws no vault's line where the log is one vault's", async () => {
    activityApi.list.mockReturnValue(new Promise(() => {}));
    showAll("?vault=v1");
    expect(await screen.findByText("Loading requests")).toBeInTheDocument();
    expect(
      screen
        .getAllByRole("cell", { hidden: true })[1]!
        .querySelectorAll("[data-slot=skeleton]"),
    ).toHaveLength(2);
  });

  it.each(["", "?vault=v1"])(
    "loads as one picture whether the log is awaited or what waits is (%j)",
    (search) => {
      approvalsApi.list.mockReturnValue(new Promise(() => {}));
      activityApi.list.mockReturnValue(new Promise(() => {}));
      const picture = (waiting: boolean) => {
        nav.start(search);
        const { unmount } = render(
          <QueryClientProvider client={new QueryClient()}>
            <ActivityLog orgId="o1" waiting={waiting} />
          </QueryClientProvider>,
        );
        const table = screen.getByRole("table", { hidden: true }).outerHTML;
        unmount();
        return table;
      };
      expect(picture(true)).toBe(picture(false));
      expect(approvalsApi.list).toHaveBeenCalledOnce();
    },
  );

  it("keeps to the vault in ?vault=, and no row repeats its name", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    showAll("?vault=v1&session=a1");
    const table = await screen.findByRole("table");
    expect(activityApi.list).toHaveBeenCalledWith(
      { vault: "v1", session: "a1" },
      null,
    );
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Vault" })).toHaveTextContent(
        "Engineering",
      ),
    );
    expect(within(table).queryByText("Engineering")).toBeNull();
  });

  it("names a request's vault in its details, linked to the vault, just before its session", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    showAll();
    const table = await screen.findByRole("table");
    await within(table).findByText("Engineering");
    await userEvent.click(within(table).getByText("41ms"));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByRole("link", { name: "Engineering" }),
    ).toHaveAttribute("href", "/o/o1/v/v1");
    const terms = within(dialog)
      .getAllByRole("term")
      .map((term) => term.textContent);
    expect(terms.indexOf("Session")).toBe(terms.indexOf("Vault") + 1);
    // The names the Vault filter read: the details ask for none of their own.
    expect(usageApi.vaultNames).toHaveBeenCalledTimes(1);
  });

  it("still names the vault in a request's details when the Vault filter keeps the log to it", async () => {
    activityApi.list.mockResolvedValue(page([row(1)]));
    showAll("?vault=v1");
    const table = await screen.findByRole("table");
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Vault" })).toHaveTextContent(
        "Engineering",
      ),
    );
    await userEvent.click(within(table).getByText("41ms"));
    const dialog = await screen.findByRole("dialog");
    expect(fact(dialog, "Vault")).toHaveTextContent("Engineering");
  });

  it("names a vault past the first page of names by its short id, still linked", async () => {
    activityApi.list.mockResolvedValue(
      page([row(1, { vaultId: "vault-far-down-the-list" })]),
    );
    showAll();
    const table = await screen.findByRole("table");
    await userEvent.click(within(table).getByText("41ms"));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByRole("link", { name: "vault-fa…" }),
    ).toHaveAttribute("href", "/o/o1/v/vault-far-down-the-list");
  });
});
