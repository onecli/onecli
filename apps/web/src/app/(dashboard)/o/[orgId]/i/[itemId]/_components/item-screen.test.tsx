// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type {
  Item,
  ItemDetails,
  ItemPermissions,
  PermissionsWrite,
} from "@/lib/api/v2-items";
import type { Vault } from "@/lib/api/v2-vaults";
import type { ConnectedAgent } from "@/lib/api/v2-agents";

const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
// The shallow URL moves (tabs, filters, pages of a list) land where the
// router's do.
vi.mock("@/lib/shallow-url", () => ({
  pushUrl: nav.push,
  replaceUrl: nav.replace,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
  pick: vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const itemsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<ItemDetails>>(),
  permissions: vi.fn<(id: string) => Promise<ItemPermissions>>(),
  putPermissions:
    vi.fn<(id: string, write: PermissionsWrite) => Promise<ItemPermissions>>(),
  move: vi.fn<(id: string, vaultId: string) => Promise<Item>>(),
  setPlainHttp: vi.fn<(id: string, allowPlainHttp: boolean) => Promise<Item>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  renameItem: vi.fn<(id: string, name: string) => Promise<Item>>(),
  replaceValue:
    vi.fn<
      (id: string, value: string, version: number) => Promise<ItemDetails>
    >(),
}));
vi.mock("@/lib/api/v2-items", () => itemsApi);

const cacheApi = vi.hoisted(() => ({
  invalidateGatewayCache: vi.fn<() => Promise<void>>(),
}));
vi.mock("@/lib/api/cache", () => cacheApi);

const popup = vi.hoisted(() => ({
  open: vi.fn<
    (
      provider: string,
      options?: { connectionId?: string; workspaceId?: string },
    ) => Window | null
  >(),
}));
vi.mock("@/lib/connect-popup", () => ({ openConnectPopup: popup.open }));

const appsApi = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<App>>>(),
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: appsApi.list,
}));

const agentsApi = vi.hoisted(() => ({
  list: vi.fn<
    (query: { vaultId: string }) => Promise<V2Page<ConnectedAgent>>
  >(),
}));
vi.mock("@/lib/api/v2-agents", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agents")>()),
  list: agentsApi.list,
}));

const { ItemScreen } = await import("./item-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

// The vault picker's list scrolls its active row into view. jsdom has no
// layout, and no such method.
beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined;
});

const vault = (id: string, name: string, agentCount = 2): Vault => ({
  id,
  name,
  slug: name.toLowerCase(),
  personal: false,
  agentCount,
  itemCount: 3,
  lastUsedAt: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  members: [],
  memberCount: 0,
  logoUrl: null,
});
const ENGINEERING = vault("v1", "Engineering");
const STAGING = vault("v2", "Staging");

const KEY: Item = {
  id: "i1",
  vaultId: "v1",
  kind: "api_key",
  name: "Stripe test key",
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
};
const APP: Item = {
  ...KEY,
  id: "i2",
  kind: "app",
  name: "Stripe",
  service: "stripe",
  hosts: ["api.stripe.com", "files.stripe.com"],
};

const catalogued = (id: string, name: string, database = false): App => ({
  id,
  name,
  description: "An app.",
  icon: `/icons/${id}.svg`,
  darkIcon: null,
  connection: database ? "api_key" : "oauth",
  database,
  setup: "ready",
  available: true,
});
const CATALOGUE = [
  catalogued("stripe", "Stripe Payments"),
  catalogued("postgres", "PostgreSQL", true),
];

const KEY_PERMISSIONS: ItemPermissions = { item: "allow", tools: [] };
const APP_PERMISSIONS: ItemPermissions = {
  item: "ask",
  tools: [
    { tool: "list_charges", class: "read", level: "allow" },
    { tool: "get_customer", class: "read", level: "allow" },
    { tool: "create_refund", class: "write", level: "ask" },
    { tool: "delete_customer", class: "write", level: "never" },
  ],
};

const API_SENTENCE = "A policy rule names this key. Remove it first.";
const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: API_SENTENCE,
    details: [],
    requestId: "req-7",
  });

const show = (itemId = "i1") => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ItemScreen orgId="o1" itemId={itemId} />
    </QueryClientProvider>,
  );
};

/** A key in Engineering, with Staging to move it to. */
const aKey = () => {
  itemsApi.get.mockResolvedValue(KEY);
  itemsApi.permissions.mockResolvedValue(KEY_PERMISSIONS);
  agentsApi.list.mockResolvedValue({ data: [], nextCursor: null });
  vaultsApi.get.mockResolvedValue(ENGINEERING);
  vaultsApi.pick.mockResolvedValue({
    data: [ENGINEERING, STAGING],
    nextCursor: null,
  });
};
const anApp = (permissions: ItemPermissions = APP_PERMISSIONS) => {
  itemsApi.get.mockResolvedValue(APP);
  itemsApi.permissions.mockResolvedValue(permissions);
  agentsApi.list.mockResolvedValue({ data: [], nextCursor: null });
  vaultsApi.get.mockResolvedValue(ENGINEERING);
  appsApi.list.mockResolvedValue({ data: CATALOGUE, nextCursor: null });
};

/** Opens the Manage permissions sheet from the header. Once, at most:
 *  a sheet already open is used as it is. */
const openManage = async () => {
  if (screen.queryByRole("dialog", { name: /Manage permissions/ })) return;
  await userEvent.click(await screen.findByRole("button", { name: "Manage" }));
  await screen.findByRole("dialog", { name: /Manage permissions/ });
};

/** The permissions section, inside the sheet, once its own read has
 *  answered. Opens the sheet when it is not open yet. */
const section = async () => {
  await openManage();
  const region = await screen.findByRole("region", {
    name: "What agents may do",
  });
  await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
  return within(region);
};

/** Picks one of the header's "More" menu items. */
const fromMenu = async (item: string) => {
  await userEvent.click(await screen.findByRole("button", { name: "More" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
};

/** The three-way control of one tool, or of the item. */
const control = async (label: string) =>
  within((await section()).getByRole("group", { name: label }));

const chosen = async (label: string) =>
  (await control(label))
    .getAllByRole("radio")
    .filter((radio) => radio.getAttribute("aria-checked") === "true")
    .map((radio) => radio.getAttribute("aria-label"));

const firstCall = <A extends unknown[]>(fn: { mock: { calls: A[] } }) =>
  fn.mock.calls[0];

afterEach(() => {
  for (const fn of Object.values(vaultsApi)) fn.mockReset();
  for (const fn of Object.values(itemsApi)) fn.mockReset();
  appsApi.list.mockReset();
  agentsApi.list.mockReset();
  nav.push.mockClear();
  nav.replace.mockClear();
  vi.mocked(toast.success).mockClear();
  cacheApi.invalidateGatewayCache.mockReset();
  popup.open.mockReset();
});

describe("an item: reading", () => {
  it("shows a skeleton, then a key: its name, kind, where it is, and never a value", async () => {
    aKey();
    show();
    expect(screen.getByText("Loading item")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Stripe test key" }),
    ).toBeInTheDocument();
    expect(itemsApi.get).toHaveBeenCalledWith("i1");
    expect(screen.getByText("API key")).toBeInTheDocument();
    expect(screen.getByText("Never sent to agents")).toBeInTheDocument();
    expect(screen.getByText("api.stripe.com")).toBeInTheDocument();

    // The vault is read by the id the item gave, and linked by it.
    await waitFor(() => expect(vaultsApi.get).toHaveBeenCalledWith("v1"));
    const trail = within(
      screen.getByRole("navigation", { name: "breadcrumb" }),
    );
    expect(
      await trail.findByRole("link", { name: "Engineering" }),
    ).toHaveAttribute("href", "/o/o1/v/v1");
    // Two steps, as the mock: the vault, then the item. No "Vaults".
    expect(trail.queryByRole("link", { name: "Vaults" })).toBeNull();
    // Steps and the marks between them are siblings: a list item inside a
    // list item is not valid, and a screen reader counts it as a step.
    const nav = screen.getByRole("navigation", { name: "breadcrumb" });
    expect(nav.querySelectorAll("li li")).toHaveLength(0);
    expect(trail.getAllByRole("listitem")).toHaveLength(2);
    // Permissions are not on the page: they are behind Manage, in a sheet.
    expect(
      screen.queryByRole("region", { name: "What agents may do" }),
    ).toBeNull();
    expect(itemsApi.permissions).not.toHaveBeenCalled();
  });

  it("opens the permissions in a sheet from Manage, and gives the keyboard back to it", async () => {
    aKey();
    show();
    const manage = await screen.findByRole("button", { name: "Manage" });
    await userEvent.click(manage);
    const sheet = within(
      await screen.findByRole("dialog", { name: /Manage permissions/ }),
    );
    expect(
      sheet.getByRole("heading", {
        name: "Manage permissions · Stripe test key",
      }),
    ).toBeInTheDocument();
    expect(await chosen("What agents may do with Stripe test key")).toEqual([
      "Always allow",
    ]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: /Manage permissions/ }),
      ).toBeNull(),
    );
    await waitFor(() => expect(manage).toHaveFocus());
  });

  it("shows an app with its provider and every host, no value row and no Move", async () => {
    anApp();
    show("i2");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Stripe" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Connected app")).toBeInTheDocument();
    expect(screen.getByText("files.stripe.com")).toBeInTheDocument();
    expect(screen.queryByText(/Never sent to agents/)).toBeNull();
    // An app cannot be moved, so the menu does not offer it. It is signed
    // in to again instead.
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    const menu = within(await screen.findByRole("menu"));
    expect(
      menu.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Rename", "Reconnect", "Delete"]);
  });

  /** The value beside a term of the item's facts. */
  const fact = (term: string) => screen.getByText(term).nextElementSibling;

  // An item carries the app's id. Its name comes from the apps list.
  it("names an app by its name in the apps list, and falls back to its id", async () => {
    anApp();
    show("i2");
    await screen.findByRole("heading", { level: 1, name: "Stripe" });
    await waitFor(() =>
      expect(fact("App")).toHaveTextContent(/^Stripe Payments$/),
    );
    expect(appsApi.list).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Database")).toBeNull();
  });

  it("still shows an app, by its id, when the apps list cannot be read", async () => {
    anApp();
    appsApi.list.mockReset();
    appsApi.list.mockRejectedValue(refusal(403));
    show("i2");
    await screen.findByRole("heading", { level: 1, name: "Stripe" });
    await waitFor(() => expect(appsApi.list).toHaveBeenCalled());
    expect(fact("App")).toHaveTextContent(/^stripe$/);
    expect(screen.queryByText(API_SENTENCE)).toBeNull();
    expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument();
  });

  it("says in words that an app is a database", async () => {
    anApp();
    itemsApi.get.mockResolvedValue({
      ...APP,
      name: "Orders database",
      service: "postgres",
      hosts: ["db.internal"],
    });
    show("i2");
    await screen.findByRole("heading", { level: 1, name: "Orders database" });
    expect(await screen.findByText("Database")).toBeInTheDocument();
    expect(fact("App")).toHaveTextContent(/^PostgreSQL$/);
  });

  it("names an LLM key's provider, and asks for no apps list for a key", async () => {
    aKey();
    itemsApi.get.mockResolvedValue({
      ...KEY,
      kind: "llm_key",
      name: "Team model key",
      service: "anthropic",
      hosts: ["api.anthropic.com"],
    });
    show();
    await screen.findByRole("heading", { level: 1, name: "Team model key" });
    expect(fact("Provider")).toHaveTextContent(/^Anthropic$/);
    await section();
    expect(appsApi.list).not.toHaveBeenCalled();
  });

  // One picture for deleted, moved out of reach and not yours.
  it.each([404, 403])(
    "shows Not found for a %i, and asks for nothing else",
    async (status) => {
      itemsApi.get.mockRejectedValue(refusal(status));
      show();
      expect(
        await screen.findByRole("heading", { name: "Not found" }),
      ).toBeInTheDocument();
      expect(screen.queryByText(API_SENTENCE)).toBeNull();
      expect(screen.queryByText(/req-7/)).toBeNull();
      expect(itemsApi.get).toHaveBeenCalledTimes(1);
      expect(itemsApi.permissions).not.toHaveBeenCalled();
      expect(vaultsApi.get).not.toHaveBeenCalled();
    },
  );

  it("shows a failure with its request id, and Try again reads the item again", async () => {
    itemsApi.get.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText("Could not load this item"),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    aKey();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Stripe test key" }),
    ).toBeInTheDocument();
  });

  it("still shows the item when its vault cannot be read", async () => {
    aKey();
    vaultsApi.get.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Stripe test key" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open the vault" }),
    ).toHaveAttribute("href", "/o/o1/v/v1");
  });

  it("keeps the item on screen when only its permissions fail, and retries them in place", async () => {
    aKey();
    itemsApi.permissions.mockRejectedValue(refusal(503));
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    await openManage();
    expect(
      await screen.findByText("Could not load the permissions"),
    ).toBeInTheDocument();
    itemsApi.permissions.mockResolvedValue(KEY_PERMISSIONS);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await chosen("What agents may do with Stripe test key")).toEqual([
      "Always allow",
    ]);
  });
});

describe("an item: what agents may do with a key", () => {
  const KEY_CONTROL = "What agents may do with Stripe test key";

  it("has one control with words, no switch, and no Save until something changes", async () => {
    aKey();
    show();
    expect(await chosen(KEY_CONTROL)).toEqual(["Always allow"]);
    const ctl = await control(KEY_CONTROL);
    expect(ctl.getAllByRole("radio").map((radio) => radio.textContent)).toEqual(
      ["Always allow", "Needs approval", "Never"],
    );
    expect((await section()).queryByRole("switch")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("saves the level picked, shows what the API stored, and hides Save again", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Needs approval" }));
    expect(await chosen(KEY_CONTROL)).toEqual(["Needs approval"]);
    expect(screen.getByText("Not saved yet.")).toBeInTheDocument();
    // Nothing is sent until Save.
    expect(itemsApi.putPermissions).not.toHaveBeenCalled();

    itemsApi.putPermissions.mockResolvedValue({ item: "ask", tools: [] });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled(),
    );
    expect(firstCall(itemsApi.putPermissions)).toEqual([
      "i1",
      { item: "ask", tools: [] },
    ]);
    expect(itemsApi.putPermissions).toHaveBeenCalledTimes(1);
    expect(await chosen(KEY_CONTROL)).toEqual(["Needs approval"]);
    expect(toast.success).toHaveBeenCalledWith("Permissions saved");
  });

  it("Cancel puts back what was read and sends nothing", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await chosen(KEY_CONTROL)).toEqual(["Always allow"]);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(itemsApi.putPermissions).not.toHaveBeenCalled();
  });

  it("picking back the level that was read is no change: Save goes away", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await userEvent.click(ctl.getByRole("radio", { name: "Always allow" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("a refused save keeps the choice and explains in our words, not the API's", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Needs approval" }));
    itemsApi.putPermissions.mockRejectedValue(refusal(403));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/"Needs approval" is not available/);
    expect(alert).not.toHaveTextContent("policy rule");
    expect(alert).not.toHaveTextContent("req-7");
    expect(await chosen(KEY_CONTROL)).toEqual(["Needs approval"]);
    expect(toast.success).not.toHaveBeenCalled();

    // A new choice clears the refusal, and Save works again.
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    expect(screen.queryByRole("alert")).toBeNull();
    itemsApi.putPermissions.mockResolvedValue({ item: "never", tools: [] });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(itemsApi.putPermissions).toHaveBeenLastCalledWith("i1", {
        item: "never",
        tools: [],
      }),
    );
  });

  it("a save that fails for no known reason gives the request id", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    itemsApi.putPermissions.mockRejectedValue(refusal(500));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not save. Your changes are still here. Try again.",
    );
    expect(alert).toHaveTextContent("req-7");
  });

  it("a key with nothing set shows none selected, and says so", async () => {
    aKey();
    itemsApi.permissions.mockResolvedValue({ item: null, tools: [] });
    show();
    expect(await chosen(KEY_CONTROL)).toEqual([]);
    expect(
      (await section()).getByText(/Not set yet\. Pick what agents may do/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});

describe("an item: what agents may do with an app", () => {
  it("lists the tools in two groups with their levels, and a row for other requests", async () => {
    anApp();
    show("i2");
    const s = await section();
    expect(
      s.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual(["Read-only", "Write / delete", "Not listed above"]);
    expect(await chosen("list_charges")).toEqual(["Always allow"]);
    expect(await chosen("create_refund")).toEqual(["Needs approval"]);
    expect(await chosen("delete_customer")).toEqual(["Never"]);
    expect(await chosen("Other requests")).toEqual(["Needs approval"]);
    // The sheet has no on/off switch: every tool is set by its row.
    expect(s.queryByRole("switch")).toBeNull();
    // A group's button says what its tools share, or that they differ.
    expect(
      s.getByRole("button", { name: "Read-only: Always allow. Set all" }),
    ).toBeInTheDocument();
    expect(
      s.getByRole("button", { name: "Write / delete: Mixed. Set all" }),
    ).toBeInTheDocument();
    // No search field in the sheet.
    expect(s.queryByRole("searchbox")).toBeNull();
  });

  it("saves one changed tool as the item's level plus every tool that differs from it", async () => {
    anApp();
    show("i2");
    const refund = await control("create_refund");
    await userEvent.click(refund.getByRole("radio", { name: "Never" }));
    itemsApi.putPermissions.mockImplementation(async (_id, write) => ({
      item: write.item,
      tools: APP_PERMISSIONS.tools.map((tool) => ({
        ...tool,
        level:
          write.tools.find((t) => t.tool === tool.tool)?.level ?? write.item,
      })),
    }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled(),
    );
    expect(firstCall(itemsApi.putPermissions)).toEqual([
      "i2",
      {
        item: "ask",
        tools: [
          { tool: "list_charges", level: "allow" },
          { tool: "get_customer", level: "allow" },
          { tool: "create_refund", level: "never" },
          { tool: "delete_customer", level: "never" },
        ],
      },
    ]);
    expect(await chosen("create_refund")).toEqual(["Never"]);
  });

  it("a group's menu sets every tool in it at once", async () => {
    anApp();
    show("i2");
    const s = await section();
    await userEvent.click(
      s.getByRole("button", { name: "Write / delete: Mixed. Set all" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", {
        name: "Set all to Needs approval",
      }),
    );
    expect(await chosen("create_refund")).toEqual(["Needs approval"]);
    expect(await chosen("delete_customer")).toEqual(["Needs approval"]);
    // The other group is untouched.
    expect(await chosen("list_charges")).toEqual(["Always allow"]);
    expect(
      s.getByRole("button", {
        name: "Write / delete: Needs approval. Set all",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("the row for other requests changes the item's own level", async () => {
    anApp();
    show("i2");
    const other = await control("Other requests");
    await userEvent.click(other.getByRole("radio", { name: "Never" }));
    itemsApi.putPermissions.mockResolvedValue(APP_PERMISSIONS);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(itemsApi.putPermissions).toHaveBeenCalled());
    expect(firstCall(itemsApi.putPermissions)?.[1]).toEqual({
      item: "never",
      tools: [
        { tool: "list_charges", level: "allow" },
        { tool: "get_customer", level: "allow" },
        { tool: "create_refund", level: "ask" },
      ],
    });
  });

  it("a tool with nothing set shows none selected and says Not set", async () => {
    anApp({
      item: null,
      tools: [
        { tool: "list_charges", class: "read", level: null },
        { tool: "create_refund", class: "write", level: "ask" },
      ],
    });
    show("i2");
    expect(await chosen("list_charges")).toEqual([]);
    expect(await chosen("create_refund")).toEqual(["Needs approval"]);
    expect(await chosen("Other requests")).toEqual([]);
    expect((await section()).getAllByText("Not set").length).toBeGreaterThan(0);
    // Nothing set is not a change: no Save.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("an app with no listed tools has one row for every request", async () => {
    anApp({ item: "ask", tools: [] });
    show("i2");
    const s = await section();
    expect(
      s.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual(["Requests"]);
    expect(await chosen("Every request")).toEqual(["Needs approval"]);
  });
});

describe("an item: move", () => {
  const openMove = async () => {
    await fromMenu("Move");
    return within(await screen.findByRole("alertdialog"));
  };
  const pickVault = async (dialog: ReturnType<typeof within>, name: string) => {
    await userEvent.click(dialog.getByRole("combobox", { name: "To" }));
    await userEvent.click(await screen.findByRole("option", { name }));
  };

  it("gives the keyboard back to the menu's button when a dialog closes", async () => {
    aKey();
    show();
    for (const item of ["Rename", "Move", "Delete"]) {
      await fromMenu(item);
      const dialog = await screen.findByRole(
        item === "Rename" ? "dialog" : "alertdialog",
      );
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "More" })).toHaveFocus(),
      );
    }
  });

  it("names the item and its vault, and Move is off until a vault is picked", async () => {
    aKey();
    show();
    const dialog = await openMove();
    expect(
      dialog.getByRole("heading", { name: "Move “Stripe test key”?" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(/Agents on the vault it leaves lose it/),
    ).toBeInTheDocument();
    expect(await dialog.findByText("Engineering")).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Move" })).toBeDisabled();
    expect(itemsApi.move).not.toHaveBeenCalled();
  });

  it("offers the other vaults, never the item's own", async () => {
    aKey();
    show();
    const dialog = await openMove();
    await userEvent.click(dialog.getByRole("combobox", { name: "To" }));
    expect(
      await screen.findByRole("option", { name: "Staging" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Engineering" })).toBeNull();
  });

  it("moves to the vault picked, by its id, and the button names it", async () => {
    aKey();
    show();
    const dialog = await openMove();
    await pickVault(dialog, "Staging");
    const go = dialog.getByRole("button", { name: "Move to Staging" });
    itemsApi.move.mockResolvedValue({ ...KEY, vaultId: "v2" });
    itemsApi.get.mockResolvedValue({ ...KEY, vaultId: "v2" });
    vaultsApi.get.mockImplementation(async (id) =>
      id === "v2" ? STAGING : ENGINEERING,
    );
    await userEvent.click(go);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(firstCall(itemsApi.move)).toEqual(["i1", "v2"]);
    expect(itemsApi.move).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Item moved");
    // The page now shows the new vault, read by the id the API answered.
    const trail = within(
      screen.getByRole("navigation", { name: "breadcrumb" }),
    );
    expect(await trail.findByRole("link", { name: "Staging" })).toHaveAttribute(
      "href",
      "/o/o1/v/v2",
    );
    expect(nav.replace).not.toHaveBeenCalled();
  });

  // The permissions start over in the new vault, so a change that was not
  // saved before the move belonged to the old vault: it must not be offered
  // for saving on the new one.
  it("a permission change not saved is dropped when the sheet closes, and a move reads them again", async () => {
    aKey();
    show();
    const ctl = await control("What agents may do with Stripe test key");
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: /Manage permissions/ }),
      ).toBeNull(),
    );
    expect(itemsApi.permissions).toHaveBeenCalledTimes(1);

    const dialog = await openMove();
    await pickVault(dialog, "Staging");
    itemsApi.move.mockResolvedValue({ ...KEY, vaultId: "v2" });
    itemsApi.get.mockResolvedValue({ ...KEY, vaultId: "v2" });
    vaultsApi.get.mockResolvedValue(STAGING);
    await userEvent.click(
      dialog.getByRole("button", { name: "Move to Staging" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(await chosen("What agents may do with Stripe test key")).toEqual([
      "Always allow",
    ]);
    expect(itemsApi.permissions).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Save" })).toBeDisabled();
    expect(itemsApi.putPermissions).not.toHaveBeenCalled();
  });

  it("searches on the server, after a rest, with what was typed", async () => {
    aKey();
    show();
    const dialog = await openMove();
    await userEvent.click(dialog.getByRole("combobox", { name: "To" }));
    await screen.findByRole("option", { name: "Staging" });
    vaultsApi.pick.mockClear();
    vaultsApi.pick.mockResolvedValue({
      data: [vault("v9", "Production")],
      nextCursor: null,
    });
    // `delay: null`: the keys go in without yielding to the event loop. The
    // default yields a task between keys, and on a loaded machine that gap
    // can outlast the picker's rest, which searches for "pro" (seen in a
    // loaded run). The rest is still what keeps "p" to "pro" from being sent.
    await userEvent.type(
      screen.getByRole("combobox", { name: "Find a vault" }),
      "prod",
      { delay: null },
    );
    expect(
      await screen.findByRole("option", { name: "Production" }),
    ).toBeInTheDocument();
    // One call for the rested text, not one per letter.
    expect(vaultsApi.pick.mock.calls.map(([q]) => q)).toEqual(["prod"]);
    // The browser filters nothing: the API's answer is the list.
    expect(screen.queryByRole("option", { name: "Staging" })).toBeNull();
  });

  it("picks the vault a search found with the keyboard alone", async () => {
    aKey();
    // As in the product: the first list holds other vaults above the one
    // looked for, and the search answers with that one alone.
    vaultsApi.pick.mockResolvedValue({
      data: [vault("v8", "Data platform"), vault("v9", "Demos"), STAGING],
      nextCursor: null,
    });
    show();
    const dialog = await openMove();
    await userEvent.click(dialog.getByRole("combobox", { name: "To" }));
    await screen.findByRole("option", { name: "Data platform" });
    vaultsApi.pick.mockResolvedValue({ data: [STAGING], nextCursor: null });
    await userEvent.type(
      screen.getByRole("combobox", { name: "Find a vault" }),
      "stag",
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("option", { name: "Data platform" }),
      ).toBeNull(),
    );
    const found = screen.getByRole("option", { name: "Staging" });
    await waitFor(() => expect(found).toHaveAttribute("aria-selected", "true"));
    await userEvent.keyboard("{Enter}");
    expect(
      await dialog.findByRole("button", { name: "Move to Staging" }),
    ).toBeInTheDocument();
  });

  it("stays open while a move is on its way, so Escape cannot lose it", async () => {
    aKey();
    show();
    const dialog = await openMove();
    await pickVault(dialog, "Staging");
    itemsApi.move.mockReturnValue(new Promise(() => undefined));
    await userEvent.click(
      dialog.getByRole("button", { name: "Move to Staging" }),
    );
    await waitFor(() => expect(itemsApi.move).toHaveBeenCalledTimes(1));
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("shows a slug under an option only where another option shares its name", async () => {
    aKey();
    vaultsApi.pick.mockResolvedValue({
      data: [
        { ...vault("v8", "Demos"), slug: "demos" },
        { ...vault("v9", "Demos"), slug: "demos-2" },
        STAGING,
      ],
      nextCursor: null,
    });
    show();
    const dialog = await openMove();
    await userEvent.click(dialog.getByRole("combobox", { name: "To" }));
    await screen.findByRole("option", { name: /Staging/ });
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["Demosdemos", "Demosdemos-2", "Staging"]);
  });

  it("explains a refused move in our words, keeps the dialog and the choice", async () => {
    aKey();
    show();
    const dialog = await openMove();
    await pickVault(dialog, "Staging");
    itemsApi.move.mockRejectedValue(refusal(409));
    await userEvent.click(
      dialog.getByRole("button", { name: "Move to Staging" }),
    );
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent(
      /already has an item with this name, or a rule names this key/,
    );
    expect(alert).not.toHaveTextContent("policy rule");
    expect(alert).not.toHaveTextContent("req-7");
    expect(
      dialog.getByRole("button", { name: "Move to Staging" }),
    ).toBeEnabled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("says there is nowhere to move to when this is the only vault", async () => {
    aKey();
    vaultsApi.pick.mockResolvedValue({ data: [ENGINEERING], nextCursor: null });
    show();
    const dialog = await openMove();
    expect(
      await dialog.findByText(/You have no other vault/),
    ).toBeInTheDocument();
    expect(
      dialog.getByRole("link", { name: "Go to Vaults to make one" }),
    ).toHaveAttribute("href", "/o/o1/vaults");
    expect(dialog.queryByRole("combobox")).toBeNull();
    expect(dialog.queryByRole("button", { name: "Move" })).toBeNull();
  });

  it("Cancel closes it and forgets the vault picked", async () => {
    aKey();
    show();
    let dialog = await openMove();
    await pickVault(dialog, "Staging");
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    dialog = await openMove();
    expect(dialog.getByRole("button", { name: "Move" })).toBeDisabled();
    expect(itemsApi.move).not.toHaveBeenCalled();
  });
});

describe("an item: rename", () => {
  const openRename = async () => {
    await fromMenu("Rename");
    return within(await screen.findByRole("dialog", { name: "Rename item" }));
  };

  it("starts with the name, sends the new one once, and shows it", async () => {
    aKey();
    show();
    const dialog = await openRename();
    const field = dialog.getByRole("textbox", { name: "Name" });
    expect(field).toHaveValue("Stripe test key");
    // The same name is no change.
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, "  Stripe live key  ");
    itemsApi.renameItem.mockResolvedValue({ ...KEY, name: "Stripe live key" });
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Rename item" })).toBeNull(),
    );
    expect(itemsApi.renameItem).toHaveBeenCalledTimes(1);
    expect(firstCall(itemsApi.renameItem)).toEqual(["i1", "Stripe live key"]);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Stripe live key" }),
    ).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Item renamed");
    // The page keeps what the read gave beside the new name.
    expect(itemsApi.get).toHaveBeenCalledTimes(1);
  });

  it("explains a taken name in our words and keeps the dialog", async () => {
    aKey();
    show();
    const dialog = await openRename();
    const field = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.clear(field);
    await userEvent.type(field, "GitHub");
    itemsApi.renameItem.mockRejectedValue(refusal(409));
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "This vault already has an item with this name. Pick another.",
    );
    expect(
      screen.getByRole("dialog", { name: "Rename item" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "Stripe test key",
        hidden: true,
      }),
    ).toBeInTheDocument();
  });

  it("an empty name is refused before anything is sent", async () => {
    aKey();
    show();
    const dialog = await openRename();
    const field = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.clear(field);
    await userEvent.type(field, "   ");
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(itemsApi.renameItem).not.toHaveBeenCalled();
  });
});

describe("an item: reconnect an app", () => {
  const aWindow = () =>
    ({ closed: false, focus: vi.fn() }) as unknown as Window;

  it("opens the connect window for the same connection and vault, and closes when it is signed in", async () => {
    anApp();
    show("i2");
    await screen.findByRole("heading", { level: 1, name: "Stripe" });
    popup.open.mockReturnValue(aWindow());
    await fromMenu("Reconnect");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(popup.open).toHaveBeenCalledTimes(1);
    expect(firstCall(popup.open)).toEqual([
      "stripe",
      { connectionId: "i2", workspaceId: "v1" },
    ]);
    expect(
      dialog.getByRole("heading", { name: "Reconnect “Stripe”" }),
    ).toBeInTheDocument();
    expect(dialog.getByRole("status")).toHaveTextContent(
      /Finish in the window that opened/,
    );
    // Not closed while the window is open.
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "app-connected", provider: "stripe" },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Stripe Payments reconnected");
    await waitFor(() => expect(itemsApi.get).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "More" })).toHaveFocus(),
    );
  });

  it("says when the browser blocked the window, and Try again opens it once more", async () => {
    anApp();
    show("i2");
    await screen.findByRole("heading", { level: 1, name: "Stripe" });
    popup.open.mockReturnValue(null);
    await fromMenu("Reconnect");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      /blocked the connect window/,
    );
    popup.open.mockReturnValue(aWindow());
    await userEvent.click(dialog.getByRole("button", { name: "Try again" }));
    expect(popup.open).toHaveBeenCalledTimes(2);
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.getByRole("button", { name: "Waiting…" })).toBeDisabled();
  });

  it("a key has no Reconnect", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.queryByRole("menuitem", { name: "Reconnect" })).toBeNull();
  });
});

describe("an item: delete", () => {
  const openDelete = async () => {
    // The vault's name and agent count are in the warning.
    await screen.findAllByText("Engineering");
    await fromMenu("Delete");
    return within(await screen.findByRole("alertdialog"));
  };

  it("names the vault and how many agents lose the item", async () => {
    aKey();
    show();
    const dialog = await openDelete();
    expect(
      dialog.getByRole("heading", { name: "Delete Stripe test key?" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(
        "The 2 agents on Engineering lose it on the next request. You can restore it from Recently deleted for 30 days.",
      ),
    ).toBeInTheDocument();
    expect(itemsApi.remove).not.toHaveBeenCalled();
  });

  it("deletes, then leaves for the item's vault without asking for the item again", async () => {
    aKey();
    show();
    const dialog = await openDelete();
    itemsApi.remove.mockResolvedValue(undefined);
    itemsApi.get.mockClear();
    await userEvent.click(dialog.getByRole("button", { name: "Delete item" }));
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/o/o1/v/v1"));
    expect(itemsApi.remove.mock.calls.map(([id]) => id)).toEqual(["i1"]);
    expect(toast.success).toHaveBeenCalledWith("Item deleted");
    // The deleted item is not fetched again, and the page never says
    // "Not found" on its way out.
    expect(itemsApi.get).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Not found" })).toBeNull();
  });

  it("explains a refused delete in the dialog, and stays on the page", async () => {
    aKey();
    show();
    const dialog = await openDelete();
    itemsApi.remove.mockRejectedValue(refusal(403));
    await userEvent.click(dialog.getByRole("button", { name: "Delete item" }));
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent(
      "You do not have permission to change this item.",
    );
    expect(alert).not.toHaveTextContent("policy rule");
    expect(nav.replace).not.toHaveBeenCalled();
    // The page is still there, behind the open dialog.
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "Stripe test key",
        hidden: true,
      }),
    ).toBeInTheDocument();
  });

  it("cannot be sent twice while the first delete is on its way", async () => {
    aKey();
    show();
    const dialog = await openDelete();
    let finish: () => void = () => undefined;
    itemsApi.remove.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const button = dialog.getByRole("button", { name: "Delete item" });
    await userEvent.click(button);
    const busy = await dialog.findByRole("button", { name: "Deleting…" });
    expect(busy).toBeDisabled();
    await userEvent.click(busy);
    // Escape does not close a dialog whose call is still running.
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(itemsApi.remove).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(nav.replace).toHaveBeenCalled());
  });
});

describe("an item: plain HTTP", () => {
  const plainHttp = async () =>
    within(
      await screen.findByRole("region", { name: "Allow over plain HTTP" }),
    );
  const theSwitch = async () =>
    (await plainHttp()).getByRole("switch", { name: "Allow over plain HTTP" });

  it("shows the item's stored value, off and on", async () => {
    aKey();
    const { unmount } = show();
    expect(await theSwitch()).toHaveAttribute("aria-checked", "false");
    expect((await plainHttp()).getByText(/Off by default/)).toBeInTheDocument();
    unmount();

    // Control: the same screen for an item that has it on.
    itemsApi.get.mockResolvedValue({ ...KEY, allowPlainHttp: true });
    show();
    expect(await theSwitch()).toHaveAttribute("aria-checked", "true");
  });

  it("a flip sends exactly the one field, waits disabled, then shows what was stored", async () => {
    aKey();
    let finish: (item: Item) => void = () => undefined;
    itemsApi.setPlainHttp.mockReturnValue(
      new Promise<Item>((resolve) => {
        finish = resolve;
      }),
    );
    show();
    const sw = await theSwitch();
    await userEvent.click(sw);

    expect(itemsApi.setPlainHttp).toHaveBeenCalledTimes(1);
    expect(firstCall(itemsApi.setPlainHttp)).toEqual(["i1", true]);
    // While the call runs: shows the value asked for, and takes no second flip.
    expect(sw).toHaveAttribute("aria-checked", "true");
    expect(sw).toBeDisabled();
    await userEvent.click(sw);
    expect(itemsApi.setPlainHttp).toHaveBeenCalledTimes(1);

    itemsApi.get.mockResolvedValue({ ...KEY, allowPlainHttp: true });
    finish({ ...KEY, allowPlainHttp: true });
    await waitFor(() => expect(sw).toBeEnabled());
    expect(sw).toHaveAttribute("aria-checked", "true");
    expect(cacheApi.invalidateGatewayCache).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith(
      "Plain HTTP allowed for this item",
    );
  });

  it("the request body is exactly { allowPlainHttp }", async () => {
    // The API function itself, not its mock: what goes on the wire.
    const real =
      await vi.importActual<typeof import("@/lib/api/v2-items")>(
        "@/lib/api/v2-items",
      );
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(JSON.stringify({ ...KEY, allowPlainHttp: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await real.setPlainHttp("i1", true);
    } finally {
      vi.unstubAllGlobals();
    }
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toMatch(/\/v2\/items\/i1$/);
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ allowPlainHttp: true });
  });

  it("a refusal shows our sentence and the switch goes back to the stored value", async () => {
    aKey();
    itemsApi.setPlainHttp.mockRejectedValue(refusal(403));
    show();
    const sw = await theSwitch();
    await userEvent.click(sw);

    expect(await (await plainHttp()).findByRole("alert")).toHaveTextContent(
      "You do not have permission to change this item.",
    );
    expect(screen.queryByText(API_SENTENCE)).toBeNull();
    expect(sw).toHaveAttribute("aria-checked", "false");
    expect(sw).toBeEnabled();
    expect(cacheApi.invalidateGatewayCache).not.toHaveBeenCalled();
  });

  it("a failure we cannot explain gives the request id", async () => {
    aKey();
    itemsApi.setPlainHttp.mockRejectedValue(refusal(500));
    show();
    await userEvent.click(await theSwitch());
    const alert = await (await plainHttp()).findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not change plain HTTP. Nothing changed. Try again.",
    );
    expect(alert).toHaveTextContent("Request id: req-7");
  });
});

describe("an item: the header and facts, as the mock", () => {
  /** The value beside a term of the item's facts: the term is a `dt`. */
  const fact = (term: string) =>
    screen.getByText(term, { selector: "dt" }).nextElementSibling;

  it("draws a key tile beside a key's name, and the app's mark beside an app's", async () => {
    aKey();
    const { container, unmount } = show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    const heading = screen.getByRole("heading", { level: 1 });
    const tile = heading.previousElementSibling as HTMLElement;
    expect(tile).toHaveAttribute("aria-hidden", "true");
    expect(tile.querySelector("svg")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    unmount();

    anApp();
    const app = show("i2");
    await screen.findByRole("heading", { level: 1, name: "Stripe" });
    await waitFor(() =>
      expect(
        app.container.querySelector('img[src*="/icons/stripe.svg"]'),
      ).not.toBeNull(),
    );
  });

  it("puts Manage and a More menu at the top: Rename, Move, then Delete apart, in the destructive colour", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    expect(screen.getByRole("button", { name: "Manage" })).toHaveAttribute(
      "data-variant",
      "outline",
    );
    // The old buttons are gone from the header.
    expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    const menu = within(await screen.findByRole("menu"));
    expect(
      menu.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Rename", "Move", "Delete"]);
    expect(menu.getByRole("menuitem", { name: "Delete" })).toHaveClass(
      "text-destructive",
    );
    expect(menu.getByRole("separator")).toBeInTheDocument();
  });

  it("shows the value as dots, never sent to agents, with when it was set", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    const value = fact("Value") as HTMLElement;
    expect(value).toHaveTextContent(/^•+Never sent to agentsSet /);
    expect(within(value).getByText("••••••••••••••••••••")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(value.querySelector("time")).toHaveAttribute(
      "datetime",
      KEY.rotatedAt,
    );
  });

  it("shows Sent as and who added a key, from the item's answer", async () => {
    aKey();
    itemsApi.get.mockResolvedValue({
      ...KEY,
      sentAs: "Authorization: Bearer ••••",
      addedBy: { name: "Maya R." },
    });
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    expect(fact("Sent as")).toHaveTextContent(/^Authorization: Bearer ••••$/);
    expect(fact("Added")).toHaveTextContent(/^Maya R\. on /);
  });

  it("leaves out Sent as, and names nobody, when the answer has neither (control)", async () => {
    aKey();
    itemsApi.get.mockResolvedValue({ ...KEY, sentAs: null, addedBy: null });
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    expect(screen.queryByText("Sent as")).toBeNull();
    expect(fact("Added")?.textContent).not.toMatch(/ on /);
  });

  it("shows the vault as a chip that links to it", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    const chip = within(fact("Vault") as HTMLElement);
    expect(
      await chip.findByRole("link", { name: "Engineering" }),
    ).toHaveAttribute("href", "/o/o1/v/v1");
    expect(chip.getByText("En")).toHaveAttribute("aria-hidden", "true");
  });
});

describe("an item: agents using it", () => {
  const agent = (
    id: string,
    name: string,
    lastSeenAt: string | null = null,
  ): ConnectedAgent => ({
    id,
    name,
    vaultId: "v1",
    vault: { id: "v1", name: "Engineering", personal: false, logoUrl: null },
    runtime: null,
    provider: null,
    kind: null,
    createdBy: null,
    lastSeenAt,
    createdAt: "2026-11-01T10:00:00.000Z",
    expiresAt: null,
    status: "active",
  });

  const region = () =>
    within(screen.getByRole("region", { name: "Agents using it" }));

  it("lists the vault's agents, each with the item's permission and a link", async () => {
    aKey();
    agentsApi.list.mockResolvedValue({
      data: [agent("a1", "QA agent"), agent("a2", "Coding agent")],
      nextCursor: null,
    });
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    expect(
      await region().findByRole("link", { name: "QA agent" }),
    ).toHaveAttribute("href", "/o/o1/a/a1");
    expect(agentsApi.list.mock.calls[0]?.[0]).toMatchObject({ vaultId: "v1" });
    expect(region().getAllByText("Always allowed")).toHaveLength(2);
    expect(region().getAllByText("None in 30 days")).toHaveLength(2);
    // Agents, not profiles.
    expect(screen.queryByText(/profile/i)).toBeNull();
    // One page: no link to the rest.
    expect(
      region().queryByRole("link", { name: "See every agent in the vault" }),
    ).toBeNull();
  });

  it("says no agent is connected, and offers to connect one", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    expect(
      await region().findByText("No agent is connected to this vault yet."),
    ).toBeInTheDocument();
    expect(
      region().getByRole("link", { name: "Connect an agent" }),
    ).toHaveAttribute("href", "/o/o1/v/v1?tab=agents");
  });

  it("shows ten, then links to the vault's Agents tab for the rest", async () => {
    aKey();
    agentsApi.list.mockResolvedValue({
      data: Array.from({ length: 12 }, (_, n) => agent(`a${n}`, `Agent ${n}`)),
      nextCursor: "c2",
    });
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    await region().findByRole("link", { name: "Agent 0" });
    expect(region().queryByRole("link", { name: "Agent 10" })).toBeNull();
    expect(
      region().getByRole("link", { name: "See every agent in the vault" }),
    ).toHaveAttribute("href", "/o/o1/v/v1?tab=agents");
  });

  it("keeps the page when the agents fail, and retries in place", async () => {
    aKey();
    agentsApi.list.mockRejectedValue(refusal(500));
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe test key" });
    expect(
      await region().findByText(/Could not load the agents/, undefined, {
        timeout: 4000,
      }),
    ).toBeInTheDocument();
    expect(region().getByText("Request req-7")).toBeInTheDocument();
    expect(screen.getByText("Never sent to agents")).toBeInTheDocument();
    agentsApi.list.mockResolvedValue({
      data: [agent("a1", "QA agent")],
      nextCursor: null,
    });
    await userEvent.click(region().getByRole("button", { name: "Try again" }));
    expect(
      await region().findByRole("link", { name: "QA agent" }),
    ).toBeInTheDocument();
  });
});

describe("an item: replace the value", () => {
  const NEW_VALUE = "PLANTED-ui-replace-do-not-render";
  const dialog = () => screen.getByRole("alertdialog");
  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole("button", { name: "Replace" }));
    return within(dialog());
  };

  it("puts Replace on a key's Value row, and none on an app (control)", async () => {
    aKey();
    const { unmount } = show();
    const replace = await screen.findByRole("button", { name: "Replace" });
    expect(
      screen.getByText("Value", { selector: "dt" }).nextElementSibling,
    ).toContainElement(replace);
    unmount();

    anApp();
    show();
    await screen.findByRole("heading", { level: 1, name: "Stripe" });
    expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
  });

  it("sends the value once with the version read, shows it working, then closes and forgets it", async () => {
    aKey();
    itemsApi.get.mockResolvedValue({ ...KEY, version: 4 });
    let finish: (item: ItemDetails) => void = () => undefined;
    itemsApi.replaceValue.mockReturnValue(
      new Promise<ItemDetails>((resolve) => {
        finish = resolve;
      }),
    );
    const user = userEvent.setup();
    show();
    const d = await open(user);
    expect(d.getByRole("button", { name: "Replace" })).toBeDisabled();
    const field = d.getByLabelText("Key");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveAttribute("autocomplete", "off");
    await user.type(field, NEW_VALUE);
    await user.click(d.getByRole("button", { name: "Replace" }));

    expect(itemsApi.replaceValue).toHaveBeenCalledTimes(1);
    expect(firstCall(itemsApi.replaceValue)).toEqual(["i1", NEW_VALUE, 4]);
    const working = d.getByRole("button", { name: /Replacing/ });
    expect(working).toBeDisabled();
    expect(d.getByRole("button", { name: "Cancel" })).toBeDisabled();

    finish({ ...KEY, version: 5, rotatedAt: "2026-11-27T10:00:00.000Z" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Value replaced");
    expect(cacheApi.invalidateGatewayCache).toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(NEW_VALUE);

    // Opened again, the field is empty.
    const again = await open(user);
    expect(again.getByLabelText("Key")).toHaveValue("");
  });

  it("a stale version says so in our words and keeps the dialog open", async () => {
    aKey();
    itemsApi.replaceValue.mockRejectedValue(refusal(409));
    const user = userEvent.setup();
    show();
    const d = await open(user);
    await user.type(d.getByLabelText("Key"), NEW_VALUE);
    await user.click(d.getByRole("button", { name: "Replace" }));
    expect(await d.findByRole("alert")).toHaveTextContent(
      "This key changed since you opened it.",
    );
    expect(d.queryByText(API_SENTENCE)).toBeNull();
    expect(dialog()).toBeInTheDocument();
  });

  it("Cancel sends nothing and the field is empty when it opens again", async () => {
    aKey();
    const user = userEvent.setup();
    show();
    const d = await open(user);
    await user.type(d.getByLabelText("Key"), NEW_VALUE);
    await user.click(d.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(itemsApi.replaceValue).not.toHaveBeenCalled();
    const again = await open(user);
    expect(again.getByLabelText("Key")).toHaveValue("");
  });
});
