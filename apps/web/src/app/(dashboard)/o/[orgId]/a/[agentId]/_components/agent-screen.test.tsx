// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ConnectedAgent } from "@/lib/api/v2-agents";
import type { Item } from "@/lib/api/v2-items";
import type { V2Page } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";

const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { search: "" };
  const go = (href: string) => {
    const at = href.indexOf("?");
    state.search = at === -1 ? "" : href.slice(at);
    for (const listener of listeners) listener();
  };
  return { state, listeners, go, replace: vi.fn(), push: vi.fn(go) };
});
// The shallow URL moves (tabs, filters, pages of a list) land where the
// router's do.
vi.mock("@/lib/shallow-url", () => ({
  pushUrl: nav.push,
  replaceUrl: nav.replace,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: nav.replace, push: nav.push }),
  usePathname: () => "/o/o1/a/a1",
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
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const flush = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/api/cache", () => ({ invalidateGatewayCache: flush }));

const api = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<ConnectedAgent>>(),
  rename: vi.fn<(id: string, name: string) => Promise<ConnectedAgent>>(),
  disconnect: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agents", () => api);
const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);
const itemsApi = vi.hoisted(() => ({
  list: vi.fn<
    (vault: string, cursor: string | null) => Promise<V2Page<Item>>
  >(),
}));
vi.mock("@/lib/api/v2-items", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-items")>()),
  list: itemsApi.list,
}));
// The Activity tab's log has its own suite; here it only says what it got.
vi.mock("@/lib/screens/activity/activity-log", () => ({
  ActivityLog: (props: {
    fixedVault?: string;
    fixedAgent?: string;
    waiting?: boolean;
  }) => (
    <p>
      log of {props.fixedAgent} on {props.fixedVault}
      {props.waiting ? ", with what waits" : ""}
    </p>
  ),
}));

// The demo sandbox line has its own suite (src/private/demo-sandbox). Here,
// only what the page hands it, and where the page goes when it ends.
vi.mock("@private/demo-sandbox-note", () => ({
  DemoSandboxNote: ({
    agent,
    onEnded,
  }: {
    agent: { id: string; vaultId: string };
    onEnded: () => void;
  }) => (
    <button type="button" onClick={onEnded}>
      Demo line of {agent.id} on {agent.vaultId}
    </button>
  ),
}));

const { AgentScreen, agentFacts } = await import("./agent-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");

const AGENT: ConnectedAgent = {
  id: "a1",
  name: "qa-7f3a",
  vaultId: "v1",
  vault: { id: "v1", name: "Engineering", personal: false },
  runtime: "linux",
  provider: "boat",
  kind: null,
  createdBy: { via: "key", person: "Jonathan", keyName: "Manager" },
  lastSeenAt: null,
  createdAt: "2026-11-20T10:00:00.000Z",
  expiresAt: null,
  status: "active",
};

const item = (over: Partial<Item>): Item => ({
  id: "i1",
  vaultId: "v1",
  kind: "app",
  name: "GitHub",
  service: "github",
  hosts: ["api.github.com"],
  state: "ready",
  permissionSummary: { item: "allow", allow: 0, ask: 0, never: 0 },
  allowPlainHttp: false,
  createdAt: "2026-11-01T10:00:00.000Z",
  rotatedAt: "2026-11-01T10:00:00.000Z",
  lastUsedAt: null,
  enabled: true,
  version: 1,
  deletedAt: null,
  purgeAt: null,
  ...over,
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "Name is taken.",
    details: [],
    requestId: "req-3",
  });

const show = (search = "") => {
  nav.go(`/o/o1/a/a1${search}`);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <AgentScreen orgId="o1" agentId="a1" />
    </QueryClientProvider>,
  );
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  for (const fn of [
    ...Object.values(api),
    ...Object.values(vaultsApi),
    ...Object.values(itemsApi),
  ])
    fn.mockReset();
  nav.replace.mockClear();
  nav.push.mockClear();
  flush.mockClear();
});

const openMenu = async () =>
  userEvent.click(
    await screen.findByRole("button", { name: "Actions for qa-7f3a" }),
  );

describe("the agent page's header line", () => {
  const now = Date.parse("2026-11-27T15:00:00.000Z");
  it("says last seen, runs on, and an expiry when there is one", () => {
    expect(
      agentFacts({ ...AGENT, lastSeenAt: "2026-11-27T14:56:00.000Z" }, now)[0],
    ).toMatch(/^Last seen 4 minutes ago$/);
    expect(agentFacts(AGENT, now)).toEqual([
      "No request in 30 days",
      "Runs on Linux",
    ]);
    const expiring = agentFacts(
      { ...AGENT, expiresAt: "2026-12-01T10:00:00.000Z" },
      now,
    );
    expect(expiring).toHaveLength(3);
    expect(expiring[2]).toMatch(/^Expires /);
    expect(
      agentFacts(
        {
          ...AGENT,
          status: "expired",
          expiresAt: "2026-11-20T10:00:00.000Z",
        },
        now,
      )[2],
    ).toMatch(/^Expired /);
  });

  it("reads an unset runtime as Linux, what the installer assumes", () => {
    expect(agentFacts({ ...AGENT, runtime: null }, now)[1]).toBe(
      "Runs on Linux",
    );
  });
});

describe("the agent page", () => {
  it("shows a skeleton, then the trail under Agents, the name, the vault chip and the facts, with no facts card", async () => {
    api.get.mockResolvedValue({
      ...AGENT,
      expiresAt: "2026-12-01T10:00:00.000Z",
    });
    itemsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    show();
    expect(screen.getByText("Loading agent")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 1, name: "qa-7f3a" }),
    ).toBeInTheDocument();
    // An agent belongs to Agents: the trail is Agents, then its name.
    const trail = within(
      screen.getByRole("navigation", { name: "breadcrumb" }),
    );
    expect(trail.getAllByRole("link").map((step) => step.textContent)).toEqual([
      "Agents",
      "qa-7f3a",
    ]);
    expect(trail.getByRole("link", { name: "Agents" })).toHaveAttribute(
      "href",
      "/o/o1/agents",
    );
    expect(screen.getByText("Runs on Linux")).toBeInTheDocument();
    expect(screen.getByText("No request in 30 days")).toBeInTheDocument();
    // A credential expiry is a security fact: it stays in the header.
    expect(screen.getByText(/^Expires /)).toBeInTheDocument();
    // The chip names the vault from the agent's own answer, with no read
    // of the vault.
    expect(screen.getByRole("link", { name: "Engineering" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1?tab=agents",
    );
    expect(vaultsApi.get).not.toHaveBeenCalled();
    expect(screen.queryByRole("term")).toBeNull();
    // No profile leftovers: no Agents tab, no Connect button, no template.
    expect(screen.queryByRole("tab", { name: /agents/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /connect/i })).toBeNull();
    expect(screen.queryByText(/template/i)).toBeNull();
  });

  it("Permissions lists the vault's items read only, each linking to its page", async () => {
    api.get.mockResolvedValue(AGENT);
    itemsApi.list.mockResolvedValue({
      data: [
        item({}),
        item({
          id: "i2",
          kind: "api_key",
          name: "Stripe test key",
          service: null,
          permissionSummary: { item: "ask", allow: 0, ask: 0, never: 0 },
        }),
      ],
      nextCursor: null,
    });
    show();
    const list = await screen.findByRole("list", {
      name: "What this agent may use",
    });
    await waitFor(() =>
      expect(within(list).getAllByRole("link")).toHaveLength(2),
    );
    const [github, stripe] = within(list).getAllByRole("link");
    expect(github).toHaveAttribute("href", "/o/o1/i/i1");
    expect(github).toHaveTextContent("GitHub");
    expect(github).toHaveTextContent("Manage");
    expect(stripe).toHaveAttribute("href", "/o/o1/i/i2");
    expect(stripe).toHaveTextContent("Stripe test key");
    expect(itemsApi.list).toHaveBeenCalledWith("v1", null);
    // Read only: nothing on this page changes a permission.
    expect(within(list).queryByRole("button")).toBeNull();
    expect(
      screen.getByText("Open an item to change what it allows"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Changes apply to every agent on this vault/),
    ).toBeInTheDocument();
  });

  it("Permissions has an empty state and a failure with Try again", async () => {
    api.get.mockResolvedValue(AGENT);
    itemsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    const { unmount } = show();
    expect(
      await screen.findByText("This agent has nothing to use yet"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Add items to the vault" }),
    ).toHaveAttribute("href", "/o/o1/v/v1");
    unmount();
    itemsApi.list.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText(
        "Could not load what this agent may use",
        {},
        { timeout: 3000 },
      ),
    ).toBeInTheDocument();
  });

  it("the Activity tab is in the URL and shows this agent's log on its vault", async () => {
    api.get.mockResolvedValue(AGENT);
    itemsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    show();
    await userEvent.click(await screen.findByRole("tab", { name: "Activity" }));
    expect(nav.push).toHaveBeenLastCalledWith("/o/o1/a/a1?tab=activity");
    expect(
      await screen.findByText("log of a1 on v1, with what waits"),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "Permissions" }));
    expect(nav.push).toHaveBeenLastCalledWith("/o/o1/a/a1");
  });

  it.each([403, 404])(
    "a %i is Not found, never a hint the id is real",
    async (s) => {
      api.get.mockRejectedValue(refusal(s));
      show();
      expect(await screen.findByText(/not found/i)).toBeInTheDocument();
      expect(screen.queryByText("req-3")).toBeNull();
    },
  );

  it("a failed load offers Try again with the request id", async () => {
    api.get.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText(
        "Could not load this agent",
        {},
        { timeout: 3000 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("req-3")).toBeInTheDocument();
  });

  it("renames from the menu with PATCH {name}, and shows the API's refusal in place", async () => {
    api.get.mockResolvedValue(AGENT);
    itemsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    api.rename.mockRejectedValueOnce(refusal(409));
    show();
    await openMenu();
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Rename" }),
    );
    const dialog = await screen.findByRole("dialog");
    const field = within(dialog).getByLabelText("Name");
    await userEvent.clear(field);
    await userEvent.type(field, "Prod bot");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      await within(dialog).findByText("Name is taken."),
    ).toBeInTheDocument();
    api.rename.mockResolvedValue({ ...AGENT, name: "Prod bot" });
    api.get.mockResolvedValue({ ...AGENT, name: "Prod bot" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.rename.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      "a1",
      "Prod bot",
    ]);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Prod bot" }),
    ).toBeInTheDocument();
  });

  it("Disconnect from the menu asks, disconnects and goes back to Agents", async () => {
    api.get.mockResolvedValue(AGENT);
    itemsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    api.disconnect.mockResolvedValue(undefined);
    show();
    await openMenu();
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Disconnect" }),
    );
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Disconnect" }),
    );
    await waitFor(() =>
      expect(nav.replace).toHaveBeenCalledWith("/o/o1/agents"),
    );
    expect(api.disconnect.mock.calls[0]?.[0]).toBe("a1");
    expect(flush).not.toHaveBeenCalled();
  });

  it("hands the demo sandbox line its agent, and goes back to Agents when it ends", async () => {
    api.get.mockResolvedValue(AGENT);
    itemsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Demo line of a1 on v1" }),
    );
    expect(nav.replace).toHaveBeenCalledWith("/o/o1/agents");
  });
});
