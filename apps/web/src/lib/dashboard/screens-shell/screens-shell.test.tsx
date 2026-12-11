// @vitest-environment jsdom
import {
  cleanup,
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
import type { Me } from "@/lib/api/me";
import type { V2Page } from "@/lib/api/v2-client";
import type { Vault, VaultListQuery } from "@/lib/api/v2-vaults";
import type { AccessRequest } from "@/lib/api/v2-access-requests";
import type { V2Approval, V2ApprovalList } from "@/lib/api/v2-approvals";
import { stubMatchMedia } from "@/test/match-media";
import { aVault } from "@/lib/screens/vaults/vault-fixtures";

const state = vi.hoisted(() => ({ pathname: "/o/o1/vaults" }));
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
  useRouter: () => ({ replace: vi.fn(), push }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} />
  ),
}));

const signOut = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/providers/auth-provider", () => ({
  useAuth: () => ({ signOut }),
}));
const setTheme = vi.hoisted(() => vi.fn());
vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light", setTheme }),
}));

const getMe = vi.hoisted(() => vi.fn<() => Promise<Me>>());
vi.mock("@/lib/api/me", () => ({ get: getMe }));

const listVaults = vi.hoisted(() =>
  vi.fn<(query?: VaultListQuery) => Promise<V2Page<Vault>>>(),
);
const pickVaults = vi.hoisted(() =>
  vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
);
const getVault = vi.hoisted(() => vi.fn<(id: string) => Promise<Vault>>());
vi.mock("@/lib/api/v2-vaults", () => ({
  list: listVaults,
  pick: pickVaults,
  get: getVault,
}));

// The bell's read: `/v2/approvals`, what waits on the person.
const listWaiting = vi.hoisted(() =>
  vi.fn<(vault: string | null) => Promise<V2ApprovalList>>(async () => ({
    data: [],
    nextCursor: null,
    truncated: false,
  })),
);
vi.mock("@/lib/api/v2-approvals", () => ({
  list: listWaiting,
  decide: vi.fn(),
}));

// The bell's other read: what agent sessions asked for.
const listAsked = vi.hoisted(() =>
  vi.fn<
    (query: {
      vaultId?: string | null;
      status?: string | null;
    }) => Promise<V2Page<AccessRequest>>
  >(async () => ({ data: [], nextCursor: null })),
);
// The bell's badge reads the API's own count of waiting access requests.
const readCounts = vi.hoisted(() =>
  vi.fn(async () => ({
    vaults: 0,
    sharedVaults: 0,
    services: 0,
    serviceVaults: 0,
    sessions: 0,
    accessRequests: 0,
  })),
);
vi.mock("@/lib/api/v2-counts", () => ({ counts: readCounts }));
vi.mock("@/lib/api/v2-access-requests", () => ({
  list: listAsked,
  get: vi.fn(),
  answer: vi.fn(),
}));

// The hosted-only parts, by default as the public build has them (its
// fallbacks). A suite below swaps in stand-ins for the hosted build.
const edition = vi.hoisted(() => ({ hosted: false }));
vi.mock("@private/org-nav", async () => {
  const publicCopy = await import("@/private-fallback/org-nav");
  return {
    OrgNavRows: (props: { orgId: string }) =>
      edition.hosted ? (
        <li data-testid="org-nav">Team</li>
      ) : (
        publicCopy.OrgNavRows(props)
      ),
  };
});

vi.mock("@private/credits-pill", async () => {
  const publicCopy = await import("@/private-fallback/credits-pill");
  return {
    CreditsPill: () =>
      edition.hosted ? <p>3,310 / 5,000 credits</p> : publicCopy.CreditsPill(),
  };
});

// The top bar's organization switcher: nothing in the public build, which
// has one organization per person. The build's own switcher has its suite
// (`private/org-switcher/`): a stand-in here.
vi.mock("@private/org-switcher", async () => {
  const publicCopy = await import("@/private-fallback/org-switcher");
  return {
    OrgSwitcherSlot: (props: { orgId: string }) =>
      edition.hosted ? (
        <p data-testid="org-switcher">switch from {props.orgId}</p>
      ) : (
        publicCopy.OrgSwitcherSlot(props)
      ),
  };
});

// New vault has its own tests: here, only that the switcher opens it.
vi.mock("@/lib/screens/vaults/new-vault-dialog", () => ({
  NewVaultDialog: ({
    open,
    onCreated,
  }: {
    open: boolean;
    onCreated: (vault: { id: string }) => void;
  }) =>
    open ? (
      <div role="dialog" aria-label="New vault">
        <button type="button" onClick={() => onCreated({ id: "v-new" })}>
          Make it
        </button>
      </div>
    ) : null,
}));

vi.mock("@private/help", async () => {
  const publicCopy = await import("@/private-fallback/help");
  const { useState } = await import("react");
  // The hosted Help is private code: its dialog has its own suite there
  // (`private/help/help-entry.test.tsx`). Here, only where it sits, and a
  // dialog it keeps open, so a switch of organization can be seen to close it.
  const HostedHelp = () => {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Help
        </button>
        {open ? <div role="dialog">help</div> : null}
      </>
    );
  };
  return {
    HelpEntry: (props: { folded: boolean }) =>
      edition.hosted ? <HostedHelp /> : <publicCopy.HelpEntry {...props} />,
  };
});

const { ScreensShell } = await import("./screens-shell");
const { ApiScopeProvider } = await import("@/providers/api-scope-provider");
const { getOrganizationId } = await import("@/lib/api-fetch");

/** One request waiting on the person, as `/v2/approvals` lists it. */
const WAITING: V2Approval = {
  id: "ap1",
  vaultId: "v1",
  sessionId: "agent_1_0123456",
  sessionName: "Deploy bot",
  app: "github",
  serviceId: "svc1",
  tool: null,
  request: {
    method: "POST",
    host: "api.github.com",
    path: "/repos/acme/web/pulls",
    action: "Open a pull request",
    details: [],
  },
  createdAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  expiresAt: null,
  status: "pending",
};

const ME: Me = {
  user: {
    id: "u1",
    email: "tomer@example.com",
    name: "Tomer Levi",
    signsInWithEmail: false,
  },
  organizations: [
    { id: "o1", name: "OneCLI", slug: "onecli", role: "owner", logoUrl: null },
    {
      id: "o2",
      name: "Second Org",
      slug: "second",
      role: "member",
      logoUrl: null,
    },
  ],
  activeOrganizationId: "o1",
};

beforeAll(() => {
  stubMatchMedia();
  // cmdk scrolls the picked row into view; jsdom has no layout.
  Element.prototype.scrollIntoView = () => {};
});

const vault = (id: string, name: string): Vault =>
  aVault({
    id,
    name,
    slug: null,
  });

const VAULTS = [vault("v1", "Engineering"), vault("v2", "Staging")];

beforeEach(() => {
  window.localStorage.clear();
  listVaults.mockResolvedValue({ data: VAULTS, nextCursor: null });
  pickVaults.mockResolvedValue({ data: VAULTS, nextCursor: null });
  getVault.mockImplementation(async (id) => {
    const found = VAULTS.find((row) => row.id === id);
    if (!found) throw new Error("not found");
    return found;
  });
});

const show = (pathname: string) => {
  state.pathname = pathname;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ApiScopeProvider>
        <ScreensShell>
          <p>the page</p>
        </ScreensShell>
      </ApiScopeProvider>
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  getMe.mockReset();
  listVaults.mockReset();
  signOut.mockClear();
  setTheme.mockClear();
  listWaiting.mockReset();
  listAsked.mockReset();
  listAsked.mockResolvedValue({ data: [], nextCursor: null });
  readCounts.mockClear();
  listWaiting.mockResolvedValue({
    data: [],
    nextCursor: null,
    truncated: false,
  });
  pickVaults.mockReset();
  getVault.mockReset();
  push.mockClear();
});

const { anAccessRequest } =
  await import("@/lib/screens/sessions/session-fixtures");

describe("ScreensShell", () => {
  it("starts with a skip link to the page's main region", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/vaults");
    await userEvent.tab();
    const skip = screen.getByRole("link", { name: "Skip to content" });
    expect(skip).toHaveFocus();
    expect(skip).toHaveAttribute("href", "#main");
    // Hidden until focused: no padding that would give the 1 px box a size
    // (it would sit over the wordmark and the sidebar toggle).
    expect(skip).toHaveClass("sr-only", "focus:px-3", "focus:py-2");
    expect(skip.className).not.toMatch(/(^|\s)p[xy]-/);
    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("id", "main");
    expect(main).toContainElement(screen.getByText("the page"));
  });

  it("draws the page, the open vault's five rows, the organization's Usage, and Docs", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/v/v1/services");
    expect(screen.getByText("the page")).toBeInTheDocument();
    const links = (name: string) =>
      within(screen.getByRole("navigation", { name }))
        .getAllByRole("link")
        .map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links("Vault")).toEqual([
      ["Overview", "/o/o1/v/v1"],
      ["Agent sessions", "/o/o1/v/v1/sessions"],
      ["Services", "/o/o1/v/v1/services"],
      ["Identities", "/o/o1/v/v1/identities"],
      ["Activity", "/o/o1/v/v1/activity"],
    ]);
    expect(links("Organization")).toEqual([["Usage", "/o/o1/usage"]]);
    // One menu: no Vaults row, no Agents row, no Settings row.
    for (const gone of ["Vaults", "Agents", "Settings"])
      expect(screen.queryByRole("link", { name: gone })).toBeNull();
    const docs = screen.getByRole("link", { name: /Docs/ });
    expect(docs).toHaveAttribute("target", "_blank");
    expect(docs).toHaveAttribute("rel", "noopener noreferrer");
    expect(docs).toHaveAccessibleName("Docs, opens in a new tab");
  });

  it("on a page that names no vault, the rows lead to the vault last opened here", () => {
    window.localStorage.setItem("onecli:last-vault:o1", "v2");
    // Another organization's memory is not this one's.
    window.localStorage.setItem("onecli:last-vault:o2", "v9");
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/usage");
    const vault = within(screen.getByRole("navigation", { name: "Vault" }));
    expect(
      vault.getAllByRole("link").map((a) => a.getAttribute("href")),
    ).toEqual([
      "/o/o1/v/v2",
      "/o/o1/v/v2/sessions",
      "/o/o1/v/v2/services",
      "/o/o1/v/v2/identities",
      "/o/o1/v/v2/activity",
    ]);
    // Usage is the page: no vault row is lit.
    for (const row of vault.getAllByRole("link"))
      expect(row).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("link", { name: "Usage" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("with no vault known yet, the rows lead to the organization's home, which forwards to one", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/vaults");
    const vault = within(screen.getByRole("navigation", { name: "Vault" }));
    expect(
      vault.getAllByRole("link").map((a) => a.getAttribute("href")),
    ).toEqual(["/o/o1", "/o/o1", "/o/o1", "/o/o1", "/o/o1"]);
  });

  it.each([
    ["/o/o1/v/v1", "Overview"],
    ["/o/o1/v/v1/services/svc1", "Services"],
    ["/o/o1/v/v1/sessions/a1", "Agent sessions"],
    ["/o/o1/v/v1/identities/idn1", "Identities"],
    ["/o/o1/v/v1/activity", "Activity"],
  ])("on %s, marks only %s as current", (pathname, current) => {
    getMe.mockReturnValue(new Promise(() => {}));
    show(pathname);
    const vault = within(screen.getByRole("navigation", { name: "Vault" }));
    for (const row of vault.getAllByRole("link")) {
      if (row.textContent === current)
        expect(row).toHaveAttribute("aria-current", "page");
      else expect(row).not.toHaveAttribute("aria-current");
    }
    expect(screen.getByRole("link", { name: "Usage" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("has a labelled button that folds the sidebar", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1");
    const sidebar = () => container.querySelector('[data-slot="sidebar"]');
    expect(sidebar()).toHaveAttribute("data-state", "expanded");
    await userEvent.click(
      screen.getByRole("button", { name: "Toggle Sidebar" }),
    );
    expect(sidebar()).toHaveAttribute("data-state", "collapsed");
    expect(sidebar()).toHaveAttribute("data-collapsible", "icon");
  });

  // Folded, a row is only an icon: its name must come back as a tooltip,
  // for a keyboard as well as a mouse.
  it("names a folded row in a tooltip on keyboard focus, and not while open", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    const services = () =>
      within(screen.getByRole("navigation", { name: "Vault" })).getByRole(
        "link",
        { name: "Services" },
      );

    services().focus();
    expect(screen.queryByRole("tooltip")).toBeNull();
    services().blur();

    await userEvent.click(
      screen.getByRole("button", { name: "Toggle Sidebar" }),
    );
    services().focus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Services");
  });

  it("badges the bell with 1 waiting request; the bell opens the waiting list", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    listWaiting.mockResolvedValueOnce({
      data: [WAITING],
      nextCursor: null,
      truncated: false,
    });
    const { container } = show("/o/o1/vaults");
    const bell = await screen.findByRole("button", {
      name: "1 request waiting on you",
    });
    expect(bell).toHaveAttribute("aria-haspopup", "dialog");
    expect(
      container.querySelector('[data-slot="waiting-badge"]'),
    ).toHaveTextContent("1");
    expect(listWaiting).toHaveBeenCalledWith(null);
  });

  it("counts held calls and access requests together, and lists both", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    listWaiting.mockResolvedValue({
      data: [WAITING],
      nextCursor: null,
      truncated: false,
    });
    listAsked.mockResolvedValue({
      data: [anAccessRequest({ sessionName: "release-bot" })],
      nextCursor: null,
    });
    // The badge's number is the API's count, not the length of a page.
    readCounts.mockResolvedValueOnce({
      vaults: 1,
      sharedVaults: 0,
      services: 0,
      serviceVaults: 0,
      sessions: 1,
      accessRequests: 1,
    });
    const { container } = show("/o/o1/v/v1");
    await userEvent.click(
      await screen.findByRole("button", { name: "2 requests waiting on you" }),
    );
    expect(
      container.querySelector('[data-slot="waiting-badge"]'),
    ).toHaveTextContent("2");
    // Every vault's, and only what nobody answered yet: with no status the
    // API lists the answered ones too.
    expect(listAsked).toHaveBeenCalledWith({
      vaultId: null,
      status: "pending",
    });
    const list = await screen.findByRole("dialog", {
      name: "Requests waiting on you",
    });
    expect(
      await within(list).findByRole("link", { name: "release-bot" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/sessions/s1");
    expect(within(list).getByText("Deploy bot")).toBeVisible();
    // The bell lists every vault's: each row says which vault.
    expect(await within(list).findAllByText(/^On /)).toHaveLength(2);
    expect(within(list).getByRole("button", { name: "Allow" })).toBeEnabled();
    expect(within(list).getAllByRole("button", { name: "Deny" })).toHaveLength(
      2,
    );
  });

  it("shows the bell with no badge when nothing waits", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1");
    expect(
      await screen.findByRole("button", { name: "No requests waiting on you" }),
    ).toBeInTheDocument();
    expect(container.querySelector('[data-slot="waiting-badge"]')).toBeNull();
  });

  it("opens a named list: each waiting request with Deny and Approve, and a way to the open vault's activity", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    // The badge and the opened list share one read: every call answers it.
    listWaiting.mockResolvedValue({
      data: [WAITING],
      nextCursor: null,
      truncated: false,
    });
    show("/o/o1/v/v1");
    await userEvent.click(
      await screen.findByRole("button", { name: "1 request waiting on you" }),
    );
    const list = await screen.findByRole("dialog", {
      name: "Requests waiting on you",
    });
    expect(await within(list).findByText("Deploy bot")).toBeVisible();
    expect(within(list).getByText("Open a pull request")).toBeVisible();
    expect(within(list).getByRole("button", { name: "Deny" })).toBeEnabled();
    expect(within(list).getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(
      within(list).getByRole("link", { name: "All activity" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/activity");
  });

  // The held calls' answer has no cursor: it says a cut with `truncated`.
  it("says a plus in the list's title when the API holds more held calls than it listed", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    listWaiting.mockResolvedValue({
      data: [WAITING],
      nextCursor: null,
      truncated: true,
    });
    show("/o/o1/v/v1");
    await userEvent.click(
      await screen.findByRole("button", { name: /waiting on you$/ }),
    );
    const list = await screen.findByRole("dialog", {
      name: "Requests waiting on you",
    });
    expect(await within(list).findByText("Deploy bot")).toBeVisible();
    expect(
      within(list).getByRole("heading", { name: "1+ requests waiting on you" }),
    ).toBeVisible();
  });

  it("has no way to all activity before a vault is known: Activity is a vault's page", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/vaults");
    await userEvent.click(
      await screen.findByRole("button", { name: "No requests waiting on you" }),
    );
    const list = await screen.findByRole("dialog", {
      name: "Requests waiting on you",
    });
    expect(
      within(list).queryByRole("link", { name: "All activity" }),
    ).toBeNull();
  });

  it("says when nothing waits, inside the opened list", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    await userEvent.click(
      await screen.findByRole("button", { name: "No requests waiting on you" }),
    );
    const list = await screen.findByRole("dialog", {
      name: "Requests waiting on you",
    });
    expect(
      await within(list).findByText(/Nothing is waiting on you/),
    ).toBeVisible();
  });

  it("draws no bell off the /o screens, and asks nothing", async () => {
    getMe.mockResolvedValue(ME);
    show("/account");
    await screen.findByRole("button", { name: /account menu/ });
    expect(screen.queryByRole("button", { name: /waiting on you/ })).toBeNull();
    expect(listWaiting).not.toHaveBeenCalled();
  });

  it("shows a skeleton for the account until /v2/me answers", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    expect(screen.getByText("Loading your account")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /account menu/ })).toBeNull();
  });

  it("names the person and the organization on screen", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o2/usage");
    const account = await screen.findByRole("button", { name: /account menu/ });
    expect(account).toHaveTextContent("Tomer Levi");
    expect(account).toHaveTextContent("Second Org");
    expect(account).not.toHaveTextContent("OneCLI");
  });

  it("the account menu opens the account and settings, flips the theme and signs out", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/vaults");
    await userEvent.click(
      await screen.findByRole("button", { name: /account menu/ }),
    );
    const menu = within(await screen.findByRole("menu"));
    // It opens upward from its button at the foot of the sidebar, not out
    // to the side.
    expect(screen.getByRole("menu")).toHaveAttribute("data-side", "top");
    expect(screen.getByRole("menu")).toHaveAttribute("data-align", "start");
    expect(menu.getByText("tomer@example.com")).toBeInTheDocument();
    // Switching organization is the top bar's job: no list of
    // organizations here, however many the person has.
    expect(menu.queryByText("Organizations")).toBeNull();
    expect(menu.queryByRole("menuitem", { name: "OneCLI" })).toBeNull();
    expect(menu.queryByRole("menuitem", { name: "Second Org" })).toBeNull();
    // Straight to the first tab: no redirect hop on every click.
    expect(menu.getByRole("menuitem", { name: "Settings" })).toHaveAttribute(
      "href",
      "/o/o1/settings/general",
    );
    expect(menu.getByRole("menuitem", { name: "Account" })).toHaveAttribute(
      "href",
      "/account",
    );
    // API keys left the menu: it is a Settings tab.
    expect(menu.queryByRole("menuitem", { name: "API keys" })).toBeNull();
    // No menu row opens the old Settings modal.
    for (const item of menu.getAllByRole("menuitem")) {
      expect(item.getAttribute("href") ?? "").not.toContain("settings=");
    }

    // The theme is a Light | System | Dark segmented row of menu radios.
    await userEvent.click(
      menu.getByRole("menuitemradio", { name: "Dark theme" }),
    );
    expect(setTheme).toHaveBeenCalledWith("dark");
    // Picking a theme keeps the menu open, so Sign out is still there.
    await userEvent.click(
      within(await screen.findByRole("menu")).getByRole("menuitem", {
        name: "Sign out",
      }),
    );
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("the arrow keys reach a theme and Enter or Space sets it", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/vaults");
    const account = await screen.findByRole("button", { name: /account menu/ });
    account.focus();
    await userEvent.keyboard("{Enter}");
    const menu = within(await screen.findByRole("menu"));
    const dark = menu.getByRole("menuitemradio", { name: "Dark theme" });
    const light = menu.getByRole("menuitemradio", { name: "Light theme" });
    for (let i = 0; i < 20 && document.activeElement !== dark; i++) {
      await userEvent.keyboard("{ArrowDown}");
    }
    expect(dark).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(setTheme).toHaveBeenCalledWith("dark");
    // The menu stays open: walk back to Light and pick it with Space.
    for (let i = 0; i < 20 && document.activeElement !== light; i++) {
      await userEvent.keyboard("{ArrowUp}");
    }
    expect(light).toHaveFocus();
    await userEvent.keyboard(" ");
    expect(setTheme).toHaveBeenCalledWith("light");
  });

  it("still offers sign out when /v2/me fails", async () => {
    getMe.mockRejectedValue(new Error("down"));
    show("/o/o1");
    await userEvent.click(
      await screen.findByRole("button", { name: /account menu/ }),
    );
    expect(
      within(await screen.findByRole("menu")).getByRole("menuitem", {
        name: "Sign out",
      }),
    ).toBeInTheDocument();
  });
});

describe("ScreensShell: the vault switcher", () => {
  const trigger = (name: string) =>
    screen.findByRole("combobox", { name: `${name}, switch vault` });
  const options = async () =>
    (await screen.findAllByRole("option")).map((row) => row.textContent);

  it("names the open vault in the top bar", async () => {
    getMe.mockResolvedValue(ME);
    const { container } = show("/o/o1/v/v2/services");
    const button = await trigger("Staging");
    expect(
      container.querySelector('[data-slot="screens-top-bar"]'),
    ).toContainElement(button);
    expect(getVault).toHaveBeenCalledWith("v2");
    // Closed, it asks for no list.
    expect(pickVaults).not.toHaveBeenCalled();
  });

  // A long name is cut on a narrow screen: its title holds the whole of
  // it. The words that stand in for a name are not a name to read out.
  it("gives the vault's name a title, so a cut name can be read whole", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2/services");
    const button = await trigger("Staging");
    expect(within(button).getByText("Staging")).toHaveAttribute(
      "title",
      "Staging",
    );
    cleanup();
    show("/o/o1/vaults");
    const none = await screen.findByRole("combobox", {
      name: "Choose a vault, switch vault",
    });
    expect(within(none).getByText("Choose a vault")).not.toHaveAttribute(
      "title",
    );
  });

  it("lists the person's vaults, marks the open one, then All vaults and New vault", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2");
    await userEvent.click(await trigger("Staging"));
    expect(await options()).toEqual([
      "EnEngineering",
      "StStaging, open now",
      "All vaults",
      "New vault",
    ]);
    expect(pickVaults).toHaveBeenCalledWith("");
  });

  it("a vault is a vault: none is pinned first or labelled as someone's own", async () => {
    getMe.mockResolvedValue(ME);
    pickVaults.mockResolvedValue({
      data: [vault("v1", "Engineering"), vault("v3", "Dana's vault")],
      nextCursor: null,
    });
    show("/o/o1/v/v1");
    await userEvent.click(await trigger("Engineering"));
    expect(await options()).toEqual([
      "EnEngineering, open now",
      "DvDana's vault",
      "All vaults",
      "New vault",
    ]);
    expect(screen.queryByText(/personal/i)).toBeNull();
  });

  it.each([
    ["/o/o1/v/v2", "/o/o1/v/v1"],
    ["/o/o1/v/v2/services", "/o/o1/v/v1/services"],
    ["/o/o1/v/v2/services/svc1", "/o/o1/v/v1/services"],
    ["/o/o1/v/v2/sessions/a1", "/o/o1/v/v1/sessions"],
    ["/o/o1/v/v2/activity", "/o/o1/v/v1/activity"],
  ])("from %s, picking a vault keeps the page: %s", async (from, to) => {
    getMe.mockResolvedValue(ME);
    show(from);
    await userEvent.click(await trigger("Staging"));
    await userEvent.click(
      await screen.findByRole("option", { name: /Engineering/ }),
    );
    expect(push).toHaveBeenCalledWith(to);
  });

  it("from a page that names no vault, picking one opens its Overview", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/usage");
    await userEvent.click(
      await screen.findByRole("combobox", { name: /switch vault/ }),
    );
    await userEvent.click(
      await screen.findByRole("option", { name: /Engineering/ }),
    );
    expect(push).toHaveBeenCalledWith("/o/o1/v/v1");
  });

  it("searches on the server, so a person in many vaults finds any of them", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2");
    await userEvent.click(await trigger("Staging"));
    pickVaults.mockResolvedValue({
      data: [vault("v77", "Team 77")],
      nextCursor: null,
    });
    await userEvent.type(
      await screen.findByPlaceholderText("Search vaults…"),
      "  team 7 ",
    );
    await waitFor(() => expect(pickVaults).toHaveBeenLastCalledWith("team 7"));
    await waitFor(async () =>
      expect(await options()).toEqual(["T7Team 77", "All vaults", "New vault"]),
    );
  });

  it("keeps All vaults and New vault when no vault matches, and says so", async () => {
    getMe.mockResolvedValue(ME);
    pickVaults.mockResolvedValue({ data: [], nextCursor: null });
    show("/o/o1/v/v2");
    await userEvent.click(await trigger("Staging"));
    expect(await screen.findByText("No vault found.")).toBeInTheDocument();
    expect(await options()).toEqual(["All vaults", "New vault"]);
  });

  it("says what to do when the list fails", async () => {
    getMe.mockResolvedValue(ME);
    pickVaults.mockRejectedValue(new Error("down"));
    show("/o/o1/v/v2");
    await userEvent.click(await trigger("Staging"));
    expect(
      await screen.findByText(
        "Could not load your vaults. Close and try again.",
      ),
    ).toBeInTheDocument();
  });

  it("All vaults opens the list of vaults", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2/services");
    await userEvent.click(await trigger("Staging"));
    await userEvent.click(
      await screen.findByRole("option", { name: "All vaults" }),
    );
    expect(push).toHaveBeenCalledWith("/o/o1/vaults");
  });

  it("New vault opens its dialog, and the vault made opens on its Overview", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2/activity");
    await userEvent.click(await trigger("Staging"));
    await userEvent.click(
      await screen.findByRole("option", { name: "New vault" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "New vault" });
    // The list has closed under it.
    expect(screen.queryByRole("option")).toBeNull();
    await userEvent.click(within(dialog).getByRole("button"));
    expect(push).toHaveBeenCalledWith("/o/o1/v/v-new");
  });

  it("names the vault last opened here on a page that names none", async () => {
    window.localStorage.setItem("onecli:last-vault:o1", "v2");
    getMe.mockResolvedValue(ME);
    show("/o/o1/usage");
    expect(await trigger("Staging")).toBeInTheDocument();
  });

  it("asks for no vault, and says Choose a vault, when none is known", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/vaults");
    expect(
      await screen.findByRole("combobox", {
        name: "Choose a vault, switch vault",
      }),
    ).toBeInTheDocument();
    expect(getVault).not.toHaveBeenCalled();
  });

  it("draws a vault's name as text", async () => {
    getMe.mockResolvedValue(ME);
    getVault.mockResolvedValue(vault("v1", "<i>x</i>"));
    const { container } = show("/o/o1/v/v1");
    expect(await trigger("<i>x</i>")).toBeInTheDocument();
    expect(container.querySelector("i")).toBeNull();
  });

  // The stranger case: `/v2/me` does not list the URL's organization, the
  // page says "Not found", and nothing may ask for that organization's
  // vaults.
  it("never asks for the vaults of an organization the person is not in", async () => {
    window.localStorage.setItem("onecli:last-vault:someone-elses", "v1");
    getMe.mockResolvedValue(ME);
    show("/o/someone-elses/v/v1");
    await screen.findByRole("button", { name: /account menu/ });
    expect(screen.queryByRole("combobox", { name: /switch vault/ })).toBeNull();
    expect(getVault).not.toHaveBeenCalled();
    expect(pickVaults).not.toHaveBeenCalled();
  });

  it("does not ask before /v2/me has answered, nor when it fails", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/v/v1");
    expect(getVault).not.toHaveBeenCalled();
    cleanup();

    getMe.mockRejectedValue(new Error("down"));
    show("/o/o1/v/v1");
    await screen.findByRole("button", { name: /account menu/ });
    expect(getVault).not.toHaveBeenCalled();
    expect(screen.queryByRole("combobox", { name: /switch vault/ })).toBeNull();
  });

  // /account names no organization in its URL: the API client would send
  // none, so the switcher is not drawn and asks nothing there.
  it("on /account, draws no switcher and asks nothing", async () => {
    window.localStorage.setItem("onecli:last-vault:o1", "v2");
    getMe.mockResolvedValue(ME);
    show("/account");
    await screen.findByRole("button", { name: /account menu/ });
    expect(screen.queryByRole("combobox", { name: /switch vault/ })).toBeNull();
    expect(getVault).not.toHaveBeenCalled();
    // The sidebar still leads back into the vault.
    expect(
      within(screen.getByRole("navigation", { name: "Vault" }))
        .getAllByRole("link")
        .map((a) => a.getAttribute("href"))[0],
    ).toBe("/o/o1/v/v2");
  });
});

describe("the profile in the new shell", () => {
  afterEach(() => {
    document.cookie = "onecli-default-org=;path=/;max-age=0";
  });

  it("draws the oldest organization's sidebar on /account when none was opened", async () => {
    getMe.mockResolvedValue({ ...ME, activeOrganizationId: null });
    show("/account");
    const account = await screen.findByRole("button", { name: /account menu/ });
    expect(account).toHaveTextContent("OneCLI");
    expect(screen.getByText("the page")).toBeInTheDocument();
  });

  it("keeps the organization last opened on /account", async () => {
    document.cookie = "onecli-default-org=o2;path=/";
    getMe.mockResolvedValue({ ...ME, activeOrganizationId: null });
    show("/account");
    const account = await screen.findByRole("button", { name: /account menu/ });
    expect(account).toHaveTextContent("Second Org");
  });

  it("ignores a last-opened organization the person is no longer in", async () => {
    document.cookie = "onecli-default-org=o9;path=/";
    getMe.mockResolvedValue({ ...ME, activeOrganizationId: null });
    show("/account");
    const account = await screen.findByRole("button", { name: /account menu/ });
    expect(account).toHaveTextContent("OneCLI");
  });

  it("draws no sidebar on /account for a person with no organization", async () => {
    getMe.mockResolvedValue({ ...ME, organizations: [] });
    show("/account");
    expect(await screen.findByText("the page")).toBeInTheDocument();
    await vi.waitFor(() => expect(getMe).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /account menu/ })).toBeNull();
  });

  it("links Account in the account menu to /account", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/vaults");
    await userEvent.click(
      await screen.findByRole("button", { name: /account menu/ }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Account" }),
    ).toHaveAttribute("href", "/account");
  });
});

describe("ScreensShell: the wordmark and Search", () => {
  it("draws the OneCLI logo picture, linking to the organization's home", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/vaults");
    const mark = screen.getByRole("link", { name: "OneCLI, home" });
    expect(mark).toHaveAttribute("href", "/o/o1");
    // The picture carries the word, so no text sits beside it to drift
    // out of line. One copy per theme.
    expect(mark).toHaveTextContent("");
    const sources = within(mark)
      .getAllByRole("img", { name: "OneCLI" })
      .map((img) => img.getAttribute("src") ?? "");
    expect(sources).toEqual([
      expect.stringContaining("onecli-full-logo.png"),
      expect.stringContaining("onecli-full-logo-dark.png"),
    ]);
  });

  it("has a Search button in the top bar, its ⌘K hint in a tooltip, that opens the dialog", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1");
    const search = screen.getByRole("button", { name: "Search" });
    expect(
      container.querySelector('[data-slot="screens-top-bar"]'),
    ).toContainElement(search);
    // The icon carries no words: Search is its name.
    expect(search).toHaveTextContent("");
    expect(search).toHaveAttribute("aria-keyshortcuts", "Meta+K Control+K");
    await userEvent.hover(search);
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent("Search");
    expect(tip).toHaveTextContent("⌘K");
    await userEvent.click(search);
    expect(
      await screen.findByPlaceholderText("Search pages and vaults…"),
    ).toBeInTheDocument();
  });

  it("opens on Ctrl+K and ⌘K, claiming the key only to open", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    const ctrl = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      cancelable: true,
    });
    document.dispatchEvent(ctrl);
    expect(ctrl.defaultPrevented).toBe(true);
    await screen.findByPlaceholderText("Search pages and vaults…");
    const again = new KeyboardEvent("keydown", {
      key: "k",
      metaKey: true,
      cancelable: true,
    });
    document.dispatchEvent(again);
    expect(again.defaultPrevented).toBe(false);
    const plain = new KeyboardEvent("keydown", { key: "k", cancelable: true });
    document.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);
  });

  it("leaves Ctrl+K alone while the user types in a field", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    const field = document.createElement("input");
    document.body.append(field);
    const typed = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    field.dispatchEvent(typed);
    expect(typed.defaultPrevented).toBe(false);
    expect(
      screen.queryByPlaceholderText("Search pages and vaults…"),
    ).toBeNull();
    field.remove();
  });

  it("lists the open vault's pages, Usage and the vaults from /v2, and goes to the one picked", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/v/v2");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog
        .getAllByRole("option")
        .slice(0, 6)
        .map((row) => row.textContent),
    ).toEqual([
      "Overview",
      "Agent sessions",
      "Services",
      "Identities",
      "Activity",
      "Usage",
    ]);
    await userEvent.click(dialog.getByRole("option", { name: "Services" }));
    expect(push).toHaveBeenCalledWith("/o/o1/v/v2/services");

    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    const again = within(await screen.findByRole("dialog"));
    await userEvent.click(await again.findByText("Engineering"));
    expect(push).toHaveBeenLastCalledWith("/o/o1/v/v1");
    expect(pickVaults).toHaveBeenCalled();
  });

  it("says what to do when the vault search fails", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    pickVaults.mockRejectedValue(new Error("down"));
    show("/o/o1");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    await userEvent.type(
      await screen.findByPlaceholderText("Search pages and vaults…"),
      "zzz",
    );
    expect(
      await screen.findByText("Could not search vaults. Close and try again."),
    ).toBeInTheDocument();
  });
});

describe("ScreensShell: the hosted-only parts", () => {
  afterEach(() => {
    edition.hosted = false;
  });

  it("the public build draws Usage alone under Organization: no Team, paid-plan row or credits pill", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    expect(screen.queryByText(/credits/)).toBeNull();
    expect(screen.queryByText(/Team/)).toBeNull();
    // The paid-plan row, by its word in any case.
    expect(screen.queryByText(/bill/i)).toBeNull();
    expect(screen.queryByTestId("org-nav")).toBeNull();
    const org = within(
      screen.getByRole("navigation", { name: "Organization" }),
    );
    expect(org.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "Usage",
    ]);
    // Readable in light: the muted token, not the sidebar's faded label.
    expect(screen.getByText("Organization")).toHaveClass(
      "text-muted-foreground",
    );
  });

  it("the hosted build adds its rows under Usage, in the one Organization section", () => {
    edition.hosted = true;
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    const org = within(
      screen.getByRole("navigation", { name: "Organization" }),
    );
    expect(org.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      "Usage",
      "Team",
    ]);
    expect(screen.getAllByText("Organization")).toHaveLength(1);
  });

  it("the public build has no organization switcher: the top bar holds the vault's alone", async () => {
    getMe.mockResolvedValue(ME);
    const { container } = show("/o/o1/v/v1");
    expect(screen.queryByTestId("org-switcher")).toBeNull();
    const switchers = within(
      screen.getByRole("navigation", { name: "Organization and vault" }),
    );
    expect(
      await switchers.findByRole("combobox", {
        name: "Engineering, switch vault",
      }),
    ).toBeInTheDocument();
    expect(switchers.getAllByRole("combobox")).toHaveLength(1);
    // Nothing under the logo: the sidebar is the logo, then the one menu.
    expect(
      container.querySelector('[data-slot="sidebar-header"]')?.children,
    ).toHaveLength(1);
  });

  it("the hosted build puts its organization switcher in the top bar, before the vault's", async () => {
    edition.hosted = true;
    getMe.mockResolvedValue(ME);
    const { container } = show("/o/o1/v/v1");
    const org = screen.getByTestId("org-switcher");
    expect(org).toHaveTextContent("switch from o1");
    expect(
      container.querySelector('[data-slot="screens-top-bar"]'),
    ).toContainElement(org);
    const vaultSwitcher = await screen.findByRole("combobox", {
      name: "Engineering, switch vault",
    });
    expect(
      org.compareDocumentPosition(vaultSwitcher) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Not in the sidebar any more.
    expect(
      container.querySelector('[data-slot="sidebar"]'),
    ).not.toContainElement(org);
  });

  it("the hosted build draws the credits pill in the top bar", () => {
    edition.hosted = true;
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1");
    const bar = container.querySelector('[data-slot="screens-top-bar"]');
    expect(bar).toHaveTextContent("3,310 / 5,000 credits");
  });
});

describe("ScreensShell: the sidebar's footer", () => {
  it("the open-source build's Help is the community, in a new tab", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    const help = screen.getByRole("link", {
      name: "Help, opens in a new tab",
    });
    expect(help).toHaveAttribute("href", "https://discord.gg/PSztzsQB3g");
    expect(help).toHaveAttribute("target", "_blank");
    expect(screen.queryByRole("button", { name: "Help" })).toBeNull();
  });

  it("has Docs (a new tab) and the build's Help side by side", () => {
    edition.hosted = true;
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    const docs = screen.getByRole("link", {
      name: "Docs, opens in a new tab",
    });
    const help = screen.getByRole("button", { name: "Help" });
    expect(docs).toHaveAttribute("href", "https://onecli.sh/docs");
    expect(docs).toHaveAttribute("target", "_blank");
    expect(docs).toHaveAttribute("rel", "noopener noreferrer");
    expect(docs.parentElement).toBe(help.parentElement);
    edition.hosted = false;
  });

  it("the person card shows initials, name and organization", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1");
    const card = await screen.findByRole("button", { name: /account menu/ });
    expect(card).toHaveTextContent("TL");
    expect(card).toHaveTextContent("Tomer Levi");
    expect(card).toHaveTextContent("OneCLI");
  });
});

/**
 * Switching organization. Next writes the new address only once the
 * navigation commits, so the shell (which outlives the page) is drawn for
 * the next organization while `window.location` still names the last one.
 * Each test below holds the address back like that.
 */
describe("ScreensShell: switching organization", () => {
  const ORG_VAULTS: Record<string, Vault[]> = {
    o1: [vault("v1", "Engineering"), vault("v2", "Staging")],
    o2: [vault("v9", "Second vault")],
  };

  beforeEach(() => {
    getMe.mockResolvedValue(ME);
    // The request names the organization of the screen on display, as
    // `apiFetch` sends it.
    getVault.mockImplementation(async (id) => {
      const found = ORG_VAULTS[getOrganizationId() ?? ""]?.find(
        (row) => row.id === id,
      );
      if (!found) throw new Error("not found");
      return found;
    });
    pickVaults.mockImplementation(async () => ({
      data: ORG_VAULTS[getOrganizationId() ?? ""] ?? [],
      nextCursor: null,
    }));
  });

  afterEach(() => window.history.replaceState(null, "", "/"));

  const tree = (client: QueryClient) => (
    <QueryClientProvider client={client}>
      <ApiScopeProvider>
        <ScreensShell>
          <p>the page</p>
        </ScreensShell>
      </ApiScopeProvider>
    </QueryClientProvider>
  );

  /** The shell on `from`, and a way to draw it for `to` while the address
   *  still names `from`, as during a navigation's render. */
  const showThenSwitch = (from: string) => {
    window.history.replaceState(null, "", from);
    state.pathname = from;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(tree(client));
    return (to: string) => {
      state.pathname = to;
      view.rerender(tree(client));
    };
  };

  const switcher = () =>
    screen.findByRole("combobox", { name: /switch vault/ });

  it("names the next organization's vault, never the last one's", async () => {
    const switchTo = showThenSwitch("/o/o1/v/v1");
    await waitFor(async () =>
      expect(await switcher()).toHaveTextContent("Engineering"),
    );

    // The address still names o1 while the shell draws o2.
    switchTo("/o/o2/v/v9");
    expect(window.location.pathname).toBe("/o/o1/v/v1");
    // Not for a moment: o1's cached vault never stands in for o2's.
    expect(screen.queryByText("Engineering")).toBeNull();
    await waitFor(async () =>
      expect(await switcher()).toHaveTextContent("Second vault"),
    );
    expect(screen.queryByText("Engineering")).toBeNull();
  });

  it("the sidebar's rows follow each organization's own last vault", async () => {
    window.localStorage.setItem("onecli:last-vault:o1", "v2");
    window.localStorage.setItem("onecli:last-vault:o2", "v9");
    const overview = () =>
      within(screen.getByRole("navigation", { name: "Vault" }))
        .getAllByRole("link")[0]
        ?.getAttribute("href");
    const switchTo = showThenSwitch("/o/o1/usage");
    expect(overview()).toBe("/o/o1/v/v2");
    switchTo("/o/o2/usage");
    expect(overview()).toBe("/o/o2/v/v9");
  });

  it("lists the next organization's vaults once opened, not the last one's", async () => {
    const switchTo = showThenSwitch("/o/o1/v/v1");
    await userEvent.click(await switcher());
    await screen.findByRole("option", { name: /Staging/ });
    await userEvent.keyboard("{Escape}");
    switchTo("/o/o2/v/v9");
    await userEvent.click(await switcher());
    await waitFor(() =>
      expect(
        screen.getAllByRole("option").map((row) => row.textContent),
      ).toEqual(["SvSecond vault, open now", "All vaults", "New vault"]),
    );
  });

  it("closes a dialog left open in the sidebar, instead of carrying it on", async () => {
    edition.hosted = true;
    const switchTo = showThenSwitch("/o/o1");
    await userEvent.click(screen.getByRole("button", { name: "Help" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("help");
    // Back while the dialog is open: the sidebar now belongs to o2.
    switchTo("/o/o2");
    expect(screen.queryByRole("dialog")).toBeNull();
    edition.hosted = false;
  });
});
