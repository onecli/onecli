// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  AgentSessionListQuery,
  AgentSessionSummary,
  ChangeAgentSession,
  StartAgentSession,
  StartedAgentSession,
} from "@/lib/api/v2-agent-sessions";
import type { App } from "@/lib/api/v2-apps";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";
import type { Vault } from "@/lib/api/v2-vaults";
import { stubMatchMedia } from "@/test/match-media";

// The address the screen reads and moves. Its two ways to move are kept
// apart: the router loads a page, the shallow pair moves in place.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(
    nav,
    "/o/o1/v/v1/sessions",
  ),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The panel's log has its own tests: here only that the panel shows it.
vi.mock("@/lib/screens/activity/activity-log", () => ({
  ActivityLog: () => <p>the session&apos;s log</p>,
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
    complete: !sharedSeam.failed,
  }),
  useCanOpenSharedServices: () => sharedSeam.canOpen,
}));
const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);
const sessionsApi = vi.hoisted(() => ({
  list: vi.fn<
    (query: AgentSessionListQuery) => Promise<V2Page<AgentSessionSummary>>
  >(),
  get: vi.fn<(id: string) => Promise<AgentSession>>(),
  start: vi.fn<(body: StartAgentSession) => Promise<StartedAgentSession>>(),
  change:
    vi.fn<(id: string, body: ChangeAgentSession) => Promise<AgentSession>>(),
  end: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));
// The vault's paired secret managers. None, unless a test pairs one.
const sourcesApi = vi.hoisted(() => ({
  list: vi.fn(
    async (): Promise<
      import("@/lib/api/v2-client").V2Page<
        import("@/lib/api/v2-sources").VaultSource
      >
    > => ({ data: [], nextCursor: null }),
  ),
}));
vi.mock("@/lib/api/v2-sources", () => sourcesApi);
const servicesApi = vi.hoisted(() => ({
  list: vi.fn<
    (vaultId: string, cursor?: string | null) => Promise<V2Page<Service>>
  >(),
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  ...servicesApi,
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: vi.fn(
    async (): Promise<V2Page<App>> => ({ data: [], nextCursor: null }),
  ),
}));

const { VaultSessionsScreen } = await import("./vault-sessions-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aSession, aSessionSummary } =
  await import("@/lib/screens/sessions/session-fixtures");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { QUERY_STALE_MS } = await import("@/providers/query-provider");

// Built from parts: a scanner reads the shape, not the word "planted".
const TOKEN = ["oc", "agent", "PLANTED-do-not-keep-0000000000"].join("_");

const ENGINEERING: Vault = aVault({
  serviceCount: 2,
});

const service = (n: number, over: Partial<Service> = {}): Service =>
  aService({ id: `svc${n}`, name: `Service ${n}`, ...over });

const refusal = (status: number, message = "from the api") =>
  new V2ApiError({
    status,
    code: null,
    message,
    details: [],
    requestId: "req-7",
  });

const page = <T,>(data: T[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const show = (search = "") => {
  nav.start(search);
  const client = new QueryClient({
    // The list tries a server error once more, by its own rule: at once.
    defaultOptions: {
      queries: {
        retry: false,
        retryDelay: 0,
        // As the app's client: a page under its screen reads fresh.
        staleTime: QUERY_STALE_MS,
      },
    },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <VaultSessionsScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
  return { client, ...view };
};

beforeEach(() => {
  stubMatchMedia();
  for (const fn of Object.values(sessionsApi)) fn.mockReset();
  sessionsApi.list.mockResolvedValue(page<AgentSessionSummary>([]));
  servicesApi.list
    .mockReset()
    .mockResolvedValue(page([service(1), service(2)]));
  vaultsApi.get.mockReset().mockResolvedValue(ENGINEERING);
  nav.reset();
  sharedSeam.options = [];
  sharedSeam.failed = false;
  sharedSeam.canOpen = false;
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("a vault's Agent sessions", () => {
  it("shows a skeleton, then this vault's sessions from the URL's place", async () => {
    sessionsApi.list.mockResolvedValue(
      page([aSessionSummary({ id: "s1", name: "qa-7f3a" })]),
    );
    show("?q=qa&cursor=c2");
    expect(screen.getByText("Loading agent sessions")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Agent sessions" }),
    ).toBeInTheDocument();
    // The vault is the page's, never a filter. Every session unless the
    // URL says live. The search and the page of the list come from the URL.
    await waitFor(() =>
      expect(sessionsApi.list).toHaveBeenCalledWith(
        expect.objectContaining({
          vaultId: "v1",
          status: null,
          q: "qa",
          cursor: "c2",
        }),
      ),
    );
    expect(
      await screen.findByRole("link", { name: "qa-7f3a" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/sessions?q=qa&cursor=c2&open=s1");
    expect(screen.queryByRole("combobox", { name: "Vault" })).toBeNull();
  });

  it("is Not found for a vault the API will not answer for, and draws none of its sessions", async () => {
    vaultsApi.get.mockRejectedValue(refusal(404, "Vault not found."));
    sessionsApi.list.mockResolvedValue(
      page([aSessionSummary({ id: "s1", name: "qa-7f3a" })]),
    );
    show();
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("qa-7f3a")).toBeNull();
  });

  it("says who started each session and how, its services, and when it ends", async () => {
    sessionsApi.list.mockResolvedValue(
      page([
        aSessionSummary({ id: "s1", name: "release-bot" }),
        aSessionSummary({
          id: "s2",
          name: "night-run",
          startedBy: {
            via: "key",
            person: "Dana Levi",
            keyName: "CI key",
            yourKey: null,
            identity: null,
            mcpApp: null,
          },
        }),
      ]),
    );
    show();
    const row = (
      await screen.findByRole("link", { name: "release-bot" })
    ).closest("tr");
    if (!row) throw new Error("no row");
    // Who started it is on the session itself, not in the list.
    expect(screen.queryByText(/in the dashboard/)).toBeNull();
    expect(within(row).getByText("Active")).toBeInTheDocument();
    // Its services are icons, each named on hover with its provider, and
    // said in words to a screen reader. The catalogue here is empty, so
    // the app is named by its kind.
    expect(
      within(row).getByText(
        "2 services: API key: Stripe test key, Connected app: GitHub",
      ),
    ).toBeInTheDocument();
    expect(within(row).getByText("Never used")).toBeInTheDocument();
    expect(within(row).getByText("Until ended")).toBeInTheDocument();
    expect(
      screen.getAllByRole("columnheader").map((h) => h.textContent),
    ).toEqual([
      "Session",
      "Services",
      "Requests",
      "Created",
      "Expires",
      "Last used",
      "Status",
      "Actions",
    ]);
  });

  it("draws a session's name as text, never as markup or a link's address", async () => {
    const name = '<img src=x onerror="alert(1)">';
    sessionsApi.list.mockResolvedValue(
      page([aSessionSummary({ id: "s1", name })]),
    );
    show();
    const link = await screen.findByRole("link", { name });
    expect(link).toHaveAttribute("href", "/o/o1/v/v1/sessions?open=s1");
    expect(document.querySelector("img[src='x']")).toBeNull();
  });

  it("opens a session in a panel over the list, and closes it back to the list", async () => {
    sessionsApi.list.mockResolvedValue(
      page([aSessionSummary({ id: "s1", name: "qa-7f3a" })]),
    );
    sessionsApi.get.mockResolvedValue(aSession({ id: "s1", name: "qa-7f3a" }));
    show("?status=live");
    const row = (await screen.findByRole("link", { name: "qa-7f3a" })).closest(
      "tr",
    );
    if (!row) throw new Error("no row");
    // Anywhere on the row, not only its name.
    await userEvent.click(within(row).getByText("Active"));
    const panel = await screen.findByRole("dialog", { name: "Agent session" });
    expect(
      within(panel).getByRole("heading", { name: "qa-7f3a" }),
    ).toBeInTheDocument();
    // Activity first, the services in the second tab.
    expect(
      within(panel).getByRole("tab", { name: "Activity" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(within(panel).getByText("the session's log")).toBeInTheDocument();
    expect(
      within(panel).getByRole("tab", { name: "Services" }),
    ).toBeInTheDocument();
    // The list under it keeps its tab.
    expect(sessionsApi.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "live" }),
    );
    await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Agent session" }),
      ).toBeNull(),
    );
    expect(screen.getByRole("link", { name: "qa-7f3a" })).toBeInTheDocument();
  });

  it("closed, gives the keyboard back to the session's name that opened it", async () => {
    sessionsApi.list.mockResolvedValue(
      page([aSessionSummary({ id: "s1", name: "qa-7f3a" })]),
    );
    sessionsApi.get.mockResolvedValue(aSession({ id: "s1", name: "qa-7f3a" }));
    show();
    const link = await screen.findByRole("link", { name: "qa-7f3a" });
    link.focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: "Agent session" });
    expect(link).not.toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Agent session" }),
      ).toBeNull(),
    );
    expect(link).toHaveFocus();
  });

  it("a click on a row's services opens the panel on its Services tab", async () => {
    sessionsApi.list.mockResolvedValue(
      page([aSessionSummary({ id: "s1", name: "qa-7f3a" })]),
    );
    sessionsApi.get.mockResolvedValue(aSession({ id: "s1", name: "qa-7f3a" }));
    show();
    const row = (await screen.findByRole("link", { name: "qa-7f3a" })).closest(
      "tr",
    );
    if (!row) throw new Error("no row");
    await userEvent.click(
      within(row).getByText(/^2 services: .*Stripe test key, .*GitHub$/),
    );
    const panel = await screen.findByRole("dialog", { name: "Agent session" });
    expect(
      within(panel).getByRole("tab", { name: "Services" }),
    ).toHaveAttribute("aria-selected", "true");
    // Closed, the address names no tab: the next panel opens on Activity.
    await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(nav.state.search).toBe(""));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Agent session" }),
      ).toBeNull(),
    );
    // The same row, anywhere but its services: Activity again.
    await userEvent.click(within(row).getByText("Active"));
    const again = await screen.findByRole("dialog", { name: "Agent session" });
    expect(
      within(again).getByRole("tab", { name: "Activity" }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("a paused session is listed with a Paused badge and its menu", async () => {
    sessionsApi.list.mockResolvedValue(
      page([aSessionSummary({ id: "s1", name: "qa-7f3a", status: "paused" })]),
    );
    show();
    const row = (await screen.findByRole("link", { name: "qa-7f3a" })).closest(
      "tr",
    );
    if (!row) throw new Error("no row");
    expect(within(row).getByText("Paused")).toBeInTheDocument();
    expect(within(row).getByText("Until ended")).toBeInTheDocument();
    expect(
      within(row).getByRole("button", { name: "More actions for qa-7f3a" }),
    ).toBeInTheDocument();
  });

  const tabLinks = () =>
    within(screen.getByRole("navigation", { name: "Which sessions" }))
      .getAllByRole("link")
      .map((link) => [link.textContent, link.getAttribute("href")]);

  it("All sessions is open by default, and each tab opens at its first page with the search", async () => {
    sessionsApi.list.mockResolvedValue(page([aSessionSummary()]));
    show("?q=qa&cursor=c2");
    await screen.findByRole("link", { name: "qa-7f3a" });
    expect(tabLinks()).toEqual([
      ["All sessions", "/o/o1/v/v1/sessions?q=qa"],
      ["Active sessions", "/o/o1/v/v1/sessions?status=live&q=qa"],
    ]);
    expect(screen.getByRole("link", { name: "All sessions" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    // Every session: the API is asked for no status.
    expect(sessionsApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ vaultId: "v1", status: null }),
    );
  });

  it("Active sessions reads the sessions that are not over", async () => {
    sessionsApi.list.mockResolvedValue(page([aSessionSummary()]));
    show("?status=live");
    await screen.findByRole("link", { name: "qa-7f3a" });
    expect(sessionsApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ vaultId: "v1", status: "live" }),
    );
    expect(
      screen.getByRole("link", { name: "Active sessions" }),
    ).toHaveAttribute("aria-current", "page");
  });

  // The search is asked for a moment after the typing stops. A tab chosen
  // inside that moment takes the words in the box, cut as the search cuts
  // them, and not the address's older ones.
  it("the other tab takes a search still being typed, trimmed, and not the address's older one", async () => {
    sessionsApi.list.mockResolvedValue(page([aSessionSummary()]));
    show("?q=qa");
    await screen.findByRole("link", { name: "qa-7f3a" });
    const box = screen.getByRole("searchbox");
    await userEvent.clear(box);
    await userEvent.type(box, "dep ");
    expect(tabLinks()).toEqual([
      ["All sessions", "/o/o1/v/v1/sessions?q=dep"],
      ["Active sessions", "/o/o1/v/v1/sessions?status=live&q=dep"],
    ]);
  });

  it("lists the sessions that are over with why each stopped, and nothing that changes them", async () => {
    sessionsApi.list.mockResolvedValue(
      page([
        aSessionSummary({
          id: "s9",
          name: "old-run",
          status: "ended",
          endedAt: "2026-11-20T10:00:00.000Z",
        }),
        aSessionSummary({
          id: "s8",
          name: "timed-out",
          status: "expired",
          expiresAt: "2026-11-19T10:00:00.000Z",
        }),
      ]),
    );
    show();
    const rowOf = async (name: string) => {
      const row = (await screen.findByRole("link", { name })).closest("tr");
      if (!row) throw new Error(`no row for ${name}`);
      return within(row);
    };
    // Why each stopped: someone ended one, the other's end date passed.
    expect((await rowOf("old-run")).getByText("Ended")).toBeInTheDocument();
    expect((await rowOf("old-run")).queryByText("Expired")).toBeNull();
    expect((await rowOf("timed-out")).getByText("Expired")).toBeInTheDocument();
    expect((await rowOf("timed-out")).queryByText("Ended")).toBeNull();
    // Under Expires, how long ago each stopped: never a day that reads as
    // an end still ahead.
    const stoppedAt = (iso: string) => (_: string, element: Element | null) =>
      element?.tagName === "TIME" && element.getAttribute("datetime") === iso;
    expect(
      (await rowOf("old-run")).getByText(stoppedAt("2026-11-20T10:00:00.000Z")),
    ).toHaveTextContent(/ ago$|^last /);
    expect(
      (await rowOf("timed-out")).getByText(
        stoppedAt("2026-11-19T10:00:00.000Z"),
      ),
    ).toHaveTextContent(/ ago$|^last /);
    expect(screen.getByRole("columnheader", { name: "Expires" })).toBeVisible();
    // A session that is over has nothing to change or end: its menu has
    // its log, and the rest switched off.
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for old-run" }),
    );
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "View session logs",
      "Rename",
      "Change end",
      "End session",
    ]);
    // Its log is all that is left to do: the rest is switched off.
    expect(
      items.map((item) => item.getAttribute("aria-disabled") === "true"),
    ).toEqual([false, true, true, true]);
  });

  it("keeps every column in its place from one tab to the other", async () => {
    const widths = async (search: string) => {
      sessionsApi.list.mockResolvedValue(page([aSessionSummary()]));
      const view = show(search);
      await screen.findByRole("link", { name: "qa-7f3a" });
      const classes = screen
        .getAllByRole("columnheader")
        .map((head) => head.className);
      view.unmount();
      return classes;
    };
    // The last column is as wide whatever the rows' menus hold.
    expect(await widths("?status=live")).toEqual(await widths(""));
  });

  it("with no session at all: says what a session is and offers to start one", async () => {
    show();
    expect(
      await screen.findByText("No agent sessions yet"),
    ).toBeInTheDocument();
    // One button only: the empty block's own.
    expect(
      screen.getAllByRole("button", { name: "New agent session" }),
    ).toHaveLength(1);
    expect(screen.queryByRole("searchbox")).toBeNull();
    // The tabs stay.
    expect(tabLinks()).toHaveLength(2);
  });

  it("with no active session: says so and offers to start one", async () => {
    show("?status=live");
    expect(
      await screen.findByText("No active agent sessions"),
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: "New agent session" }),
    ).toHaveLength(1);
  });

  it("a search with no match says so, and can be cleared", async () => {
    show("?q=zzz");
    expect(await screen.findByText("No session matches")).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Show all sessions" }),
    );
    await waitFor(() =>
      expect(nav.shallow.replace).toHaveBeenCalledWith("/o/o1/v/v1/sessions"),
    );
  });

  it("keeps the page when the list fails, with the request id and a retry", async () => {
    sessionsApi.list.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText("Could not load this vault's agent sessions"),
    ).toBeInTheDocument();
    expect(screen.getByText(/req-7/)).toBeInTheDocument();
    // The page around the list is still there, and the retry reads again.
    expect(
      screen.getByRole("button", { name: "New agent session" }),
    ).toBeInTheDocument();
    sessionsApi.list.mockResolvedValue(page([aSessionSummary()]));
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(
      await screen.findByRole("link", { name: "qa-7f3a" }),
    ).toBeInTheDocument();
  });

  it("a page link the API no longer takes is a dead link, not a failure", async () => {
    sessionsApi.list.mockRejectedValue(refusal(400));
    show("?cursor=gone");
    expect(await screen.findByText("Nothing on this page")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Go to the first page" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/sessions");
  });
});

describe("ending a session from the list", () => {
  const openEnd = async (session: AgentSessionSummary) => {
    sessionsApi.list.mockResolvedValue(page([session]));
    show();
    await userEvent.click(
      await screen.findByRole("button", {
        name: `More actions for ${session.name}`,
      }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "End session" }),
    );
    return within(await screen.findByRole("alertdialog"));
  };

  it("asks first, ends it and reads the list again", async () => {
    sessionsApi.end.mockResolvedValue();
    const dialog = await openEnd(aSessionSummary());
    expect(
      dialog.getByRole("heading", { name: "End qa-7f3a?" }),
    ).toBeInTheDocument();
    expect(sessionsApi.end).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "End session" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sessionsApi.end.mock.calls).toEqual([["s1"]]);
    await waitFor(() => expect(sessionsApi.list).toHaveBeenCalledTimes(2));
  });

  it("says a key can start another, when a key started it", async () => {
    const dialog = await openEnd(
      aSessionSummary({
        startedBy: {
          via: "key",
          person: "Dana Levi",
          keyName: "CI key",
          yourKey: null,
          identity: null,
          mcpApp: null,
        },
      }),
    );
    expect(
      dialog.getByText(
        "It was started with Dana Levi's key “CI key”. Whoever holds that key can start another session. To stop that, revoke the key.",
      ),
    ).toBeInTheDocument();
  });

  it("stays open on a refusal and says why, with the request id", async () => {
    sessionsApi.end.mockRejectedValue(refusal(500));
    const dialog = await openEnd(aSessionSummary());
    await userEvent.click(dialog.getByRole("button", { name: "End session" }));
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent("Could not end the session. Try again.");
    expect(alert).toHaveTextContent("req-7");
    expect(alert).not.toHaveTextContent("from the api");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("offers Change end to every live session, with an end or without", async () => {
    sessionsApi.list.mockResolvedValue(
      page([
        aSessionSummary({ id: "s1", name: "no-end" }),
        aSessionSummary({
          id: "s2",
          name: "has-end",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      ]),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "More actions for no-end" }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Change end" }),
    ).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for has-end" }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Change end" }),
    ).toBeInTheDocument();
  });
});

describe("New agent session, opened from the list", () => {
  // The list has answered first: the button that is clicked is the one
  // that stays.
  const clickNew = async () => {
    await screen.findByText("No agent sessions yet");
    await userEvent.click(
      screen.getByRole("button", { name: "New agent session" }),
    );
  };
  const openDialog = async () => {
    show();
    await clickNew();
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(dialog.getByRole("button", { name: /^Manual/ }));
    await dialog.findByRole("checkbox", { name: /Service 1/ });
    return dialog;
  };
  const started = (): StartedAgentSession => ({
    ...aSession({ id: "s5", name: "release-bot" }),
    token: TOKEN,
    gateway: { address: "gw.example.test:10255", scheme: "https" },
  });

  // Get started's link: the page opens with the dialog, and the mark
  // leaves the address, so a reload does not open it again.
  it("opens from an address that asks for it, and takes the mark off the address", async () => {
    show("?new=1&status=live");
    expect(
      await screen.findByRole("dialog", { name: "New agent session" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(nav.state.search).toBe("?status=live"));
  });

  it("stays open when the list arrives empty under it", async () => {
    let answer: (page: V2Page<AgentSessionSummary>) => void = () => {};
    sessionsApi.list.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    show();
    // Opened from the toolbar while the list is still loading.
    await userEvent.click(
      await screen.findByRole("button", { name: "New agent session" }),
    );
    await screen.findByRole("dialog");
    answer(page<AgentSessionSummary>([]));
    await screen.findByText("No agent sessions yet");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("Done puts the keyboard back on the button that opened it", async () => {
    sessionsApi.start.mockResolvedValue(started());
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    await userEvent.click(
      dialog.getByRole("button", { name: "Create session token" }),
    );
    await screen.findByRole("heading", { name: "Your session token" });
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "New agent session" }),
      ).toHaveFocus(),
    );
  });

  it("Done closes it while the list is still being read again", async () => {
    // The read of the list that follows a start never comes back.
    sessionsApi.start.mockImplementation(async () => {
      sessionsApi.list.mockReturnValue(new Promise(() => undefined));
      return started();
    });
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    await userEvent.click(
      dialog.getByRole("button", { name: "Create session token" }),
    );
    await screen.findByRole("heading", { name: "Your session token" });
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closing drops the token: opening again starts from empty fields", async () => {
    sessionsApi.start.mockResolvedValue(started());
    sessionsApi.list.mockResolvedValue(page([aSessionSummary()]));
    show();
    await screen.findByRole("link", { name: "qa-7f3a" });
    await userEvent.click(
      await screen.findByRole("button", { name: "New agent session" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(dialog.getByRole("button", { name: /^Manual/ }));
    await userEvent.click(
      await dialog.findByRole("checkbox", { name: /Service 1/ }),
    );
    await userEvent.click(
      dialog.getByRole("button", { name: "Create session token" }),
    );
    // Shown first: a field that never held it would pass what follows.
    expect(await screen.findByLabelText("The session token")).toHaveValue(
      TOKEN,
    );
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.innerHTML).not.toContain(TOKEN);
    await userEvent.click(
      screen.getByRole("button", { name: "New agent session" }),
    );
    const again = within(await screen.findByRole("dialog"));
    expect(
      again.getByRole("heading", { name: "New agent session" }),
    ).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });
});

describe("a vault's Agent sessions: first reads", () => {
  it("asks for the list's page beside the vault, once, before the vault answers", async () => {
    let answer: (vault: Vault) => void = () => {};
    vaultsApi.get.mockReturnValue(
      new Promise<Vault>((resolve) => {
        answer = resolve;
      }),
    );
    show("?q=qa&cursor=c2");
    await waitFor(() => expect(sessionsApi.list).toHaveBeenCalledTimes(1));
    answer(ENGINEERING);
    await screen.findByRole("heading", { level: 1, name: "Agent sessions" });
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
  });

  it("is still Not found for a refused vault, and tries its early read once", async () => {
    vaultsApi.get.mockRejectedValue(refusal(404));
    sessionsApi.list.mockRejectedValue(refusal(404));
    show("?q=qa&cursor=c2");
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(sessionsApi.list).toHaveBeenCalledTimes(1));
    // A refusal is not asked again.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
  });

  it("asks for the list's page at the address's place", async () => {
    vaultsApi.get.mockReturnValue(new Promise<Vault>(() => {}));
    show("?status=live&q=qa&cursor=c2");
    await waitFor(() =>
      expect(sessionsApi.list.mock.calls).toEqual([
        [
          expect.objectContaining({
            vaultId: "v1",
            status: "live",
            q: "qa",
            cursor: "c2",
          }),
        ],
      ]),
    );
  });
});
