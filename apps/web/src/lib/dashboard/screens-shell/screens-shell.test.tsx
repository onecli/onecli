// @vitest-environment jsdom
import {
  act,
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

// The vaults' names, one read for every row of the bell's list.
const readVaultNames = vi.hoisted(() =>
  vi.fn<() => Promise<{ id: string; name: string }[]>>(),
);
vi.mock("@/lib/api/v2-usage", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-usage")>()),
  vaultNames: readVaultNames,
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

// Get started's reads. Each vault answers for itself: v1 has nothing yet,
// v2 is set up (a machine, a service of its own and a session). The
// person has no device.
const SET_UP_VAULT = "v2";
const getStarted = vi.hoisted(() => ({
  listDevices: vi.fn(async () => ({ data: [], nextCursor: null })),
  listMachines: vi.fn(async (vaultId: string) => ({
    data: vaultId === "v2" ? [{ id: "mch1" }] : [],
    nextCursor: null,
  })),
  listServices: vi.fn(async (vaultId: string) => ({
    data: vaultId === "v2" ? [{ id: "gh", hosts: ["api.github.com"] }] : [],
    nextCursor: null,
  })),
  listSessions: vi.fn(async (query: { vaultId?: string }) => ({
    data: query.vaultId === "v2" ? [{ id: "s1" }] : [],
    nextCursor: null,
  })),
}));
vi.mock("@/lib/api/v2-devices", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-devices")>()),
  listDevices: getStarted.listDevices,
}));
vi.mock("@/lib/api/v2-machines", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-machines")>()),
  listOfVault: getStarted.listMachines,
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  list: getStarted.listServices,
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  list: getStarted.listSessions,
}));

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
  command: null,
  commandOnly: false,
  commandReadsOnly: false,
  request: {
    method: "POST",
    host: "api.github.com",
    path: "/repos/acme/web/pulls",
    action: "Open a pull request",
    details: [],
  },
  createdAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  expiresAt: null,
  kept: true,
  state: "waiting",
  sendFailure: null,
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
  readVaultNames.mockResolvedValue(
    VAULTS.map(({ id, name }) => ({ id, name })),
  );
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
  listWaiting.mockResolvedValue({
    data: [],
    nextCursor: null,
    truncated: false,
  });
  pickVaults.mockReset();
  getVault.mockReset();
  readVaultNames.mockReset();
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
      ["Secret managers", "/o/o1/v/v1/secret-managers"],
      ["Access", "/o/o1/v/v1/access"],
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

  it("marks Services while an app of the open vault needs a new sign-in, and no other row", async () => {
    getMe.mockResolvedValue(ME);
    getVault.mockResolvedValue({
      ...vault("v1", "Engineering"),
      needsAttention: true,
      needsAttentionSince: "2026-12-18T11:00:00.000Z",
    });
    show("/o/o1/v/v1");
    const rows = within(screen.getByRole("navigation", { name: "Vault" }));
    const services = await rows.findByRole("link", {
      name: "Services, an app needs a new sign-in",
    });
    expect(
      services.querySelector('[data-slot="attention-mark"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByRole("complementary", { name: "Sidebar" })
        .querySelectorAll('[data-slot="attention-mark"]'),
    ).toHaveLength(1);
  });

  it("marks no row while every app of the open vault is signed in", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v1");
    await screen.findByRole("button", { name: /account menu/ });
    await vi.waitFor(() => expect(getVault).toHaveBeenCalled());
    expect(document.querySelector('[data-slot="attention-mark"]')).toBeNull();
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
      "/o/o1/v/v2/secret-managers",
      "/o/o1/v/v2/access",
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
    ["/o/o1/v/v1/secret-managers", "Secret managers"],
    ["/o/o1/v/v1/access/machines/mch1", "Access"],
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

  // The bar is 48px tall and its controls stand apart, so each takes taps
  // from a 44px box on a touch screen without lying over another.
  it("gives the top bar's controls a finger's reach on a touch screen", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2/services");
    const reached = [
      screen.getByRole("button", { name: "Toggle Sidebar" }),
      await screen.findByRole("combobox", { name: "Staging, switch vault" }),
      await screen.findByRole("button", { name: /waiting on you/ }),
    ];
    for (const control of reached) expect(control).toHaveClass("touch-reach");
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

  it("shows the bell with no badge when nothing waits", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1");
    expect(
      await screen.findByRole("button", { name: "No requests waiting on you" }),
    ).toBeInTheDocument();
    expect(container.querySelector('[data-slot="waiting-badge"]')).toBeNull();
  });

  it("shields dashboard buttons while the bell is open, even on wide touch screens", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1");
    const backdrop = () =>
      container.querySelector('[data-slot="waiting-backdrop"]');
    expect(backdrop()).toBeNull();
    await userEvent.click(
      await screen.findByRole("button", { name: "No requests waiting on you" }),
    );
    expect(backdrop()).toHaveClass("max-sm:block", "pointer-coarse:block");
    await userEvent.keyboard("{Escape}");
    expect(backdrop()).toBeNull();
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
    expect(await within(list).findByText(/^Deploy bot/)).toBeVisible();
    // The start of its id is there only when two sessions share the name.
    expect(within(list).queryByText(/agent_1_…/)).toBeNull();
    expect(within(list).getByText("Open a pull request")).toBeVisible();
    expect(within(list).getByRole("button", { name: "Deny" })).toBeEnabled();
    expect(within(list).getByRole("button", { name: "Approve" })).toBeEnabled();
    expect(
      within(list).getByRole("link", { name: "All activity" }),
    ).toHaveAttribute("href", "/o/o1/usage/activity?vault=v1");
  });

  it("names each waiting request's vault from one read, made once the bell is open", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    listWaiting.mockResolvedValue({
      data: [
        WAITING,
        { ...WAITING, id: "ap2", vaultId: "v2", sessionName: "Docs" },
        {
          ...WAITING,
          id: "ap3",
          vaultId: "vault_far_away",
          sessionName: "Far",
        },
      ],
      nextCursor: null,
      truncated: false,
    });
    show("/o/o1");
    const bell = await screen.findByRole("button", {
      name: "3 requests waiting on you",
    });
    expect(readVaultNames).not.toHaveBeenCalled();
    await userEvent.click(bell);
    const list = await screen.findByRole("dialog", {
      name: "Requests waiting on you",
    });
    expect(
      await within(list).findByText("Deploy bot · Engineering"),
    ).toBeVisible();
    expect(within(list).getByText("Docs · Staging")).toBeVisible();
    expect(within(list).getByText("Far · Vault vault_fa…")).toBeVisible();
    expect(readVaultNames).toHaveBeenCalledTimes(1);
    expect(getVault).not.toHaveBeenCalled();
  });

  it("tells apart two sessions of one name, and not two requests of one session", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    listWaiting.mockResolvedValue({
      data: [
        WAITING,
        { ...WAITING, id: "ap2", sessionId: "agent_2_0123456" },
        { ...WAITING, id: "ap3", sessionId: "other_1", sessionName: "Docs" },
        { ...WAITING, id: "ap4", sessionId: "other_1", sessionName: "Docs" },
      ],
      nextCursor: null,
      truncated: false,
    });
    show("/o/o1/v/v1");
    await userEvent.click(
      await screen.findByRole("button", { name: "4 requests waiting on you" }),
    );
    const list = await screen.findByRole("dialog", {
      name: "Requests waiting on you",
    });
    expect(
      await within(list).findByText(/^Deploy bot \(agent_1_…\)/),
    ).toBeVisible();
    expect(within(list).getByText(/^Deploy bot \(agent_2_…\)/)).toBeVisible();
    for (const docs of within(list).getAllByText(/^Docs/))
      expect(docs).not.toHaveTextContent("(");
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
    expect(await within(list).findByText(/^Deploy bot/)).toBeVisible();
    expect(
      within(list).getByRole("heading", { name: "1+ requests waiting on you" }),
    ).toBeVisible();
  });

  it("before a vault is known, All activity opens every vault's requests", async () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1/vaults");
    await userEvent.click(
      await screen.findByRole("button", { name: "No requests waiting on you" }),
    );
    const list = await screen.findByRole("dialog", {
      name: "Requests waiting on you",
    });
    expect(
      within(list).getByRole("link", { name: "All activity" }),
    ).toHaveAttribute("href", "/o/o1/usage/activity");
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
    expect(readVaultNames).not.toHaveBeenCalled();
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
      "EEngineering",
      "SStaging, open now",
      "All vaults",
      "New vault",
    ]);
    expect(pickVaults).toHaveBeenCalledWith("");
  });

  it("marks, in the list, only a vault with an app that needs a new sign-in", async () => {
    getMe.mockResolvedValue(ME);
    pickVaults.mockResolvedValue({
      data: [
        vault("v1", "Engineering"),
        {
          ...vault("v2", "Staging"),
          needsAttention: true,
          needsAttentionSince: "2026-12-18T11:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
    show("/o/o1/v/v1");
    await userEvent.click(await trigger("Engineering"));
    const rows = await screen.findAllByRole("option");
    const marked = rows.filter(
      (row) => row.querySelector('[data-slot="attention-mark"]') !== null,
    );
    expect(marked.map((row) => row.textContent)).toEqual([
      "SStaging, an app needs a new sign-in",
    ]);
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
      "EEngineering, open now",
      "DDana's vault",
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
      expect(await options()).toEqual(["TTeam 77", "All vaults", "New vault"]),
    );
  });

  // Under 16px iOS zooms the page when the search takes focus.
  it("draws the search at 16px on a touch screen", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2");
    await userEvent.click(await trigger("Staging"));
    expect(await screen.findByPlaceholderText("Search vaults…")).toHaveClass(
      "pointer-coarse:text-base",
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

  // On a phone the bar has room for the tile, not the name: the tile
  // stands for it, and the name stays the button's for a screen reader.
  // "Choose a vault" has no tile, so its words stay.
  it("on a phone shows the vault's tile, its name only to a screen reader", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v2/services");
    const open = await trigger("Staging");
    expect(within(open).getByText("S")).toBeInTheDocument();
    expect(within(open).getByText("Staging")).toHaveClass("max-sm:sr-only");
    cleanup();
    show("/o/o1/vaults");
    const none = await trigger("Choose a vault");
    expect(within(none).getByText("Choose a vault")).not.toHaveClass(
      "max-sm:sr-only",
    );
  });

  // Before the open vault is read the switcher holds its place: it never
  // says "Choose a vault" for a vault that is open.
  it("holds the open vault's place while it is read", async () => {
    getMe.mockResolvedValue(ME);
    getVault.mockImplementation(() => new Promise<Vault>(() => {}));
    const { container } = show("/o/o1/v/v2/services");
    expect(
      await screen.findByText("Loading the open vault"),
    ).toBeInTheDocument();
    const bar = container.querySelector('[data-slot="screens-top-bar"]');
    expect(bar?.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByText("Choose a vault")).toBeNull();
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

  it("holds the sidebar's place on /account until /v2/me says whose it is", async () => {
    let answer: (me: Me) => void = () => {};
    getMe.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { container } = show("/account");
    // Its skeleton, as wide as the sidebar, so the page does not move
    // sideways when the sidebar comes.
    const place = () => container.querySelector(".bg-sidebar.w-64");
    expect(place()).toBeInTheDocument();
    answer({ ...ME, activeOrganizationId: null });
    await screen.findByRole("button", { name: /account menu/ });
    expect(place()).toBeNull();
  });

  it("draws no sidebar skeleton on an organization's page", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    const { container } = show("/o/o1/vaults");
    expect(container.querySelector(".bg-sidebar.w-64")).toBeNull();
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

describe("ScreensShell: the wordmark", () => {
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

  it("has no Search in the top bar, and ⌘K opens nothing", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    show("/o/o1");
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
    const typed = new KeyboardEvent("keydown", {
      key: "k",
      metaKey: true,
      cancelable: true,
    });
    document.dispatchEvent(typed);
    expect(typed.defaultPrevented).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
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
      ).toEqual(["SSecond vault, open now", "All vaults", "New vault"]),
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

describe("ScreensShell: Get started", () => {
  beforeEach(() => {
    for (const read of Object.values(getStarted)) read.mockClear();
  });
  const getStartedCard = () =>
    screen.queryByRole("region", { name: "Get started" });

  it("is in the sidebar of the open vault while it has steps left", async () => {
    getMe.mockResolvedValue(ME);
    show("/o/o1/v/v1");
    const card = await screen.findByRole("region", { name: "Get started" });
    expect(within(card).getByText("0 of 3")).toBeVisible();
    expect(getStarted.listServices).toHaveBeenCalledWith("v1", { limit: 2 });
  });

  // `/account` names no organization, so its reads would not be the
  // vault's: the card is not drawn there, and asks nothing.
  it("is not drawn on /account, and asks nothing there", async () => {
    getMe.mockResolvedValue(ME);
    window.localStorage.setItem("onecli:last-vault:o1", "v1");
    show("/account");
    await screen.findByRole("button", { name: /account menu/ });
    expect(getStartedCard()).toBeNull();
    expect(getStarted.listDevices).not.toHaveBeenCalled();
    expect(getStarted.listServices).not.toHaveBeenCalled();
  });

  // "Setup done" is for the vault the person watched being set up. Another
  // vault that was set up already does not say it.
  it("keeps what it saw to each vault: a vault set up already has no card", async () => {
    getMe.mockResolvedValue(ME);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tree = () => (
      <QueryClientProvider client={client}>
        <ApiScopeProvider>
          <ScreensShell>
            <p>the page</p>
          </ScreensShell>
        </ApiScopeProvider>
      </QueryClientProvider>
    );
    state.pathname = "/o/o1/v/v1";
    const view = render(tree());
    expect(
      await screen.findByRole("region", { name: "Get started" }),
    ).toBeVisible();
    state.pathname = `/o/o1/v/${SET_UP_VAULT}`;
    view.rerender(tree());
    await waitFor(() =>
      expect(getStarted.listSessions).toHaveBeenCalledWith({
        vaultId: SET_UP_VAULT,
        limit: 1,
      }),
    );
    // Every read for it has answered and been drawn.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(getStartedCard()).toBeNull();
    expect(screen.queryByText("Setup done")).toBeNull();
  });
});
