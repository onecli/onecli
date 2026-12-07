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
import type { V2Approval, V2ApprovalList } from "@/lib/api/v2-approvals";
import { stubMatchMedia } from "@/test/match-media";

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
const personalVault = vi.hoisted(() =>
  vi.fn<(orgId?: string) => Promise<V2Page<Vault>>>(),
);
const getVault = vi.hoisted(() => vi.fn<(id: string) => Promise<Vault>>());
vi.mock("@/lib/api/v2-vaults", () => ({
  list: listVaults,
  pick: pickVaults,
  personal: personalVault,
  get: getVault,
}));

// The approvals bell and its gateway poll.
const listPending = vi.hoisted(() => vi.fn(async () => []));
vi.mock("@/lib/api/approvals", () => ({ listPending }));

// The 3.0 bell's read: `/v2/approvals`, what waits on the person.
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

// The hosted-only parts, by default as the public build has them (its
// fallbacks). A suite below swaps in stand-ins for the hosted build.
const edition = vi.hoisted(() => ({ hosted: false }));
vi.mock("@private/org-nav", async () => {
  const publicCopy = await import("@/private-fallback/org-nav");
  return {
    OrgNavSection: (props: { orgId: string }) =>
      edition.hosted ? (
        <p data-testid="org-nav">Organization</p>
      ) : (
        publicCopy.OrgNavSection(props)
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

// The row under the logo: the Search box in the public build. The build's
// own row (its suite: `private/org-switcher/`) puts the organization
// switcher beside Search as an icon: a stand-in for the switcher here, the
// real icon.
vi.mock("@private/org-search-row", async () => {
  const publicCopy = await import("@/private-fallback/org-search-row");
  const { ScreensSearch } = await import("./screens-search");
  return {
    OrgSearchRow: (props: { orgId: string }) =>
      edition.hosted ? (
        <div data-testid="org-search-row">
          <p>switch from {props.orgId}</p>
          <ScreensSearch orgId={props.orgId} variant="icon" />
        </div>
      ) : (
        <publicCopy.OrgSearchRow {...props} />
      ),
  };
});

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
  agentId: "agent_1_0123456",
  agentName: "Deploy bot",
  app: "github",
  itemId: "i1",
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

const vault = (id: string, name: string): Vault => ({
  id,
  name,
  slug: null,
  personal: false,
  agentCount: 0,
  itemCount: 0,
  lastUsedAt: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  members: [],
  memberCount: 0,
  logoUrl: null,
});

const VAULTS = [vault("v1", "Engineering"), vault("v2", "Staging")];

beforeEach(() => {
  window.localStorage.clear();
  listVaults.mockResolvedValue({ data: VAULTS, nextCursor: null });
  pickVaults.mockResolvedValue({ data: VAULTS, nextCursor: null });
  personalVault.mockResolvedValue({ data: [], nextCursor: null });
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
  listPending.mockClear();
  listWaiting.mockReset();
  listWaiting.mockResolvedValue({
    data: [],
    nextCursor: null,
    truncated: false,
  });
  pickVaults.mockReset();
  personalVault.mockReset();
  getVault.mockReset();
  push.mockClear();
});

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

  it("draws the page, the sidebar's rows for the URL's organization, and Docs", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/vaults");
    expect(screen.getByText("the page")).toBeInTheDocument();
    const pages = within(screen.getByRole("navigation", { name: "Pages" }));
    expect(
      pages
        .getAllByRole("link")
        .map((a) => [a.textContent, a.getAttribute("href")]),
    ).toEqual([
      ["Overview", "/o/o1"],
      ["Vaults", "/o/o1/vaults"],
      ["Agents", "/o/o1/agents"],
      ["Usage", "/o/o1/usage"],
    ]);
    const docs = screen.getByRole("link", { name: /Docs/ });
    expect(docs).toHaveAttribute("target", "_blank");
    expect(docs).toHaveAttribute("rel", "noopener noreferrer");
    expect(docs).toHaveAccessibleName("Docs, opens in a new tab");
  });

  it("marks only the row that owns the page as current", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/i/i1");
    const pages = within(screen.getByRole("navigation", { name: "Pages" }));
    expect(pages.getByRole("link", { name: "Vaults" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    for (const name of ["Overview", "Agents", "Usage"]) {
      expect(pages.getByRole("link", { name })).not.toHaveAttribute(
        "aria-current",
      );
    }
  });

  it("marks Agents, not Vaults, on an agent's page", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/a/a1");
    const pages = within(screen.getByRole("navigation", { name: "Pages" }));
    expect(pages.getByRole("link", { name: "Agents" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(pages.getByRole("link", { name: "Vaults" })).not.toHaveAttribute(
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
    const vaults = () =>
      within(screen.getByRole("navigation", { name: "Pages" })).getByRole(
        "link",
        { name: "Vaults" },
      );

    vaults().focus();
    expect(screen.queryByRole("tooltip")).toBeNull();
    vaults().blur();

    await userEvent.click(
      screen.getByRole("button", { name: "Toggle Sidebar" }),
    );
    vaults().focus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Vaults");
  });

  it("draws no gateway bell under /o, and never asks the gateway", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/vaults");
    expect(
      screen.queryByRole("button", { name: "Pending approvals" }),
    ).toBeNull();
    expect(listPending).not.toHaveBeenCalled();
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

  it("shows the bell with no badge when nothing waits", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1");
    expect(
      await screen.findByRole("button", { name: "No requests waiting on you" }),
    ).toBeInTheDocument();
    expect(container.querySelector('[data-slot="waiting-badge"]')).toBeNull();
  });

  it("opens a named list: each waiting request with Deny and Approve, and a way to all activity", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    // The badge and the opened list share one read: every call answers it.
    listWaiting.mockResolvedValue({
      data: [WAITING],
      nextCursor: null,
      truncated: false,
    });
    show("/o/o1");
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
    ).toHaveAttribute("href", "/o/o1/activity");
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

  it("draws no 3.0 bell off the /o screens, and asks nothing", async () => {
    getMe.mockResolvedValue(ME);
    show("/account");
    await screen.findByRole("button", { name: /account menu/ });
    expect(screen.queryByRole("link", { name: /waiting on you/ })).toBeNull();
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
    // Switching organization is the top of the sidebar's job: no list of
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

describe("ScreensShell: the vaults under the Vaults row", () => {
  const list = () => screen.findByRole("list", { name: "Your vaults" });
  /** The list once its rows are in: it shows a skeleton first. */
  const loaded = async () => {
    const vaults = within(await list());
    await vaults.findAllByRole("link");
    return vaults;
  };

  it("lists the person's vaults, each a link built from its id", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1");
    expect(
      (await loaded())
        .getAllByRole("link")
        // The accessible name: the tile beside the name is aria-hidden.
        .map((a) => [a.getAttribute("href"), a.textContent]),
    ).toEqual([
      ["/o/o1/v/v1", "EnEngineering"],
      ["/o/o1/v/v2", "StStaging"],
    ]);
    // The same read as the Vaults page's first page: one cache entry.
    expect(listVaults).toHaveBeenCalledTimes(1);
    expect(listVaults).toHaveBeenCalledWith({ q: "", cursor: null }, undefined);
  });

  it("draws a vault's name as text, and its link from the id alone", async () => {
    getMe.mockResolvedValue(ME);
    listVaults.mockResolvedValue({
      data: [{ ...vault("a/../b", "<i>x</i>") }],
      nextCursor: null,
    });
    const { container } = show("/o/o1");
    const link = (await loaded()).getByRole("link");
    expect(link).toHaveTextContent("<i>x</i>");
    expect(link).toHaveAttribute("href", "/o/o1/v/a%2F..%2Fb");
    expect(container.querySelector("i")).toBeNull();
  });

  // The stranger case: `/v2/me` does not list the URL's organization, the
  // page says "Not found", and nothing may ask for that organization's
  // vaults.
  it("never asks for the vaults of an organization the person is not in", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/someone-elses/vaults");
    await screen.findByRole("button", { name: /account menu/ });
    expect(listVaults).not.toHaveBeenCalled();
    expect(screen.queryByRole("list", { name: "Your vaults" })).toBeNull();
  });

  // /account names no organization in its URL, so the list names the
  // account's organization itself: the vaults stay open there too.
  it("on /account, keeps the vaults open, read for the account's organization", async () => {
    getMe.mockResolvedValue(ME);
    show("/account");
    await screen.findByRole("button", { name: /account menu/ });
    expect(
      screen.getByRole("navigation", { name: "Pages" }),
    ).toBeInTheDocument();
    expect(await list()).toBeInTheDocument();
    expect(listVaults).toHaveBeenCalledWith({ q: "", cursor: null }, "o1");
  });

  it("does not ask before /v2/me has answered, nor when it fails", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    expect(listVaults).not.toHaveBeenCalled();
    cleanup();

    getMe.mockRejectedValue(new Error("down"));
    show("/o/o1");
    await screen.findByRole("button", { name: /account menu/ });
    expect(listVaults).not.toHaveBeenCalled();
  });

  it("marks the open vault as the current page, and Vaults as its section", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2");
    const vaults = await loaded();
    expect(vaults.getByRole("link", { name: "Staging" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      vaults.getByRole("link", { name: "Engineering" }),
    ).not.toHaveAttribute("aria-current");
    // One "page" in the sidebar, not two.
    expect(
      within(screen.getByRole("navigation", { name: "Pages" })).getByRole(
        "link",
        { name: "Vaults" },
      ),
    ).toHaveAttribute("aria-current", "true");
  });

  it("folds with a labelled button, and remembers it", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2");
    const listEl = await list();
    const hide = screen.getByRole("button", { name: "Hide your vaults" });
    expect(hide).toHaveAttribute("aria-expanded", "true");
    expect(hide).toHaveAttribute("aria-controls", listEl.id);

    await userEvent.click(hide);
    expect(screen.queryByRole("list", { name: "Your vaults" })).toBeNull();
    const showButton = screen.getByRole("button", { name: "Show your vaults" });
    expect(showButton).toHaveAttribute("aria-expanded", "false");
    expect(showButton).not.toHaveAttribute("aria-controls");
    // With the list folded away, the Vaults row is the current page again.
    expect(
      within(screen.getByRole("navigation", { name: "Pages" })).getByRole(
        "link",
        { name: "Vaults" },
      ),
    ).toHaveAttribute("aria-current", "page");

    // A reload: still folded.
    cleanup();
    show("/o/o1");
    await screen.findByRole("button", { name: /account menu/ });
    expect(
      screen.getByRole("button", { name: "Show your vaults" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Your vaults" })).toBeNull();

    await userEvent.click(
      screen.getByRole("button", { name: "Show your vaults" }),
    );
    expect(await list()).toBeInTheDocument();
  });

  it("folds for this page where the browser refuses storage", async () => {
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new DOMException("denied", "SecurityError");
      });
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("denied", "SecurityError");
      });
    try {
      getMe.mockResolvedValue(ME);
      show("/o/o1");
      expect(await list()).toBeInTheDocument();
      await userEvent.click(
        screen.getByRole("button", { name: "Hide your vaults" }),
      );
      // Nothing thrown at the person, and the button does what it says.
      expect(screen.queryByRole("list", { name: "Your vaults" })).toBeNull();
      await userEvent.click(
        screen.getByRole("button", { name: "Show your vaults" }),
      );
      expect(await list()).toBeInTheDocument();
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });

  it("leads to the whole list when there are more vaults than one page", async () => {
    getMe.mockResolvedValue(ME);
    listVaults.mockResolvedValue({ data: VAULTS, nextCursor: "c2" });
    show("/o/o1");
    const all = (await loaded()).getByRole("link", { name: "All vaults" });
    expect(all).toHaveAttribute("href", "/o/o1/vaults");
    expect(all).not.toHaveAttribute("aria-current");
  });

  it("has no All vaults row when every vault is listed", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1");
    await loaded();
    expect(screen.queryByRole("link", { name: "All vaults" })).toBeNull();
    // The first page held them all: nothing more is asked for.
    expect(personalVault).not.toHaveBeenCalled();
    expect(getVault).not.toHaveBeenCalled();
  });

  describe("with many vaults", () => {
    /** `n` shared vaults, t1 to tn, oldest first as the API lists them. */
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => vault(`t${i + 1}`, `Team ${i + 1}`));
    const PERSONAL: Vault = { ...vault("mine", "Personal"), personal: true };
    /** Where each row of the list leads, in order. */
    const hrefs = async () =>
      (await loaded()).getAllByRole("link").map((a) => a.getAttribute("href"));

    it("shows eight, the personal vault first, then All vaults", async () => {
      getMe.mockResolvedValue(ME);
      // A member who joined late: their vault is the newest, so the last.
      listVaults.mockResolvedValue({
        data: [...many(14), PERSONAL],
        nextCursor: null,
      });
      show("/o/o1");
      expect(await hrefs()).toEqual([
        "/o/o1/v/mine",
        ...[1, 2, 3, 4, 5, 6, 7].map((i) => `/o/o1/v/t${i}`),
        "/o/o1/vaults",
      ]);
      expect(personalVault).not.toHaveBeenCalled();
    });

    it("reads the personal vault on its own when the first page does not hold it", async () => {
      getMe.mockResolvedValue(ME);
      listVaults.mockResolvedValue({ data: many(50), nextCursor: "c2" });
      personalVault.mockResolvedValue({ data: [PERSONAL], nextCursor: null });
      show("/o/o1");
      expect(await hrefs()).toEqual([
        "/o/o1/v/mine",
        ...[1, 2, 3, 4, 5, 6, 7].map((i) => `/o/o1/v/t${i}`),
        "/o/o1/vaults",
      ]);
      // Scoped as the list is: by the URL's organization.
      expect(personalVault).toHaveBeenCalledWith(undefined);
    });

    it("keeps the open vault in view, marked, after the eight", async () => {
      getMe.mockResolvedValue(ME);
      listVaults.mockResolvedValue({ data: many(15), nextCursor: null });
      show("/o/o1/v/t12");
      expect(await hrefs()).toEqual([
        ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `/o/o1/v/t${i}`),
        "/o/o1/v/t12",
        "/o/o1/vaults",
      ]);
      expect(
        within(await list()).getByRole("link", { name: /Team 12/ }),
      ).toHaveAttribute("aria-current", "page");
      // Its row came from the list: no read of its own.
      expect(getVault).not.toHaveBeenCalled();
    });

    it("keeps an open vault the first page does not hold, from its own read", async () => {
      getMe.mockResolvedValue(ME);
      listVaults.mockResolvedValue({
        data: [PERSONAL, ...many(49)],
        nextCursor: "c2",
      });
      getVault.mockResolvedValue(vault("t77", "Team 77"));
      show("/o/o1/v/t77");
      const vaults = within(await list());
      const open = await vaults.findByRole("link", { name: /Team 77/ });
      expect(open).toHaveAttribute("aria-current", "page");
      expect(
        vaults.getAllByRole("link").map((a) => a.getAttribute("href")),
      ).toEqual([
        "/o/o1/v/mine",
        ...[1, 2, 3, 4, 5, 6, 7].map((i) => `/o/o1/v/t${i}`),
        "/o/o1/v/t77",
        "/o/o1/vaults",
      ]);
      expect(getVault).toHaveBeenCalledWith("t77");
      expect(personalVault).not.toHaveBeenCalled();
    });
  });

  it("shows no list, and no error, when the read fails", async () => {
    getMe.mockResolvedValue(ME);
    listVaults.mockRejectedValue(new Error("down"));
    show("/o/o1");
    await screen.findByRole("button", { name: /account menu/ });
    await vi.waitFor(() => expect(listVaults).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(screen.queryByText("Loading vaults")).toBeNull(),
    );
    expect(screen.queryByRole("list", { name: "Your vaults" })).toBeNull();
    expect(
      within(screen.getByRole("navigation", { name: "Pages" })).getByRole(
        "link",
        { name: "Vaults" },
      ),
    ).toBeInTheDocument();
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
  it("draws the OneCLI logo picture, linking to the overview", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/vaults");
    const mark = screen.getByRole("link", { name: "OneCLI, overview" });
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

  it("has a Search box with its ⌘K hint that opens the dialog", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    const box = screen.getByRole("button", { name: /Search/ });
    expect(box).toHaveTextContent("⌘K");
    await userEvent.click(box);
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

  it("lists pages and vaults from /v2, and goes to the one picked", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    await userEvent.click(screen.getByRole("button", { name: /Search/ }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Overview")).toBeInTheDocument();
    expect(dialog.queryByText("Agent profiles")).toBeNull();
    await userEvent.click(await dialog.findByText("Engineering"));
    expect(push).toHaveBeenCalledWith("/o/o1/v/v1");
    expect(pickVaults).toHaveBeenCalled();
  });

  it("says what to do when the vault search fails", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    pickVaults.mockRejectedValue(new Error("down"));
    show("/o/o1");
    await userEvent.click(screen.getByRole("button", { name: /Search/ }));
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

  it("the public build draws no Organization section, Team, paid-plan row or credits pill", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    expect(screen.queryByText(/credits/)).toBeNull();
    expect(screen.queryByText(/Organization/)).toBeNull();
    expect(screen.queryByText(/Team/)).toBeNull();
    // The paid-plan row, by its word in any case.
    expect(screen.queryByText(/bill/i)).toBeNull();
    expect(screen.queryByTestId("org-nav")).toBeNull();
  });

  it("the hosted build draws its Organization section in the sidebar", () => {
    edition.hosted = true;
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    expect(screen.getByTestId("org-nav")).toBeInTheDocument();
  });

  it("the public build has the Search box under the logo, and no switcher", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1");
    expect(screen.queryByTestId("org-search-row")).toBeNull();
    const logo = screen.getByRole("link", { name: "OneCLI, overview" });
    expect(logo.parentElement).toBe(
      container.querySelector('[data-slot="sidebar-header"]'),
    );
    const search = screen.getByRole("button", { name: /Search/ });
    expect(logo.nextElementSibling).toContainElement(search);
    expect(search).toHaveTextContent("⌘K");
  });

  it("the hosted build puts its organization switcher under the logo, with Search as an icon beside it", async () => {
    edition.hosted = true;
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1");
    const row = screen.getByTestId("org-search-row");
    expect(row).toHaveTextContent("switch from o1");
    const logo = screen.getByRole("link", { name: "OneCLI, overview" });
    expect(logo.parentElement).toBe(
      container.querySelector('[data-slot="sidebar-header"]'),
    );
    expect(logo.nextElementSibling).toBe(row);
    // The icon carries no words: Search is its name, and ⌘K is in the
    // tooltip it shows on hover.
    const search = within(row).getByRole("button", { name: "Search" });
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
    o2: [vault("v9", "Personal")],
  };

  beforeEach(() => {
    getMe.mockResolvedValue(ME);
    // The request names the organization of the screen on display, as
    // `apiFetch` sends it.
    listVaults.mockImplementation(async () => ({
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

  const vaultNames = async () => {
    const vaults = within(
      await screen.findByRole("list", { name: "Your vaults" }),
    );
    return (await vaults.findAllByRole("link")).map((a) =>
      a.getAttribute("href"),
    );
  };

  it("lists the next organization's vaults, never the last one's", async () => {
    const switchTo = showThenSwitch("/o/o1");
    expect(await vaultNames()).toEqual(["/o/o1/v/v1", "/o/o1/v/v2"]);

    // The address still names o1 while the shell draws o2.
    switchTo("/o/o2");
    expect(window.location.pathname).toBe("/o/o1");
    // Not for a moment: o1's cached rows never stand in for o2's.
    expect(screen.queryByText("Engineering")).toBeNull();
    await waitFor(async () =>
      expect(await vaultNames()).toEqual(["/o/o2/v/v9"]),
    );
    expect(screen.queryByText("Engineering")).toBeNull();
  });

  it("shows the next organization's own loading state, not the last one's rows", async () => {
    const switchTo = showThenSwitch("/o/o1");
    await vaultNames();
    listVaults.mockImplementation(() => new Promise(() => {}));
    switchTo("/o/o2");
    const vaults = within(
      await screen.findByRole("list", { name: "Your vaults" }),
    );
    expect(vaults.getByText("Loading vaults")).toBeInTheDocument();
    expect(vaults.queryByRole("link")).toBeNull();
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
