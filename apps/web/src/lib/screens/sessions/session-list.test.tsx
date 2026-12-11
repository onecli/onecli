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
import type { SessionListTab } from "./session-words";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";
import { stubMatchMedia } from "@/test/match-media";

// The two ways to move are kept apart: a list never needs the router.
const nav = vi.hoisted(() => ({
  pushUrl: vi.fn<(href: string) => void>(),
  replaceUrl: vi.fn<(href: string) => void>(),
  routerPush: vi.fn<(href: string) => void>(),
  routerReplace: vi.fn<(href: string) => void>(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.routerPush, replace: nav.routerReplace }),
  usePathname: () => "/o/o1/v/v1/sessions",
  useSearchParams: () => new URLSearchParams(""),
}));
vi.mock("@/lib/shallow-url", () => ({
  pushUrl: nav.pushUrl,
  replaceUrl: nav.replaceUrl,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// A build with no shared services: what the open-source stand-in answers.
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: () => null,
  useSharedServiceOptions: () => ({ data: [], isError: false, error: null }),
  useCanOpenSharedServices: () => false,
}));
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

const { SessionList } = await import("./session-list");
const { SessionListSkeleton } = await import("./session-list-skeleton");
const { aSession, aSessionSummary } = await import("./session-fixtures");
const { V2ApiError } = await import("@/lib/api/v2-client");

const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (at: Date): string =>
  `${String(at.getFullYear())}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

/** Two live sessions: every case acts on the second, so "the first row"
 *  and "the row that was pressed" are told apart. */
const ALPHA = aSessionSummary({ id: "s1", name: "alpha" });
const BETA_END = new Date(Date.now() + 40 * DAY_MS);
const BETA = aSessionSummary({
  id: "s2",
  name: "beta",
  expiresAt: BETA_END.toISOString(),
});

const page = <T,>(data: T[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const show = (
  state: SessionListTab = "live",
  over: Partial<React.ComponentProps<typeof SessionList>> = {},
) =>
  render(
    <QueryClientProvider
      client={
        // One more try for a server error, at once: the hook's own rule.
        new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
      }
    >
      <SessionList
        orgId="o1"
        vaultId="v1"
        place={{ state, q: "", cursor: null }}
        hrefOf={(place) =>
          `/o/o1/v/v1/sessions?status=${place.state}&q=${place.q}`
        }
        start={<button type="button">New agent session</button>}
        {...over}
      />
    </QueryClientProvider>,
  );

const openMenu = async (name: string, item: string) => {
  await userEvent.click(
    await screen.findByRole("button", { name: `More actions for ${name}` }),
  );
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
};

beforeEach(() => {
  stubMatchMedia();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  for (const fn of Object.values(sessionsApi)) fn.mockReset();
  for (const fn of Object.values(nav)) fn.mockReset();
  sessionsApi.list.mockResolvedValue(page([ALPHA, BETA]));
  servicesApi.list
    .mockReset()
    .mockResolvedValue(
      page([
        aService({ id: "svc1", name: "Stripe test key" }),
        aService({ id: "svc2", name: "GitHub", kind: "app", app: "github" }),
      ]),
    );
});

describe("a row's Change end", () => {
  it("opens the dialog for the row that was pressed, on that session's own end", async () => {
    show();
    await openMenu("beta", "Change end");
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByRole("heading", { name: "Change end of beta" }),
    ).toBeInTheDocument();
    expect(dialog.getByLabelText("The day it ends")).toHaveValue(
      dayOf(BETA_END),
    );
    // One dialog, and not End's.
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("sends the new end for that session, and no other", async () => {
    sessionsApi.change.mockResolvedValue(aSession({ ...BETA }));
    show();
    await openMenu("beta", "Change end");
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(dialog.getByRole("combobox", { name: "New end" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "In 1 day" }),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sessionsApi.change.mock.calls).toEqual([
        ["s2", { expiresIn: 24 * 60 * 60 }],
      ]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sessionsApi.end).not.toHaveBeenCalled();
  });

  it("gives the keyboard back to the row's menu when it closes", async () => {
    show();
    await openMenu("beta", "Change end");
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "More actions for beta" }),
      ).toHaveFocus(),
    );
  });
});

describe("a row's End session", () => {
  it("asks about the row that was pressed, then ends that session", async () => {
    sessionsApi.end.mockResolvedValue();
    show();
    await openMenu("beta", "End session");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByRole("heading", { name: "End beta?" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sessionsApi.end).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "End session" }));
    await waitFor(() => expect(sessionsApi.end.mock.calls).toEqual([["s2"]]));
  });

  // Its row is gone with it, and the keyboard must land somewhere.
  it("puts the keyboard on the search once the ended session's row is gone", async () => {
    sessionsApi.end.mockImplementation(async () => {
      sessionsApi.list.mockResolvedValue(page([ALPHA]));
    });
    show();
    await openMenu("beta", "End session");
    const dialog = within(await screen.findByRole("alertdialog"));
    await userEvent.click(dialog.getByRole("button", { name: "End session" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(
      screen.queryByRole("button", { name: "More actions for beta" }),
    ).toBeNull();
    await waitFor(() =>
      expect(
        screen.getByRole("searchbox", { name: "Search sessions" }),
      ).toHaveFocus(),
    );
  });
});

describe("the sessions that are over, under All sessions", () => {
  const ENDED = aSessionSummary({
    id: "s4",
    name: "old-run",
    status: "ended",
    endedAt: "2026-11-20T10:00:00.000Z",
  });
  const EXPIRED = aSessionSummary({
    id: "s5",
    name: "timed-out",
    status: "expired",
    expiresAt: "2026-11-21T10:00:00.000Z",
  });
  const rowOf = (name: string) => {
    const row = screen.getByRole("link", { name }).closest("tr");
    if (!row) throw new Error(`no row for ${name}`);
    return within(row);
  };

  beforeEach(() => {
    sessionsApi.list.mockResolvedValue(page([ENDED, EXPIRED]));
  });

  it("says of each row why it stopped: ended by someone, or expired", async () => {
    show("all");
    await screen.findByRole("link", { name: "old-run" });
    // Every session: the API is asked for no status.
    expect(sessionsApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ vaultId: "v1", status: null }),
    );
    expect(rowOf("old-run").getByText("Ended")).toBeInTheDocument();
    expect(rowOf("old-run").queryByText("Expired")).toBeNull();
    expect(rowOf("timed-out").getByText("Expired")).toBeInTheDocument();
    expect(rowOf("timed-out").queryByText("Ended")).toBeNull();
    // Neither can be changed: no menu, one button each.
    expect(screen.queryByRole("button", { name: /^More actions/ })).toBeNull();
  });

  // A row counts its services and does not name them: the session is
  // read first, and the fields open from that read.
  it("Start again opens the dialog for the row that was pressed, filled from its own read", async () => {
    sessionsApi.get.mockResolvedValue(aSession({ ...EXPIRED }));
    show("all");
    await userEvent.click(
      await screen.findByRole("button", { name: "Start again: timed-out" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByRole("heading", { name: "Start again" }),
    ).toBeInTheDocument();
    expect(await dialog.findByLabelText(/^Name/)).toHaveValue("timed-out");
    expect(sessionsApi.get.mock.calls).toEqual([["s5"]]);
    expect(
      await dialog.findByRole("checkbox", { name: /Stripe test key/ }),
    ).toBeChecked();
    expect(dialog.getByRole("checkbox", { name: /GitHub/ })).toBeChecked();
    // A new session is made: the old one is not touched.
    expect(sessionsApi.change).not.toHaveBeenCalled();
  });
});

describe("the sessions one identity started", () => {
  const OF_IDENTITY = {
    identityId: "idn1",
    start: undefined,
    words: {
      none: () => ({
        title: "None of its own",
        description: "Its keys start one.",
      }),
      loadFailed: "Could not load its sessions",
      noMatch: (tab: SessionListTab, q: string) =>
        `It started no ${tab} session named ${q}.`,
    },
  };

  it("asks only for what that identity started", async () => {
    show("live", OF_IDENTITY);
    await screen.findByRole("link", { name: "alpha" });
    expect(sessionsApi.list.mock.calls).toEqual([
      [
        {
          vaultId: "v1",
          identityId: "idn1",
          status: "live",
          q: "",
          cursor: null,
        },
      ],
    ]);
  });

  it("asks for everyone's where no identity is named", async () => {
    show();
    await screen.findByRole("link", { name: "alpha" });
    expect(sessionsApi.list.mock.calls[0]?.[0].identityId).toBeNull();
  });

  it("says the page's own words when none is live, with no button to start one", async () => {
    sessionsApi.list.mockResolvedValue(page([]));
    show("live", OF_IDENTITY);
    expect(await screen.findByText("None of its own")).toBeVisible();
    expect(screen.getByText("Its keys start one.")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "New agent session" }),
    ).toBeNull();
  });

  it("a failed read is said in the page's own words", async () => {
    sessionsApi.list.mockRejectedValue(
      new V2ApiError({
        status: 403,
        code: null,
        message: "from the api",
        details: [],
        requestId: "req-7",
      }),
    );
    show("live", OF_IDENTITY);
    expect(
      await screen.findByText("Could not load its sessions"),
    ).toBeVisible();
    expect(
      screen.queryByText("Could not load this vault's agent sessions"),
    ).toBeNull();
  });

  // Another starter's session on the vault may have the name: only this
  // identity's were searched.
  it("a search with no match is said of the identity, and of the vault where none is named", async () => {
    sessionsApi.list.mockResolvedValue(page([]));
    const place = { state: "all" as const, q: "zzz", cursor: null };
    const first = show("all", { ...OF_IDENTITY, place });
    expect(
      await screen.findByText("It started no all session named zzz."),
    ).toBeVisible();
    first.unmount();

    show("all", { place });
    expect(
      await screen.findByText(
        "No session on this vault has “zzz” in its name.",
      ),
    ).toBeVisible();
  });

  // Start again would start a session as the person in the dashboard,
  // which this list never shows. And every row's starter is the page's own.
  it("has no Start again and no action column, which the vault's list has", async () => {
    const over = aSessionSummary({
      id: "s4",
      name: "old-run",
      status: "ended",
      endedAt: "2026-11-20T10:00:00.000Z",
    });
    sessionsApi.list.mockResolvedValue(page([over]));
    const first = show("all", OF_IDENTITY);
    await screen.findByRole("link", { name: "old-run" });
    expect(screen.queryByRole("button", { name: /^Start again/ })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Actions" })).toBeNull();
    expect(screen.getAllByRole("columnheader")).toHaveLength(
      within(
        screen.getByRole("link", { name: "old-run" }).closest("tr") ??
          document.body,
      ).getAllByRole("cell").length,
    );
    first.unmount();

    show("all");
    await screen.findByRole("link", { name: "old-run" });
    expect(
      screen.getByRole("button", { name: "Start again: old-run" }),
    ).toBeInTheDocument();
  });

  // A live row keeps its menu: ending a session is not starting one.
  it("keeps the menu of a live row", async () => {
    show("live", OF_IDENTITY);
    expect(
      await screen.findByRole("button", { name: "More actions for alpha" }),
    ).toBeVisible();
  });

  it("says the vault's words, with its button, where the page gives none", async () => {
    sessionsApi.list.mockResolvedValue(page([]));
    show();
    expect(await screen.findByText("No active agent sessions")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "New agent session" }),
    ).toBeVisible();
  });
});

describe("the list's other states", () => {
  it("a paused session keeps its badge and its menu, with both actions", async () => {
    sessionsApi.list.mockResolvedValue(
      page([aSessionSummary({ id: "s3", name: "held", status: "paused" })]),
    );
    show();
    const row = (await screen.findByRole("link", { name: "held" })).closest(
      "tr",
    );
    if (!row) throw new Error("no row");
    expect(within(row).getByText("Paused")).toBeInTheDocument();
    await userEvent.click(
      within(row).getByRole("button", { name: "More actions for held" }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Change end" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "End session" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Start again/ })).toBeNull();
  });

  it("a list that fails says so with the request id, and Try again reads it again", async () => {
    sessionsApi.list.mockRejectedValue(
      new V2ApiError({
        status: 503,
        code: null,
        message: "from the api",
        details: [],
        requestId: "req-7",
      }),
    );
    show();
    expect(
      await screen.findByText("Could not load this vault's agent sessions"),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    expect(screen.queryByText("from the api")).toBeNull();
    // The tabs stay: the other one is one click away.
    expect(
      screen.getByRole("navigation", { name: "Which sessions" }),
    ).toBeInTheDocument();

    sessionsApi.list.mockResolvedValue(page([ALPHA]));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("link", { name: "alpha" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Could not load this vault's agent sessions"),
    ).toBeNull();
  });

  it("All sessions and Active sessions are links, each its own address, the open one marked", async () => {
    show();
    await screen.findByRole("link", { name: "alpha" });
    const tabs = within(
      screen.getByRole("navigation", { name: "Which sessions" }),
    );
    expect(
      tabs
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["All sessions", "/o/o1/v/v1/sessions?status=all&q="],
      ["Active sessions", "/o/o1/v/v1/sessions?status=live&q="],
    ]);
    expect(tabs.getByRole("link", { name: "Active sessions" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      tabs.getByRole("link", { name: "All sessions" }),
    ).not.toHaveAttribute("aria-current");
  });
});

// The pages' loading screens draw the list's skeleton, and the list, while
// its first page loads, draws its own bar and search over the table's
// skeleton. The two agree, or the page moves when the list arrives.
describe("the list's skeleton", () => {
  /** A table's columns: each one's name (the one only a screen reader
   *  hears included) and its width and the widths it shows from. */
  const columnsIn = (root: HTMLElement) =>
    Array.from(root.querySelectorAll("th"), (head) => [
      head.textContent,
      head.className,
    ]);

  it.each([
    { list: "vault", state: "all", identityId: undefined },
    { list: "vault", state: "live", identityId: undefined },
    { list: "identity", state: "all", identityId: "idn1" },
    { list: "identity", state: "live", identityId: "idn1" },
  ] as const)(
    "has the columns of the $list list on $state while its first page loads",
    async ({ state, identityId }) => {
      sessionsApi.list.mockReturnValue(new Promise(() => {}));
      const list = show(state, { identityId, start: undefined });
      await screen.findByText("Loading agent sessions");
      const loading = columnsIn(list.container);
      list.unmount();

      const { container } = render(
        <SessionListSkeleton
          state={state}
          canStartAgain={identityId === undefined}
        />,
      );
      expect(columnsIn(container)).toEqual(loading);
    },
  );

  it.each([
    { state: "all", open: "All sessions", other: "Active sessions" },
    { state: "live", open: "Active sessions", other: "All sessions" },
  ] as const)(
    "marks $open, the tab the list opens on",
    ({ state, open, other }) => {
      render(<SessionListSkeleton state={state} />);
      expect(screen.getByText(open)).toHaveClass("text-foreground");
      expect(screen.getByText(other)).not.toHaveClass("text-foreground");
    },
  );

  it("draws what the page puts beside the search", () => {
    render(
      <SessionListSkeleton toolbarEnd={<span>A button beside it</span>} />,
    );
    expect(screen.getByText("A button beside it")).toBeInTheDocument();
  });
});
