// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { AgentListQuery, ConnectedAgent } from "@/lib/api/v2-agents";
import type { App } from "@/lib/api/v2-apps";
import type {
  Item,
  ItemPermissions,
  PermissionsWrite,
} from "@/lib/api/v2-items";
import type { Vault } from "@/lib/api/v2-vaults";

// A small stand-in for the URL: the router's `push` and `replace`, and the
// shallow `pushUrl` / `replaceUrl` the tabs and the pager use, change the
// URL the screen reads, as the real ones do.
const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { search: "" };
  const go = (href: string) => {
    state.search = href.includes("?") ? href.slice(href.indexOf("?")) : "";
    for (const listener of listeners) listener();
  };
  return { state, listeners, push: vi.fn(go), replace: vi.fn(go) };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
  usePathname: () => "/o/o1/v/v1",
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

vi.mock("@/lib/shallow-url", () => ({
  pushUrl: nav.push,
  replaceUrl: nav.replace,
}));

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

const itemsApi = vi.hoisted(() => ({
  list: vi.fn<
    (vaultId: string, cursor?: string | null) => Promise<V2Page<Item>>
  >(),
  listDeleted:
    vi.fn<(vaultId: string, cursor?: string | null) => Promise<V2Page<Item>>>(),
  restore: vi.fn<(id: string) => Promise<Item>>(),
  destroy: vi.fn<(id: string) => Promise<void>>(),
  permissions: vi.fn<(id: string) => Promise<ItemPermissions>>(),
  putPermissions:
    vi.fn<(id: string, write: PermissionsWrite) => Promise<ItemPermissions>>(),
}));
vi.mock("@/lib/api/v2-items", () => ({ ...itemsApi, ITEMS_PAGE_SIZE: 50 }));

const appsApi = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<App>>>(),
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: appsApi.list,
}));

// Add item reads the organization's own OAuth apps once it is open. None
// here: its own test file covers what that read gives.
vi.mock("@/lib/api/v2-org-apps", () => ({
  list: vi.fn(async () => ({ data: [], nextCursor: null })),
}));

const activityApi = vi.hoisted(() => ({
  list: vi.fn(),
}));
vi.mock("@/lib/api/v2-activity", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-activity")>()),
  list: activityApi.list,
}));
vi.mock("@/lib/api/v2-usage", () => ({
  vaultNames: vi.fn(async () => []),
  agentNames: vi.fn(async () => []),
}));

const agentsApi = vi.hoisted(() => ({
  list: vi.fn<(query: AgentListQuery) => Promise<V2Page<ConnectedAgent>>>(),
}));
vi.mock("@/lib/api/v2-agents", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agents")>()),
  list: agentsApi.list,
}));

vi.mock("@private/vault-people", () => ({
  VaultPeople: ({
    vaultId,
    personal,
  }: {
    vaultId: string;
    personal?: boolean;
  }) => (
    <p>
      People of {vaultId}
      {personal ? " (personal)" : ""}
    </p>
  ),
}));
// The items an admin shared with the vault: their own test file covers
// the section. Here, only where it sits and which vault it is told.
vi.mock("@private/vault-shared-items", () => ({
  VaultSharedItems: ({ vault }: { vault: { id: string; name: string } }) => (
    <p>
      Shared with {vault.id} ({vault.name})
    </p>
  ),
}));

const { VaultScreen } = await import("./vault-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const VAULT: Vault = {
  id: "v1",
  name: "Engineering",
  slug: "engineering",
  personal: false,
  agentCount: 2,
  itemCount: 3,
  lastUsedAt: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  members: [],
  memberCount: 0,
  logoUrl: null,
};

const item = (n: number, over: Partial<Item> = {}): Item => ({
  id: `i${n}`,
  vaultId: "v1",
  kind: "api_key",
  name: `Item ${n}`,
  service: null,
  hosts: ["api.stripe.com"],
  state: "ready",
  permissionSummary: { item: "allow", allow: 0, ask: 0, never: 0 },
  allowPlainHttp: false,
  createdAt: "2026-11-02T10:00:00.000Z",
  rotatedAt: "2026-11-02T10:00:00.000Z",
  lastUsedAt: null,
  enabled: true,
  version: 0,
  deletedAt: null,
  purgeAt: null,
  ...over,
});

const page = (data: Item[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "Workspace not found.",
    details: [],
    requestId: "req-7",
  });

const show = (search = "") => {
  nav.state.search = search;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <VaultScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
};

const rowFor = (name: string) => {
  const row = screen.getByRole("link", { name }).closest("tr");
  if (!row) throw new Error(`no row for ${name}`);
  return within(row);
};

afterEach(() => {
  for (const fn of Object.values(vaultsApi)) fn.mockReset();
  itemsApi.list.mockReset();
  itemsApi.listDeleted.mockReset();
  itemsApi.restore.mockReset();
  itemsApi.destroy.mockReset();
  itemsApi.permissions.mockReset();
  itemsApi.putPermissions.mockReset();
  appsApi.list.mockReset();
  agentsApi.list.mockReset();
  nav.push.mockClear();
  nav.replace.mockClear();
  nav.listeners.clear();
});

describe("a vault: reading", () => {
  it("shows a skeleton, then the vault's name, its place and its four tabs", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(1)]));
    show();
    expect(screen.getByText("Loading vault")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Engineering" }),
    ).toBeInTheDocument();
    expect(vaultsApi.get).toHaveBeenCalledWith("v1");
    const trail = screen.getByRole("navigation", { name: "breadcrumb" });
    expect(within(trail).getByRole("link", { name: "Vaults" })).toHaveAttribute(
      "href",
      "/o/o1/vaults",
    );
    // The counts beside Items and Agents, as the mock has them. Hidden from
    // the tab's name: the list under each says how many.
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Items3",
      "Agents2",
      "People",
      "Activity",
    ]);
    expect(screen.getByRole("tab", { name: "Items" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "Agents" })).toBeInTheDocument();
    // The vault's tile, beside its name.
    expect(
      screen.getByRole("heading", { level: 1 }).previousElementSibling,
    ).toHaveTextContent(/^En$/);
  });

  it("shows what the organization shares with the vault under its own items", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(1)]));
    show();
    expect(
      await screen.findByText("Shared with v1 (Engineering)"),
    ).toBeInTheDocument();
  });

  it("does not show the shared items on another tab", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show("?tab=people");
    expect(await screen.findByText("People of v1")).toBeInTheDocument();
    expect(
      screen.queryByText("Shared with v1 (Engineering)"),
    ).not.toBeInTheDocument();
  });

  it("lists the items, each with a link built from its id, its kind, hosts and a Manage button", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    appsApi.list.mockResolvedValue({
      data: [
        {
          id: "github",
          name: "GitHub",
          description: "Code.",
          icon: "/icons/github.svg",
          darkIcon: null,
          connection: "oauth",
          database: false,
          setup: "ready",
          available: true,
        },
      ],
      nextCursor: null,
    });
    itemsApi.list.mockResolvedValue(
      page([
        item(1, { name: "Stripe test key" }),
        item(2, {
          name: "GitHub",
          kind: "app",
          service: "github",
          hosts: ["api.github.com", "github.com", "uploads.github.com"],
          permissionSummary: { item: "ask", allow: 12, ask: 3, never: 2 },
        }),
        item(3, {
          name: "Claude",
          kind: "llm_key",
          service: "anthropic",
          permissionSummary: { item: "never", allow: 0, ask: 0, never: 0 },
        }),
      ]),
    );
    show();
    expect(
      await screen.findByRole("link", { name: "Stripe test key" }),
    ).toHaveAttribute("href", "/o/o1/i/i1");
    expect(itemsApi.list).toHaveBeenCalledWith("v1", null);
    // Three columns: no "Last used" in the list.
    expect(
      screen.getAllByRole("columnheader").map((h) => h.textContent),
    ).toEqual(["Item", "Service", "Permissions"]);

    const key = rowFor("Stripe test key");
    expect(key.getByText("API key")).toBeInTheDocument();
    expect(key.getByText("api.stripe.com")).toBeInTheDocument();
    expect(
      key.getByRole("button", {
        name: "Manage permissions of Stripe test key",
      }),
    ).toHaveTextContent("Manage");

    const app = rowFor("GitHub");
    // The app's name and mark come from the catalogue, read once an app
    // row is on the page.
    expect(
      await app.findByText("GitHub", { selector: "span" }),
    ).toBeInTheDocument();
    expect(app.queryByText("Connected app")).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "GitHub" })
        .closest("tr")
        ?.querySelector("img"),
    ).toHaveAttribute("src", expect.stringContaining("github.svg"));
    expect(
      app.getByText("api.github.com, github.com and 1 more"),
    ).toBeInTheDocument();
    expect(app.queryByText("12 allowed, 3 need approval, 2 never")).toBeNull();

    const llm = rowFor("Claude");
    expect(llm.getByText("LLM key")).toBeInTheDocument();
    expect(llm.queryByText("Off for agents")).toBeNull();
  });

  it("orders the rows by kind, apps then LLM keys then API keys, then by service and name", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    itemsApi.list.mockResolvedValue(
      page([
        item(1, { name: "zebra key" }),
        item(2, { name: "Zed", kind: "llm_key", service: "openai" }),
        item(3, { name: "Slack", kind: "app", service: "slack" }),
        item(4, { name: "Alpha key" }),
        item(5, { name: "GitHub", kind: "app", service: "github" }),
        item(6, { name: "claude 2", kind: "llm_key", service: "anthropic" }),
        item(7, { name: "Claude 1", kind: "llm_key", service: "anthropic" }),
      ]),
    );
    show();
    await screen.findByRole("link", { name: "Slack" });
    const names = screen
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getByRole("link").textContent);
    // Apps by service, LLM keys by provider then name, API keys by name.
    expect(names).toEqual([
      "GitHub",
      "Slack",
      "Claude 1",
      "claude 2",
      "Zed",
      "Alpha key",
      "zebra key",
    ]);
  });

  it("does not ask for the apps while no row is an app", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(1)]));
    show();
    await screen.findByRole("link", { name: "Item 1" });
    expect(appsApi.list).not.toHaveBeenCalled();
  });

  it("keeps the rows' skeleton until the apps catalogue is in, so an app never shows a key before its mark", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(
      page([item(2, { name: "GitHub", kind: "app", service: "github" })]),
    );
    let answer: (apps: V2Page<App>) => void = () => {};
    appsApi.list.mockReturnValue(
      new Promise<V2Page<App>>((resolve) => {
        answer = resolve;
      }),
    );
    show();
    await waitFor(() => expect(appsApi.list).toHaveBeenCalled());
    expect(screen.getByText("Loading items")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "GitHub" })).toBeNull();
    answer({
      data: [
        {
          id: "github",
          name: "GitHub",
          description: "Code.",
          icon: "/icons/github.svg",
          darkIcon: null,
          connection: "oauth",
          database: false,
          setup: "ready",
          available: true,
        },
      ],
      nextCursor: null,
    });
    const link = await screen.findByRole("link", { name: "GitHub" });
    expect(link.closest("tr")?.querySelector("img")).toHaveAttribute(
      "src",
      expect.stringContaining("github.svg"),
    );
  });

  describe("Manage", () => {
    it("opens a sheet with an app's tools in groups, and Save only once something changed", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      itemsApi.list.mockResolvedValue(
        page([item(2, { name: "GitHub", kind: "app", service: "github" })]),
      );
      itemsApi.permissions.mockResolvedValue({
        item: "ask",
        tools: [
          {
            tool: "list_repos",
            name: "List repositories",
            description: "Repositories the token can see.",
            class: "read",
            level: "allow",
          },
          { tool: "create_issue", class: "write", level: "ask" },
        ],
      });
      itemsApi.putPermissions.mockImplementation(async (_id, write) => ({
        item: write.item,
        tools: [
          { tool: "list_repos", class: "read", level: "allow" },
          { tool: "create_issue", class: "write", level: "allow" },
        ],
      }));
      show();
      await userEvent.click(
        await screen.findByRole("button", {
          name: "Manage permissions of GitHub",
        }),
      );
      const sheet = within(await screen.findByRole("dialog"));
      expect(
        sheet.getByRole("heading", { name: "Manage permissions · GitHub" }),
      ).toBeInTheDocument();
      expect(
        sheet.getByText(
          "Applies to every agent connected to Engineering, from its next request after you save.",
        ),
      ).toBeInTheDocument();
      expect(itemsApi.permissions).toHaveBeenCalledWith("i2");
      expect(
        await sheet.findByRole("button", {
          name: "Read-only: Always allow. Set all",
        }),
      ).toBeInTheDocument();
      expect(
        sheet.getByRole("button", {
          name: "Write / delete: Needs approval. Set all",
        }),
      ).toBeInTheDocument();
      expect(sheet.getByText("create_issue")).toBeInTheDocument();
      // A tool the API names shows its name and what it does; one it does
      // not shows its id. No search and no on/off switch above the list.
      expect(sheet.getByText("List repositories")).toBeInTheDocument();
      expect(
        sheet.getByText("Repositories the token can see."),
      ).toBeInTheDocument();
      expect(sheet.queryByText("list_repos")).toBeNull();
      expect(sheet.queryByRole("searchbox")).toBeNull();
      expect(sheet.queryByRole("switch")).toBeNull();
      expect(
        within(sheet.getByRole("region", { name: "Read-only" })).getByLabelText(
          "1 tools",
        ),
      ).toHaveTextContent("1");
      const save = sheet.getByRole("button", { name: "Save" });
      expect(save).toBeDisabled();

      const row = within(sheet.getByRole("group", { name: "create_issue" }));
      await userEvent.click(row.getByRole("radio", { name: "Always allow" }));
      expect(save).toBeEnabled();
      await userEvent.click(save);
      await waitFor(() =>
        expect(itemsApi.putPermissions).toHaveBeenCalledWith("i2", {
          item: "ask",
          tools: [
            { tool: "list_repos", level: "allow" },
            { tool: "create_issue", level: "allow" },
          ],
        }),
      );
      await waitFor(() => expect(save).toBeDisabled());
    });

    it("shows a key's one level, and Cancel with nothing changed closes the sheet", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      itemsApi.list.mockResolvedValue(
        page([
          item(3, { name: "Claude", kind: "llm_key", service: "anthropic" }),
        ]),
      );
      itemsApi.permissions.mockResolvedValue({ item: "allow", tools: [] });
      show();
      const button = await screen.findByRole("button", {
        name: "Manage permissions of Claude",
      });
      await userEvent.click(button);
      const sheet = within(await screen.findByRole("dialog"));
      expect(
        await sheet.findByText("Every request that uses this key."),
      ).toBeInTheDocument();
      expect(
        sheet.getByRole("group", { name: "What agents may do with Claude" }),
      ).toBeInTheDocument();
      expect(sheet.getByRole("button", { name: "Save" })).toBeDisabled();
      await userEvent.click(sheet.getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      await waitFor(() => expect(button).toHaveFocus());
    });
  });

  it("says in words when an app needs signing in again or is disconnected", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(
      page([
        item(1, { name: "Slack", kind: "app", state: "reauth_required" }),
        item(2, { name: "Linear", kind: "app", state: "disconnected" }),
        item(3, { name: "Notion", kind: "app" }),
      ]),
    );
    show();
    await screen.findByRole("link", { name: "Slack" });
    expect(rowFor("Slack").getByText("Sign in again")).toBeInTheDocument();
    expect(rowFor("Linear").getByText("Disconnected")).toBeInTheDocument();
    expect(rowFor("Notion").queryByText("Sign in again")).toBeNull();
    expect(rowFor("Notion").queryByText("Disconnected")).toBeNull();
  });

  it("flags an item not used in 90 days, and never a new one", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    const longAgo = new Date(
      Date.now() - 120 * 24 * 60 * 60 * 1000,
    ).toISOString();
    itemsApi.list.mockResolvedValue(
      page([
        item(1, { name: "Old key", createdAt: longAgo, lastUsedAt: longAgo }),
        item(2, { name: "Fresh key", createdAt: new Date().toISOString() }),
        item(3, { name: "Busy key", lastUsedAt: new Date().toISOString() }),
      ]),
    );
    show();
    await screen.findByRole("link", { name: "Old key" });
    expect(
      rowFor("Old key").getByText("Not used in 90 days"),
    ).toBeInTheDocument();
    expect(rowFor("Fresh key").queryByText("Not used in 90 days")).toBeNull();
    expect(rowFor("Busy key").queryByText("Not used in 90 days")).toBeNull();
  });

  it("says what to add when the vault has no items", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    show();
    expect(await screen.findByText("No items yet")).toBeInTheDocument();
    expect(
      screen.getByText(/Add a connected app, an API key or an LLM key/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  describe("Add item", () => {
    const opened = async () => {
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveAccessibleName("Add to a vault");
      // It starts on the vault of the page, by the id in the URL.
      expect(
        within(dialog).getByRole("combobox", { name: "Add to a vault" }),
      ).toHaveTextContent("Engineering");
      return dialog;
    };
    const closed = () =>
      waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );

    it("opens from the header, and gives the keyboard back to its button", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      itemsApi.list.mockResolvedValue(page([item(1)]));
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      show();
      const button = await screen.findByRole("button", { name: "Add item" });
      // Only the header offers it while the vault has items.
      expect(screen.getAllByRole("button", { name: "Add item" })).toHaveLength(
        1,
      );
      await userEvent.click(button);
      await opened();
      await userEvent.keyboard("{Escape}");
      await closed();
      expect(button).toHaveFocus();
    });

    it("opens from an empty vault too, and gives the keyboard back to that button", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      itemsApi.list.mockResolvedValue(page([]));
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      show();
      await screen.findByText("No items yet");
      const buttons = screen.getAllByRole("button", { name: "Add item" });
      expect(buttons).toHaveLength(2);
      const inEmpty = buttons[1];
      if (!inEmpty) throw new Error("no Add item in the empty vault");
      await userEvent.click(inEmpty);
      await opened();
      await userEvent.keyboard("{Escape}");
      await closed();
      expect(inEmpty).toHaveFocus();
    });

    it("asks for the apps only once it is open", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      itemsApi.list.mockResolvedValue(page([item(1)]));
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      show();
      const button = await screen.findByRole("button", { name: "Add item" });
      await screen.findByRole("link", { name: "Item 1" });
      expect(appsApi.list).not.toHaveBeenCalled();
      await userEvent.click(button);
      await opened();
      await waitFor(() => expect(appsApi.list).toHaveBeenCalledTimes(1));
    });
  });

  // One picture for "does not exist" and "not yours", and for neither does
  // the screen go on to ask for the vault's items.
  it.each([404, 403])(
    "shows Not found for a %i, and never asks for its items",
    async (status) => {
      vaultsApi.get.mockRejectedValue(refusal(status));
      show();
      expect(
        await screen.findByRole("heading", { name: "Not found" }),
      ).toBeInTheDocument();
      expect(screen.queryByText("Workspace not found.")).toBeNull();
      expect(screen.queryByText(/req-7/)).toBeNull();
      expect(vaultsApi.get).toHaveBeenCalledTimes(1);
      expect(itemsApi.list).not.toHaveBeenCalled();
    },
  );

  it("shows a failure with its request id, and Try again reads the vault again", async () => {
    vaultsApi.get.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText("Could not load this vault"),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    expect(screen.queryByText("Workspace not found.")).toBeNull();

    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(1)]));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Engineering" }),
    ).toBeInTheDocument();
  });

  it("keeps the vault's header when only the items fail, and retries them in place", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockRejectedValue(refusal(503));
    show();
    expect(
      await screen.findByText("Could not load this vault's items"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Engineering" }),
    ).toBeInTheDocument();

    itemsApi.list.mockResolvedValue(page([item(1)]));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("link", { name: "Item 1" }),
    ).toBeInTheDocument();
  });
});

describe("a vault: tabs in the URL", () => {
  it("opens the tab the URL names, and does not load the items behind it", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show("?tab=people");
    expect(await screen.findByRole("tab", { name: "People" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await screen.findByText("People of v1")).toBeInTheDocument();
    expect(itemsApi.list).not.toHaveBeenCalled();
  });

  it("the Agents tab lists this vault's agents", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    agentsApi.list.mockResolvedValue({
      data: [
        {
          id: "a1",
          name: "deploy-bot",
          vaultId: "v1",
          vault: {
            id: "v1",
            name: "Engineering",
            personal: false,
            logoUrl: null,
          },
          runtime: "docker",
          provider: null,
          kind: null,
          createdBy: null,
          lastSeenAt: null,
          createdAt: "2026-11-20T10:00:00.000Z",
          expiresAt: null,
          status: "active",
        },
      ],
      nextCursor: null,
    });
    show("?tab=agents");
    expect(await screen.findByRole("tab", { name: "Agents" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const name = await screen.findByRole("link", { name: "deploy-bot" });
    expect(name).toHaveAttribute("href", "/o/o1/a/a1");
    // A long name wraps to two lines and its full text is on hover, never
    // cut to one line with no way to read the rest.
    expect(name).toHaveAttribute("title", "deploy-bot");
    expect(name).toHaveClass("line-clamp-2");
    expect(name).not.toHaveClass("truncate");
    expect(agentsApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ vaultId: "v1" }),
    );
    expect(itemsApi.list).not.toHaveBeenCalled();
  });

  it("the Activity tab shows this vault's request log", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    activityApi.list.mockResolvedValue({ data: [], nextCursor: null });
    show("?tab=activity");
    expect(await screen.findByText("No requests yet")).toBeInTheDocument();
    expect(activityApi.list).toHaveBeenCalledWith({ vault: "v1" }, null);
    expect(itemsApi.list).not.toHaveBeenCalled();
  });

  it("treats an unknown tab as Items", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(1)]));
    show("?tab=secrets");
    expect(await screen.findByRole("tab", { name: "Items" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      await screen.findByRole("link", { name: "Item 1" }),
    ).toBeInTheDocument();
  });

  it("a click on a tab moves to its URL, without the list's page", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(1)]));
    show("?cursor=c2");
    await userEvent.click(await screen.findByRole("tab", { name: "People" }));
    expect(nav.push).toHaveBeenLastCalledWith("/o/o1/v/v1?tab=people");
    expect(await screen.findByText("People of v1")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "People" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await userEvent.click(screen.getByRole("tab", { name: "Items" }));
    expect(nav.push).toHaveBeenLastCalledWith("/o/o1/v/v1");
  });
});

describe("a vault: pages of items", () => {
  const first = Array.from({ length: 50 }, (_, i) => item(i + 1));

  it("has no pager for a list that fits one page", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(1)]));
    show();
    await screen.findByRole("link", { name: "Item 1" });
    expect(
      screen.queryByRole("navigation", { name: "Pages of items" }),
    ).toBeNull();
  });

  it("walks to the next page and back, with the cursor in the URL", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockImplementation(async (_vault, cursor) =>
      cursor === "c2" ? page([item(51), item(52)]) : page(first, "c2"),
    );
    show();
    await screen.findByRole("link", { name: "Item 1" });
    expect(screen.getByText("Showing 1 to 50")).toBeInTheDocument();
    const pager = within(
      screen.getByRole("navigation", { name: "Pages of items" }),
    );
    expect(
      pager.getByRole("link", { name: "Go to next page" }),
    ).toHaveAttribute("href", "/o/o1/v/v1?cursor=c2");

    await userEvent.click(pager.getByRole("link", { name: "Go to next page" }));
    expect(nav.push).toHaveBeenLastCalledWith("/o/o1/v/v1?cursor=c2");
    expect(
      await screen.findByRole("link", { name: "Item 51" }),
    ).toBeInTheDocument();
    expect(itemsApi.list).toHaveBeenLastCalledWith("v1", "c2");
    expect(screen.getByText("Showing 51 to 52")).toBeInTheDocument();

    const back = within(
      screen.getByRole("navigation", { name: "Pages of items" }),
    ).getByRole("link", { name: "Go to previous page" });
    expect(back).toHaveAttribute("href", "/o/o1/v/v1");
    await userEvent.click(back);
    expect(
      await screen.findByRole("link", { name: "Item 1" }),
    ).toBeInTheDocument();
  });

  it("a later page opened from a link offers the first page, and no row numbers", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(51)]));
    show("?cursor=c2");
    await screen.findByRole("link", { name: "Item 51" });
    expect(itemsApi.list).toHaveBeenCalledWith("v1", "c2");
    expect(
      screen.getByText("Showing a later page of items"),
    ).toBeInTheDocument();
    const pager = within(
      screen.getByRole("navigation", { name: "Pages of items" }),
    );
    expect(pager.getByRole("link", { name: "First page" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1",
    );
  });

  it("a page link the API no longer takes is a dead link, not a failure", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockRejectedValue(refusal(400));
    show("?cursor=stale");
    expect(await screen.findByText("Nothing on this page")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Go to the first page" }),
    ).toHaveAttribute("href", "/o/o1/v/v1");
    expect(screen.queryByText(/Could not load/)).toBeNull();
    // A refusal is not asked for twice.
    expect(itemsApi.list).toHaveBeenCalledTimes(1);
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

  it("a personal vault offers no rename and no delete, and says only its person uses it", async () => {
    vaultsApi.get.mockResolvedValue({ ...VAULT, personal: true });
    itemsApi.list.mockResolvedValue(page([]));
    show();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "More actions for Engineering",
      }),
    );
    // External sources is still there. Rename and delete are not.
    expect(
      await screen.findByRole("menuitem", { name: "External sources" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Delete vault" })).toBeNull();
    expect(
      screen.getByText("Only you and your agents can use this vault."),
    ).toBeInTheDocument();
  });

  it("a vault that is no one's says nothing of the kind", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    show();
    await screen.findByRole("heading", { level: 1, name: "Engineering" });
    expect(
      screen.queryByText("Only you and your agents can use this vault."),
    ).toBeNull();
  });

  it("tells the People tab the vault is personal", async () => {
    vaultsApi.get.mockResolvedValue({ ...VAULT, personal: true });
    show("?tab=people");
    expect(
      await screen.findByText("People of v1 (personal)"),
    ).toBeInTheDocument();
  });

  it("renames the vault, and the page shows the new name", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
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
    itemsApi.list.mockResolvedValue(page([]));
    show();
    await openMenu("Delete vault");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(
        /Its 3 items are deleted with it, and its 2 agents are disconnected/,
      ),
    ).toBeInTheDocument();
    vaultsApi.remove.mockResolvedValue(undefined);
    await userEvent.click(dialog.getByRole("button", { name: "Delete vault" }));
    await waitFor(() =>
      expect(nav.replace).toHaveBeenCalledWith("/o/o1/vaults"),
    );
    expect(vaultsApi.remove.mock.calls.map(([id]) => id)).toEqual(["v1"]);
  });

  it("explains a refused delete in the dialog, and stays on the page", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    show();
    await openMenu("Delete vault");
    const dialog = within(await screen.findByRole("alertdialog"));
    vaultsApi.remove.mockRejectedValue(refusal(403));
    await userEvent.click(dialog.getByRole("button", { name: "Delete vault" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "You do not have permission to change this vault.",
    );
    expect(nav.replace).not.toHaveBeenCalled();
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
    screen.findByRole("button", { name: "Change vault image" });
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
    itemsApi.list.mockResolvedValue(page([]));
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
    expect(button).toHaveTextContent("En");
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
        "You do not have permission to change this vault.",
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
    expect(await tileButton()).toHaveTextContent("En");
    expect(toast.success).toHaveBeenCalledWith("Image removed");
  });

  it("offers no Remove image to a vault without one, and Change image on a personal vault too", async () => {
    vaultsApi.get.mockResolvedValue({ ...VAULT, personal: true });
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

describe("a vault: Recently deleted", () => {
  const deleted = (n: number, over: Partial<Item> = {}) =>
    item(n, {
      deletedAt: "2026-11-20T10:00:00.000Z",
      purgeAt: "2026-12-20T10:00:00.000Z",
      ...over,
    });

  /** Opens Recently deleted from the vault's menu: a dialog over the
   *  vault, never a tab of it. */
  const openDeleted = async () => {
    await userEvent.click(
      await screen.findByRole("button", {
        name: "More actions for Engineering",
      }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Recently deleted" }),
    );
    return within(
      await screen.findByRole("dialog", { name: "Recently deleted" }),
    );
  };

  const deletedRow = (name: string) => {
    const cell = screen.getByText(name, { selector: "span" });
    const row = cell.closest("tr");
    if (!row) throw new Error(`no row for ${name}`);
    return within(row);
  };

  it("is a dialog from the menu: the vault's deleted items, with when each goes for good", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(1)]));
    itemsApi.listDeleted.mockResolvedValue(
      page([deleted(1, { name: "Old Stripe key" })]),
    );
    show();
    await screen.findByRole("link", { name: "Item 1" });
    // Nothing is asked for until the dialog opens.
    expect(itemsApi.listDeleted).not.toHaveBeenCalled();
    const dialog = await openDeleted();
    expect(await dialog.findByText("Old Stripe key")).toBeInTheDocument();
    expect(itemsApi.listDeleted).toHaveBeenCalledWith("v1", null);
    // Not a tab: the URL and the open tab stay as they were.
    expect(nav.push).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("tab", { name: "Recently deleted" }),
    ).not.toBeInTheDocument();
    const row = deletedRow("Old Stripe key");
    expect(
      row.getAllByText(/^Deleted forever on .+ \((in \d+ days?|today)\)$/)
        .length,
    ).toBeGreaterThan(0);
    // A deleted item has no page: its name is not a link.
    expect(
      dialog.queryByRole("link", { name: "Old Stripe key" }),
    ).not.toBeInTheDocument();
    expect(
      row.getByRole("button", { name: "Restore Old Stripe key" }),
    ).toBeEnabled();
    expect(
      row.getByRole("button", { name: "Delete Old Stripe key forever" }),
    ).toBeEnabled();
  });

  it("an old ?tab=deleted link opens the vault on Items", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([item(1)]));
    show("?tab=deleted");
    expect(await screen.findByRole("tab", { name: /Items/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(itemsApi.listDeleted).not.toHaveBeenCalled();
  });

  it("says nothing is deleted, and for how long an item would stay", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    itemsApi.listDeleted.mockResolvedValue(page([]));
    show();
    const dialog = await openDeleted();
    expect(await dialog.findByText("Nothing deleted")).toBeInTheDocument();
    expect(
      dialog.getByText(/stays here for 30 days, and can be restored/),
    ).toBeInTheDocument();
  });

  it("Restore shows it is working, sends one restore, and the list is asked for again", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    itemsApi.listDeleted
      .mockResolvedValueOnce(page([deleted(1, { name: "Old key" })]))
      .mockResolvedValue(page([]));
    let finish: (value: Item) => void = () => undefined;
    itemsApi.restore.mockImplementation(
      () => new Promise<Item>((resolve) => (finish = resolve)),
    );
    show();
    const dialog = await openDeleted();
    await dialog.findByText("Old key");
    const button = deletedRow("Old key").getByRole("button", {
      name: "Restore Old key",
    });
    await userEvent.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("Restoring…");
    // A second click while it runs sends nothing more.
    await userEvent.click(button);
    expect(itemsApi.restore).toHaveBeenCalledTimes(1);
    expect(itemsApi.restore.mock.calls[0]?.[0]).toBe("i1");
    finish(item(1, { name: "Old key" }));
    expect(await dialog.findByText("Nothing deleted")).toBeInTheDocument();
  });

  it("a restore whose name is taken says so in the row, and the item stays", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    itemsApi.listDeleted.mockResolvedValue(page([deleted(1, { name: "dup" })]));
    itemsApi.restore.mockRejectedValue(refusal(409));
    show();
    const dialog = await openDeleted();
    await dialog.findByText("dup");
    await userEvent.click(
      deletedRow("dup").getByRole("button", { name: "Restore dup" }),
    );
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "This vault already has an item with this name. Rename that item, then restore this one.",
    );
    expect(dialog.getByText("dup")).toBeInTheDocument();
  });

  it("Delete forever asks first, and Cancel sends nothing", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    itemsApi.listDeleted.mockResolvedValue(page([deleted(1, { name: "k" })]));
    show();
    const dialog = await openDeleted();
    await dialog.findByText("k");
    const opener = deletedRow("k").getByRole("button", {
      name: "Delete k forever",
    });
    await userEvent.click(opener);
    const confirm = await screen.findByRole("alertdialog");
    expect(
      within(confirm).getByRole("heading", { name: "Delete k forever?" }),
    ).toBeInTheDocument();
    expect(confirm).toHaveTextContent("It cannot be restored.");
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Cancel" }),
    );
    expect(itemsApi.destroy).not.toHaveBeenCalled();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("Delete forever, confirmed, shows it is working and the item leaves the list", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    itemsApi.listDeleted
      .mockResolvedValueOnce(page([deleted(1, { name: "k" })]))
      .mockResolvedValue(page([]));
    let finish: () => void = () => undefined;
    itemsApi.destroy.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    show();
    const dialog = await openDeleted();
    await dialog.findByText("k");
    await userEvent.click(
      deletedRow("k").getByRole("button", { name: "Delete k forever" }),
    );
    const confirmDialog = await screen.findByRole("alertdialog");
    const confirm = within(confirmDialog).getByRole("button", {
      name: "Delete forever",
    });
    await userEvent.click(confirm);
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveTextContent("Deleting forever…");
    expect(itemsApi.destroy).toHaveBeenCalledTimes(1);
    expect(itemsApi.destroy.mock.calls[0]?.[0]).toBe("i1");
    finish();
    expect(await dialog.findByText("Nothing deleted")).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("a refused Delete forever stays open and says why", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    itemsApi.listDeleted.mockResolvedValue(page([deleted(1, { name: "k" })]));
    itemsApi.destroy.mockRejectedValue(refusal(409));
    show();
    const dialog = await openDeleted();
    await dialog.findByText("k");
    await userEvent.click(
      deletedRow("k").getByRole("button", { name: "Delete k forever" }),
    );
    const confirm = await screen.findByRole("alertdialog");
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Delete forever" }),
    );
    expect(await within(confirm).findByRole("alert")).toHaveTextContent(
      "This item was restored, so it was not deleted forever.",
    );
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("shows more, adding the next page under the rows already there", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    itemsApi.list.mockResolvedValue(page([]));
    itemsApi.listDeleted.mockImplementation(async (_vault, cursor) =>
      cursor === "next-1"
        ? page([deleted(2, { name: "Second" })])
        : page([deleted(1, { name: "First" })], "next-1"),
    );
    show();
    const dialog = await openDeleted();
    await dialog.findByText("First");
    await userEvent.click(dialog.getByRole("button", { name: "Show more" }));
    expect(await dialog.findByText("Second")).toBeInTheDocument();
    expect(dialog.getByText("First")).toBeInTheDocument();
    expect(itemsApi.listDeleted).toHaveBeenLastCalledWith("v1", "next-1");
    // The last page: nothing more to show.
    expect(dialog.queryByRole("button", { name: "Show more" })).toBeNull();
    // Paging stays inside the dialog: the vault's URL never moves.
    expect(nav.push).not.toHaveBeenCalled();
  });
});
