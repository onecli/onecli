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
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentListQuery, ConnectedAgent } from "@/lib/api/v2-agents";
import type { V2Page } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";
import { agentsPath, vaultPath } from "@/lib/navigation";

const nav = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
// The shallow URL moves (tabs, filters, pages of a list) land where the
// router's do.
vi.mock("@/lib/shallow-url", () => ({
  pushUrl: nav.push,
  replaceUrl: nav.replace,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: nav.replace, push: nav.push }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const flush = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/api/cache", () => ({ invalidateGatewayCache: flush }));

const api = vi.hoisted(() => ({
  list: vi.fn<(query: AgentListQuery) => Promise<V2Page<ConnectedAgent>>>(),
  disconnect: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agents", () => ({
  ...api,
  AGENTS_PAGE_SIZE: 50,
  AGENT_SEARCH_MAX: 100,
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
  pick: vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

// A vault link's intent also reads the vault's first page of items.
const itemsApi = vi.hoisted(() => ({
  list: vi.fn(async () => ({ data: [], nextCursor: null })),
}));
vi.mock("@/lib/api/v2-items", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-items")>()),
  list: itemsApi.list,
}));

const { AgentList } = await import("./agent-list");
const { V2ApiError } = await import("@/lib/api/v2-client");

const ENGINEERING = {
  id: "v1",
  name: "Engineering",
  personal: false,
  logoUrl: null,
};
const MINE = { id: "v2", name: "Personal", personal: true, logoUrl: null };

const agent = (
  n: number,
  over: Partial<ConnectedAgent> = {},
): ConnectedAgent => ({
  id: `a${n}`,
  name: `agent-${n}`,
  vaultId: "v1",
  vault: ENGINEERING,
  runtime: "docker",
  provider: null,
  kind: null,
  createdBy: null,
  lastSeenAt: null,
  createdAt: "2026-11-20T10:00:00.000Z",
  expiresAt: null,
  status: "active",
  ...over,
});

const vault = (picked: typeof ENGINEERING): Vault => ({
  ...picked,
  slug: picked.name.toLowerCase(),
  agentCount: 1,
  itemCount: 0,
  createdAt: "2026-11-01T10:00:00.000Z",
  members: [],
  memberCount: 0,
  logoUrl: null,
  lastUsedAt: null,
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: "req-7",
  });

const onConnect = vi.fn();
/** The page's own Connect an agent, which the list places. */
const connect = <button onClick={onConnect}>Connect an agent</button>;

const render_ = (ui: React.ReactElement) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
};

/** A vault's Agents tab: one fixed vault, no filter. */
const showVaultTab = (q = "", cursor: string | null = null) =>
  render_(
    <AgentList
      orgId="o1"
      fixedVault={ENGINEERING}
      place={{ vault: null, q, cursor }}
      hrefOf={(place) =>
        vaultPath("o1", "v1", "agents", { q: place.q, cursor: place.cursor })
      }
      connect={connect}
    />,
  );

/** The Agents page: every vault, with the Vault filter. */
const showAgentsPage = ({
  vault: filter = null,
  q = "",
  cursor = null,
}: { vault?: string | null; q?: string; cursor?: string | null } = {}) =>
  render_(
    <AgentList
      orgId="o1"
      place={{ vault: filter, q, cursor }}
      hrefOf={(place) => agentsPath("o1", place)}
      connect={connect}
    />,
  );

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  for (const fn of [...Object.values(api), ...Object.values(vaultsApi)])
    fn.mockReset();
  itemsApi.list.mockClear();
  nav.replace.mockClear();
  nav.push.mockClear();
  flush.mockClear();
  onConnect.mockClear();
});

describe("a vault's Agents tab", () => {
  it("shows a skeleton, then a row per agent with a link built from its id", async () => {
    api.list.mockResolvedValue({
      data: [
        agent(1, { runtime: null, status: "expired", kind: "claude" }),
        agent(2),
      ],
      nextCursor: null,
    });
    showVaultTab();
    expect(screen.getByText("Loading agents")).toBeInTheDocument();
    const link = await screen.findByRole("link", { name: "agent-1" });
    expect(link).toHaveAttribute("href", "/o/o1/a/a1");
    const row = within(link.closest("tr") ?? document.body);
    expect(row.getByText("Linux")).toBeInTheDocument();
    // Which agent it is, under its name, as an item's app is.
    expect(
      row.getByText("Claude Code · Credential expired"),
    ).toBeInTheDocument();
    expect(row.getByText("None in 30 days")).toBeInTheDocument();
    // An agent that did not say what it is: no line under its name.
    const plain = within(
      screen.getByRole("link", { name: "agent-2" }).closest("tr") ??
        document.body,
    );
    expect(plain.queryByText(/·/)).toBeNull();
    expect(api.list).toHaveBeenCalledWith({
      vaultId: "v1",
      q: "",
      cursor: null,
    });
    // Every row is this vault's: no Vault column, and no Vault filter.
    expect(
      screen.getAllByRole("columnheader").map((h) => h.textContent),
    ).toEqual([
      "Agent",
      "Created by",
      "Runs on",
      "Connected",
      "Last request",
      "Disconnect",
    ]);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(vaultsApi.get).not.toHaveBeenCalled();
  });

  it("with no agents: the connect block for this vault, and no search to type in", async () => {
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    showVaultTab();
    expect(await screen.findByText("No agents yet")).toBeInTheDocument();
    expect(screen.getByText(/every item in this vault/)).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Connect an agent" }),
    );
    expect(onConnect).toHaveBeenCalledOnce();
  });

  it("a search with no match names this vault and offers to clear it", async () => {
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    showVaultTab("zzz");
    expect(await screen.findByText("No agent matches")).toBeInTheDocument();
    expect(
      screen.getByText("No agent on this vault has “zzz” in its name."),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Show all agents" }),
    );
    await waitFor(() =>
      expect(nav.replace).toHaveBeenCalledWith("/o/o1/v/v1?tab=agents"),
    );
  });

  it("typing searches on the server, from the first page", async () => {
    api.list.mockResolvedValue({ data: [agent(1)], nextCursor: null });
    showVaultTab("", "c2");
    await userEvent.type(await screen.findByRole("searchbox"), "qa");
    await waitFor(() =>
      expect(nav.replace).toHaveBeenLastCalledWith(
        "/o/o1/v/v1?tab=agents&q=qa",
      ),
    );
  });

  it("a failed load says so with the request id, and retries in place", async () => {
    api.list.mockRejectedValue(refusal(500));
    showVaultTab();
    expect(
      await screen.findByText(
        "Could not load this vault's agents",
        {},
        // A server error is asked once more before it shows.
        { timeout: 3000 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    api.list.mockResolvedValue({ data: [agent(1)], nextCursor: null });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("link", { name: "agent-1" }),
    ).toBeInTheDocument();
  });

  it("a dead page link offers the first page, keeping the search", async () => {
    api.list.mockRejectedValue(refusal(400));
    showVaultTab("qa", "old");
    expect(await screen.findByText("Nothing on this page")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Go to the first page" }),
    ).toHaveAttribute("href", "/o/o1/v/v1?tab=agents&q=qa");
  });

  it("pages forward with the cursor and the search in the URL", async () => {
    api.list.mockResolvedValue({ data: [agent(1)], nextCursor: "c2" });
    showVaultTab("qa");
    expect(await screen.findByRole("link", { name: /next/i })).toHaveAttribute(
      "href",
      "/o/o1/v/v1?tab=agents&cursor=c2&q=qa",
    );
  });

  it("Disconnect asks first, then disconnects", async () => {
    api.list.mockResolvedValue({ data: [agent(1)], nextCursor: null });
    api.disconnect.mockResolvedValue(undefined);
    showVaultTab();
    await userEvent.click(
      await screen.findByRole("button", { name: "Disconnect agent-1" }),
    );
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Disconnect agent-1?")).toBeInTheDocument();
    expect(api.disconnect).not.toHaveBeenCalled();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Disconnect" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.disconnect.mock.calls[0]?.[0]).toBe("a1");
    expect(flush).not.toHaveBeenCalled();
  });

  it("a refused disconnect stays open and says why", async () => {
    api.list.mockResolvedValue({ data: [agent(1)], nextCursor: null });
    api.disconnect.mockRejectedValue(refusal(404));
    showVaultTab();
    await userEvent.click(
      await screen.findByRole("button", { name: "Disconnect agent-1" }),
    );
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Disconnect" }),
    );
    expect(
      await within(dialog).findByText(/no longer here/),
    ).toBeInTheDocument();
    expect(flush).not.toHaveBeenCalled();
  });
});

describe("the Agents page", () => {
  it("lists every vault's agents in one read, each row naming its vault with a link", async () => {
    api.list.mockResolvedValue({
      data: [agent(1), agent(2, { vaultId: "v2", vault: MINE })],
      nextCursor: null,
    });
    showAgentsPage();
    await screen.findByRole("link", { name: "agent-1" });
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.list).toHaveBeenCalledWith({
      vaultId: null,
      q: "",
      cursor: null,
    });
    expect(
      screen.getAllByRole("columnheader").map((h) => h.textContent),
    ).toEqual([
      "Agent",
      "Vault",
      "Created by",
      "Runs on",
      "Connected",
      "Last request",
      "Disconnect",
    ]);
    const second = within(
      screen.getByRole("link", { name: "agent-2" }).closest("tr") ??
        document.body,
    );
    expect(second.getByRole("link", { name: "Personal" })).toHaveAttribute(
      "href",
      "/o/o1/v/v2?tab=agents",
    );
    // The names come with the agents: no vault is read one by one.
    expect(vaultsApi.get).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "Vault" })).toHaveTextContent(
      "All vaults",
    );
  });

  it("landing on a row's vault link starts that vault's first reads", async () => {
    api.list.mockResolvedValue({
      data: [agent(2, { vaultId: "v2", vault: MINE })],
      nextCursor: null,
    });
    vaultsApi.get.mockResolvedValue(vault(MINE));
    showAgentsPage();
    fireEvent.focus(await screen.findByRole("link", { name: "Personal" }));
    await waitFor(() => expect(vaultsApi.get).toHaveBeenCalledWith("v2"));
    expect(itemsApi.list).toHaveBeenCalledWith("v2", null);
  });

  it("with no agents anywhere: the connect block for the vault you pick, with no search or filter", async () => {
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    showAgentsPage();
    expect(await screen.findByText("No agents yet")).toBeInTheDocument();
    expect(
      screen.getByText(/every item in the vault you pick/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Connect an agent" }),
    );
    expect(onConnect).toHaveBeenCalledOnce();
  });

  it("the Vault filter searches vaults on the server, and a pick is a new list that keeps the search", async () => {
    api.list.mockResolvedValue({ data: [agent(1)], nextCursor: "c2" });
    vaultsApi.pick.mockResolvedValue({
      data: [vault(ENGINEERING), vault(MINE)],
      nextCursor: null,
    });
    showAgentsPage({ q: "qa", cursor: "c2" });
    await userEvent.click(
      await screen.findByRole("combobox", { name: "Vault" }),
    );
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "All vaults",
      "Engineering",
      "Personal",
    ]);
    expect(vaultsApi.pick).toHaveBeenCalledWith("");
    await userEvent.click(screen.getByRole("option", { name: "Personal" }));
    // Back returns to the list before the filter.
    expect(nav.push).toHaveBeenCalledWith("/o/o1/agents?vault=v2&q=qa");
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it("filtered: asks for the vault's agents, names the vault, and All vaults lifts the filter", async () => {
    api.list.mockResolvedValue({
      data: [agent(2, { vaultId: "v2", vault: MINE })],
      nextCursor: null,
    });
    vaultsApi.get.mockResolvedValue(vault(MINE));
    vaultsApi.pick.mockResolvedValue({
      data: [vault(ENGINEERING), vault(MINE)],
      nextCursor: null,
    });
    showAgentsPage({ vault: "v2", q: "qa" });
    await screen.findByRole("link", { name: "agent-2" });
    expect(api.list).toHaveBeenCalledWith({
      vaultId: "v2",
      q: "qa",
      cursor: null,
    });
    const filter = screen.getByRole("combobox", { name: "Vault" });
    expect(filter).toHaveTextContent("Personal");
    await userEvent.click(filter);
    await userEvent.click(
      await screen.findByRole("option", { name: "All vaults" }),
    );
    expect(nav.push).toHaveBeenCalledWith("/o/o1/agents?q=qa");
  });

  it("typing keeps the Vault filter", async () => {
    api.list.mockResolvedValue({
      data: [agent(2, { vaultId: "v2", vault: MINE })],
      nextCursor: null,
    });
    vaultsApi.get.mockResolvedValue(vault(MINE));
    showAgentsPage({ vault: "v2" });
    await userEvent.type(await screen.findByRole("searchbox"), "qa");
    await waitFor(() =>
      expect(nav.replace).toHaveBeenLastCalledWith(
        "/o/o1/agents?vault=v2&q=qa",
      ),
    );
  });

  it("a filtered vault with no agents names it, and Show all agents lifts the filter and the search", async () => {
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    vaultsApi.get.mockResolvedValue(vault(MINE));
    showAgentsPage({ vault: "v2" });
    expect(
      await screen.findByText("No agent is connected to Personal."),
    ).toBeInTheDocument();
    // The filter stays, to pick another vault.
    expect(screen.getByRole("combobox", { name: "Vault" })).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Show all agents" }),
    );
    expect(nav.push).toHaveBeenCalledWith("/o/o1/agents");
  });

  it("a search with no match on every vault says so", async () => {
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    showAgentsPage({ q: "zzz" });
    expect(
      await screen.findByText("No agent has “zzz” in its name."),
    ).toBeInTheDocument();
  });

  it.each([403, 404])(
    "a filter on a vault that answers %i is Vault not found, with a way back to every agent",
    async (status) => {
      api.list.mockRejectedValue(refusal(status));
      vaultsApi.get.mockRejectedValue(refusal(status));
      showAgentsPage({ vault: "gone", q: "qa" });
      expect(await screen.findByText("Vault not found")).toBeInTheDocument();
      expect(screen.queryByText("req-7")).toBeNull();
      await userEvent.click(
        screen.getByRole("button", { name: "Show all agents" }),
      );
      expect(nav.push).toHaveBeenCalledWith("/o/o1/agents");
    },
  );

  it("a failed load says so with the request id", async () => {
    api.list.mockRejectedValue(refusal(500));
    showAgentsPage();
    expect(
      await screen.findByText(
        "Could not load your agents",
        {},
        { timeout: 3000 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
  });

  it("pages forward with the filter, the search and the cursor in the URL", async () => {
    api.list.mockResolvedValue({
      data: [agent(2, { vaultId: "v2", vault: MINE })],
      nextCursor: "c2",
    });
    vaultsApi.get.mockResolvedValue(vault(MINE));
    showAgentsPage({ vault: "v2", q: "qa" });
    expect(await screen.findByRole("link", { name: /next/i })).toHaveAttribute(
      "href",
      "/o/o1/agents?vault=v2&q=qa&cursor=c2",
    );
  });
});
