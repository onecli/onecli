// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityRow } from "@/lib/api/v2-activity";
import type { Vault } from "@/lib/api/v2-vaults";
import {
  VAULT_HEADER_ACTIONS_CLASS,
  VAULT_HEADER_CLASS,
  VAULT_HEADER_TITLE_CLASS,
} from "./vault-header-classes";

// The address the screen reads and moves. The router (a real navigation)
// and the shallow pair (a move in place) are apart: see the stand-in.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(nav, "/o/o1/v/v1"),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
  rename: vi.fn<(id: string, name: string) => Promise<Vault>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  setLogo: vi.fn<(id: string, file: Blob) => Promise<{ logoUrl: string }>>(),
  removeLogo: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

// jsdom loads no image: a new one counts as in the cache at once.
vi.mock("@/lib/preload-image", () => ({ preloadImage: async () => {} }));

const activityApi = vi.hoisted(() => ({
  list: vi.fn(),
}));
vi.mock("@/lib/api/v2-activity", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-activity")>()),
  list: activityApi.list,
}));
const usageApi = vi.hoisted(() => ({ summary: vi.fn() }));
vi.mock("@/lib/api/v2-usage", () => ({
  summary: usageApi.summary,
  vaultNames: vi.fn(async () => []),
}));

const approvalsApi = vi.hoisted(() => ({ list: vi.fn(), decide: vi.fn() }));
vi.mock("@/lib/api/v2-approvals", () => approvalsApi);

vi.mock("@private/vault-share", () => ({
  VaultShare: ({
    vaultId,
    vaultName,
  }: {
    vaultId: string;
    vaultName: string;
  }) => (
    <button type="button">
      Share {vaultName} ({vaultId})
    </button>
  ),
  VaultShareSkeleton: () => null,
}));
// The services an admin shared with the vault: their own test file covers
// the section. Here, only where it sits and which vault it is told.
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: ({ vault }: { vault: { id: string; name: string } }) => (
    <p>
      Shared with {vault.id} ({vault.name})
    </p>
  ),
  // A request's details read these once a row is opened. None is here.
  useSharedServiceOptions: () => ({
    data: [],
    isError: false,
    error: null,
    complete: true,
  }),
  useCanOpenSharedServices: () => false,
}));

// The requests chart has its own tests: here, only which vault's.
vi.mock("./requests-box", () => ({
  RequestsBox: ({ vaultId }: { vaultId: string }) => (
    <p>requests chart of {vaultId}</p>
  ),
}));
// The waiting requests have their own tests: here, only which vault's, over
// the page under them.
vi.mock("@/lib/screens/activity/waiting-box", () => ({
  WaitingBox: ({
    vault,
    children,
  }: {
    vault: string | null;
    children: React.ReactNode;
  }) => (
    <>
      <p>waiting box of {vault}</p>
      {children}
    </>
  ),
}));
// The dialog has its own tests: here, only which vault it starts on.
vi.mock("@/lib/screens/sessions/new-session", () => ({
  NewSessionDialog: ({
    open,
    vault,
  }: {
    open: boolean;
    vault: { name: string };
  }) => (open ? <p>new session dialog on {vault.name}</p> : null),
}));

const { VaultOverviewScreen } = await import("./vault-overview-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { QUERY_STALE_MS } = await import("@/providers/query-provider");

const VAULT: Vault = aVault({
  sessionCount: 2,
  serviceCount: 3,
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "Vault not found.",
    details: [],
    requestId: "req-7",
  });

const show = (search = "") => {
  nav.start(search);
  const client = new QueryClient({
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
      <VaultOverviewScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
  return { client, ...view };
};

const usage = (today: number) => ({
  days: 14,
  total: today,
  byDay: [
    {
      date: "2026-12-06",
      count: 7,
      byResult: { allowed: 7, approval: 0, blocked: 0 },
    },
    {
      date: "2026-12-07",
      count: today,
      byResult: { allowed: today, approval: 0, blocked: 0 },
    },
  ],
  byVault: [],
  bySession: [],
  byResult: [],
  extra: [],
});

beforeEach(() => {
  usageApi.summary.mockResolvedValue(usage(0));
  approvalsApi.list.mockResolvedValue({ data: [] });
  activityApi.list.mockResolvedValue({ data: [], nextCursor: null });
});

afterEach(() => {
  for (const fn of Object.values(vaultsApi)) fn.mockReset();
  usageApi.summary.mockReset();
  approvalsApi.list.mockReset();
  activityApi.list.mockReset();
  nav.reset();
});

const numbers = () =>
  Object.fromEntries(
    screen
      .getAllByRole("term")
      .map((term) => [
        term.textContent,
        term.nextElementSibling?.textContent ?? null,
      ]),
  );

describe("a vault's Overview: reading", () => {
  it("shows a skeleton, then the vault's name, its tile and Share", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show();
    expect(screen.getByText("Loading vault")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Engineering" }),
    ).toBeInTheDocument();
    expect(vaultsApi.get).toHaveBeenCalledWith("v1");
    // A page of the vault, not a tab of it: the sidebar holds the others.
    expect(screen.queryByRole("tab")).toBeNull();
    expect(
      screen.getByRole("button", { name: /change vault image$/i }),
    ).toHaveTextContent("E");
    expect(
      screen.getByRole("button", { name: "Share Engineering (v1)" }),
    ).toBeInTheDocument();
  });

  it("gives the name its own line on a phone, as its skeleton does, with the controls under it", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    const { container } = show();
    // The skeleton's header, then the page's: the same three boxes.
    const boxes = () => {
      const header = container.querySelector(".max-sm\\:flex-wrap");
      return [
        header?.className,
        header?.children[0]?.className,
        header?.children[1]?.className,
      ];
    };
    const skeleton = boxes();
    await screen.findByRole("heading", { level: 1, name: "Engineering" });
    expect(boxes()).toEqual(skeleton);
    expect(boxes()).toEqual([
      VAULT_HEADER_CLASS,
      VAULT_HEADER_TITLE_CLASS,
      VAULT_HEADER_ACTIONS_CLASS,
    ]);
    // The name's line is the whole width on a phone, and the controls
    // keep to the end of theirs.
    expect(VAULT_HEADER_TITLE_CLASS).toContain("max-sm:basis-full");
    expect(VAULT_HEADER_ACTIONS_CLASS).toContain("max-sm:ml-auto");
  });

  it("sums the vault up in three numbers, with what waits answered under them", async () => {
    vaultsApi.get.mockResolvedValue({
      ...VAULT,
      serviceCount: 1455,
      sessionCount: 2,
    });
    usageApi.summary.mockResolvedValue(usage(31));
    approvalsApi.list.mockResolvedValue({
      data: [{ id: "ap1" }, { id: "ap2" }],
    });
    show();
    await waitFor(() =>
      expect(numbers()).toEqual({
        Services: "1,455",
        "Active sessions": "2",
        "Requests today (UTC)": "31",
      }),
    );
    // Today's count, of this vault alone, read over the chart's 14 days so
    // the number and the chart share one answer.
    expect(usageApi.summary).toHaveBeenCalledWith(14, { vault: "v1" });
    // No number counts what waits: it is listed here, with Approve and
    // Deny, and the bell counts it.
    expect(screen.queryByText("Waiting on you")).toBeNull();
    expect(screen.getByText("waiting box of v1")).toBeInTheDocument();
    // The vault's last 14 days of requests, after what waits.
    const chart = screen.getByText("requests chart of v1");
    expect(
      screen.getByText("waiting box of v1").compareDocumentPosition(chart) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("a number that cannot load says so, and the others still show", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    usageApi.summary.mockRejectedValue(refusal(503));
    show();
    await waitFor(() =>
      expect(numbers()).toEqual({
        Services: "3",
        "Active sessions": "2",
        "Requests today (UTC)": "?",
      }),
    );
    expect(screen.getByText("Could not load")).toBeInTheDocument();
  });

  it("leads with how to start a session while none is live", async () => {
    vaultsApi.get.mockResolvedValue({ ...VAULT, sessionCount: 0 });
    const { client } = show();
    const card = within(
      await screen.findByRole("region", {
        name: "No agent session is active on this vault",
      }),
    );
    // On the person's own computer no token is needed.
    expect(card.getByText("onecli run -- claude")).toBeInTheDocument();
    await userEvent.click(
      card.getByRole("button", { name: "New agent session" }),
    );
    expect(
      screen.getByText("new session dialog on Engineering"),
    ).toBeInTheDocument();
    // The session is live: the card goes, the dialog (and its token) stays.
    vaultsApi.get.mockResolvedValue({ ...VAULT, sessionCount: 1 });
    await client.invalidateQueries();
    await waitFor(() =>
      expect(
        screen.queryByRole("region", {
          name: "No agent session is active on this vault",
        }),
      ).toBeNull(),
    );
    expect(
      screen.getByText("new session dialog on Engineering"),
    ).toBeInTheDocument();
  });

  it("does not offer it once the vault has a session", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show();
    await screen.findByRole("heading", { level: 1, name: "Engineering" });
    expect(
      screen.queryByRole("region", {
        name: "No agent session is active on this vault",
      }),
    ).toBeNull();
  });

  it("lists the five newest requests of this vault, and no more", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    const request = (n: number): ActivityRow => ({
      id: `r${n}`,
      createdAt: "2026-11-26T10:00:00.000Z",
      vaultId: "v1",
      sessionId: "s1",
      sessionName: "qa-7f3a",
      sessionStartedBy: {
        person: "Ada Lovelace",
        identity: null,
        mcpApp: null,
      },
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
    });
    activityApi.list.mockResolvedValue({
      data: [1, 2, 3, 4, 5, 6].map(request),
      nextCursor: "c2",
    });
    show();
    const section = within(
      await screen.findByRole("region", { name: "Newest activity" }),
    );
    for (const n of [1, 2, 3, 4, 5])
      expect(await section.findByText(`/repos/${n}`)).toBeInTheDocument();
    expect(section.queryByText("/repos/6")).toBeNull();
    expect(section.queryByText(/No requests yet/)).toBeNull();
    expect(activityApi.list).toHaveBeenCalledWith({ vault: "v1" }, null);
  });

  it("says so when the vault has no activity, and links to all of it", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show();
    expect(
      await screen.findByText(
        /No requests yet\. When an agent uses this vault/,
      ),
    ).toBeInTheDocument();
    expect(activityApi.list).toHaveBeenCalledWith({ vault: "v1" }, null);
    expect(screen.getByRole("link", { name: "All activity" })).toHaveAttribute(
      "href",
      "/o/o1/usage/activity?vault=v1",
    );
  });

  it("keeps the rest of the page when the newest activity fails, and retries it in place", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    activityApi.list.mockRejectedValue(refusal(503));
    show();
    expect(
      await screen.findByText("Could not load the newest activity"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Engineering" }),
    ).toBeInTheDocument();
    activityApi.list.mockResolvedValue({ data: [], nextCursor: null });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/No requests yet/)).toBeInTheDocument();
  });

  it.each([404, 403])("shows Not found for a %i", async (status) => {
    vaultsApi.get.mockRejectedValue(refusal(status));
    show();
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/req-7/)).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Newest activity" }),
    ).toBeNull();
  });
});

describe("a vault: its menu", () => {
  const openMenu = async (entry: string) => {
    await userEvent.click(
      await screen.findByRole("button", {
        name: "More actions for Engineering",
      }),
    );
    await userEvent.click(await screen.findByRole("menuitem", { name: entry }));
  };

  it("offers its menu, its image and Share only to who manages the vault", async () => {
    const entries = async () => {
      await userEvent.click(
        await screen.findByRole("button", {
          name: "More actions for Engineering",
        }),
      );
      return (await screen.findAllByRole("menuitem")).map(
        (item) => item.textContent,
      );
    };
    vaultsApi.get.mockResolvedValue(VAULT);
    const managed = show();
    const all = await entries();
    expect(all).toContain("Rename");
    expect(all).toContain("Delete vault");
    await userEvent.keyboard("{Escape}");

    expect(
      screen.getByRole("button", { name: /change vault image/i }),
    ).toBeInTheDocument();
    managed.unmount();

    // Someone who only uses it: no menu, no image button, no Share.
    vaultsApi.get.mockResolvedValue({ ...VAULT, canManage: false });
    show();
    await screen.findByRole("heading", { level: 1, name: "Engineering" });
    expect(
      screen.queryByRole("button", { name: "More actions for Engineering" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /change vault image/i }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /^Share/ })).toBeNull();
  });

  it("renames the vault, and the page shows the new name", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show();
    await openMenu("Rename");
    const field = await screen.findByRole("textbox");
    await userEvent.clear(field);
    await userEvent.type(field, "Platform");
    vaultsApi.rename.mockResolvedValue({ ...VAULT, name: "Platform" });
    vaultsApi.get.mockResolvedValue({ ...VAULT, name: "Platform" });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(vaultsApi.rename).toHaveBeenCalledWith("v1", "Platform");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Platform" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The keyboard is back on the menu's button, not at the top of the page.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "More actions for Platform" }),
      ).toHaveFocus(),
    );
  });

  it("deletes the vault and leaves for the vaults list", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show();
    await openMenu("Delete vault");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(
        /Its 3 services are deleted with it, and its 2 agent sessions end/,
      ),
    ).toBeInTheDocument();
    vaultsApi.remove.mockResolvedValue(undefined);
    await userEvent.click(dialog.getByRole("button", { name: "Delete vault" }));
    // A real navigation: a move in place would change the address and
    // leave the page of a deleted vault on screen.
    await waitFor(() =>
      expect(nav.router.replace.mock.calls).toEqual([["/o/o1/vaults"]]),
    );
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    expect(nav.shallow.push).not.toHaveBeenCalled();
    expect(vaultsApi.remove.mock.calls.map(([id]) => id)).toEqual(["v1"]);
  });

  it("explains a refused delete in the dialog, and stays on the page", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show();
    await openMenu("Delete vault");
    const dialog = within(await screen.findByRole("alertdialog"));
    vaultsApi.remove.mockRejectedValue(refusal(403));
    await userEvent.click(dialog.getByRole("button", { name: "Delete vault" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "You don't have permission to manage this vault.",
    );
    expect(nav.router.replace).not.toHaveBeenCalled();
    expect(nav.shallow.replace).not.toHaveBeenCalled();
  });
});

describe("a vault: its image", () => {
  const LOGO = "https://api.example.com/v2/vault-logos/v1/k1";
  const PREVIEW = "blob:picked";

  /** jsdom loads no image: this one reports every picture as loaded, so
   *  the tile draws its `<img>` instead of the initials. */
  class LoadedImage extends EventTarget {
    src = "";
    complete = true;
    naturalWidth = 1;
    referrerPolicy = "";
    crossOrigin: string | null = null;
  }

  const png = () => new File(["png"], "logo.png", { type: "image/png" });
  const tileButton = () =>
    screen.findByRole("button", { name: /change vault image$/i });
  const tileImage = async () =>
    (await tileButton()).querySelector("img")?.getAttribute("src") ?? null;
  const fileInput = () => {
    const input =
      document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("no file input");
    return input;
  };

  beforeEach(() => {
    vi.stubGlobal("Image", LoadedImage);
    URL.createObjectURL = vi.fn(() => PREVIEW);
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
  });

  it("the tile changes it: the picked file shows at once with a spinner, then the stored image", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    let land: (value: { logoUrl: string }) => void = () => {};
    vaultsApi.setLogo.mockReturnValue(
      new Promise((resolve) => {
        land = resolve;
      }),
    );
    show();
    const button = await tileButton();
    // The vault's initials until it has an image.
    expect(button).toHaveTextContent("E");
    expect(fileInput()).toHaveAttribute(
      "accept",
      "image/png,image/jpeg,image/webp,image/gif",
    );
    // The picker sits beside the button, never inside it.
    expect(button.contains(fileInput())).toBe(false);

    const file = png();
    await userEvent.upload(fileInput(), file);
    expect(vaultsApi.setLogo).toHaveBeenCalledWith("v1", file);
    // On the pick: the file itself, and the button says it is working.
    expect(await tileImage()).toBe(PREVIEW);
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-disabled", "true");
    // A second pick waits for the first.
    const pickerClick = vi.spyOn(fileInput(), "click");
    await userEvent.click(button);
    expect(pickerClick).not.toHaveBeenCalled();

    vaultsApi.get.mockResolvedValue({ ...VAULT, logoUrl: LOGO });
    land({ logoUrl: LOGO });
    await waitFor(async () => expect(await tileImage()).toBe(LOGO));
    expect(button).toHaveAttribute("aria-busy", "false");
    expect(toast.success).toHaveBeenCalledWith("Image updated");
    // The preview's object URL is let go.
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(PREVIEW);
  });

  it("refuses a file the API would refuse, before sending it", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show();
    await tileButton();
    await userEvent.upload(
      fileInput(),
      new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" }),
      // The picker's own filter is not a check: a person can pick any file.
      { applyAccept: false },
    );
    expect(toast.error).toHaveBeenCalledWith(
      "Use a PNG, JPEG, WebP, or GIF image.",
    );
    await userEvent.upload(
      fileInput(),
      new File([new Uint8Array(1024 * 1024 + 1)], "big.png", {
        type: "image/png",
      }),
    );
    expect(toast.error).toHaveBeenCalledWith("Use an image of at most 1 MB.");
    expect(vaultsApi.setLogo).not.toHaveBeenCalled();
  });

  it("a refused upload says why in words, and the tile goes back to what it was", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    vaultsApi.setLogo.mockRejectedValue(refusal(403));
    show();
    await tileButton();
    await userEvent.upload(fileInput(), png());
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "You don't have permission to manage this vault.",
        { description: undefined },
      ),
    );
    expect(await tileImage()).toBeNull();
    expect(await tileButton()).toHaveAttribute("aria-disabled", "false");
  });

  it("the menu changes it, and removes one the vault has", async () => {
    vaultsApi.get.mockResolvedValue({ ...VAULT, logoUrl: LOGO });
    vaultsApi.removeLogo.mockResolvedValue(undefined);
    show();
    expect(await tileImage()).toBe(LOGO);
    const pickerClick = vi.spyOn(fileInput(), "click");
    const menu = await screen.findByRole("button", {
      name: "More actions for Engineering",
    });
    await userEvent.click(menu);
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Change image" }),
    );
    expect(pickerClick).toHaveBeenCalled();

    vaultsApi.get.mockResolvedValue(VAULT);
    await userEvent.click(menu);
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Remove image" }),
    );
    expect(vaultsApi.removeLogo).toHaveBeenCalledWith("v1");
    // Back to the initials at once.
    await waitFor(async () => expect(await tileImage()).toBeNull());
    expect(await tileButton()).toHaveTextContent("E");
    // Named by the initials it shows, then what it does.
    expect(await tileButton()).toHaveAccessibleName("E, change vault image");
    expect(toast.success).toHaveBeenCalledWith("Image removed");
  });

  it("offers no Remove image to a vault without one, and Change image all the same", async () => {
    vaultsApi.get.mockResolvedValue({ ...VAULT });
    show();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "More actions for Engineering",
      }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Change image" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Remove image" })).toBeNull();
  });
});

describe("a vault's Overview: first reads", () => {
  it("asks for its requests and newest activity beside the vault, once, before the vault answers", async () => {
    let answer: (vault: Vault) => void = () => {};
    vaultsApi.get.mockReturnValue(
      new Promise<Vault>((resolve) => {
        answer = resolve;
      }),
    );
    show();
    await waitFor(() => expect(usageApi.summary).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(activityApi.list).toHaveBeenCalledTimes(1));
    answer(VAULT);
    await screen.findByRole("heading", { level: 1, name: "Engineering" });
    expect(usageApi.summary).toHaveBeenCalledTimes(1);
    expect(activityApi.list).toHaveBeenCalledTimes(1);
  });

  it("is still Not found for a refused vault, and tries its early read once", async () => {
    vaultsApi.get.mockRejectedValue(refusal(404));
    usageApi.summary.mockRejectedValue(refusal(404));
    activityApi.list.mockRejectedValue(refusal(404));
    show();
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(usageApi.summary).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(activityApi.list).toHaveBeenCalledTimes(1));
    // A refusal is not asked again.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(usageApi.summary).toHaveBeenCalledTimes(1);
    expect(activityApi.list).toHaveBeenCalledTimes(1);
  });
});
