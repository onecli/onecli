// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentListQuery, ConnectedAgent } from "@/lib/api/v2-agents";
import type { V2Page } from "@/lib/api/v2-client";
import type { PickedVault } from "@/lib/screens/items/vault-picker";

// A small stand-in for the router: `push` and `replace` change the URL the
// screen reads, as the real one does.
const nav = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { search: "" };
  const go = (href: string) => {
    state.search = href.includes("?") ? href.slice(href.indexOf("?")) : "";
    for (const listener of listeners) listener();
  };
  return { state, listeners, push: vi.fn(go), replace: vi.fn(go) };
});
vi.mock("@/lib/shallow-url", () => ({
  pushUrl: nav.push,
  replaceUrl: nav.replace,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace }),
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

const api = vi.hoisted(() => ({
  list: vi.fn<(query: AgentListQuery) => Promise<V2Page<ConnectedAgent>>>(),
  disconnect: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agents", () => ({
  ...api,
  AGENTS_PAGE_SIZE: 50,
  AGENT_SEARCH_MAX: 100,
}));
vi.mock("@/lib/api/v2-vaults", () => ({
  get: vi.fn(() => new Promise(() => {})),
  pick: vi.fn(() => new Promise(() => {})),
}));
// The dialog has its own tests: here, only whether it opens, and on which
// vault.
vi.mock("@/lib/screens/agents/new-agent-prompt-dialog", () => ({
  NewAgentPromptDialog: (props: { open: boolean; vault?: PickedVault }) =>
    props.open ? (
      <p>connect dialog on {props.vault?.id ?? "the vault step"}</p>
    ) : null,
}));

const keysApi = vi.hoisted(() => ({
  list: vi.fn(),
}));
vi.mock("@/lib/api/v2-keys", () => keysApi);
vi.mock("@/lib/api-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-fetch")>()),
  API_ORIGIN: "https://api.example.test",
}));

const CLI_KEY = {
  id: "k1",
  name: "onecli login on a terminal",
  permissions: [],
  createdVia: "cli_login",
  agentKind: "claude",
  createdAt: "2026-11-25T10:00:00.000Z",
  expiresAt: null,
  lastUsedAt: null,
};
const signedIn = () =>
  keysApi.list.mockResolvedValue({ data: [CLI_KEY], nextCursor: null });
const notSignedIn = () =>
  keysApi.list.mockResolvedValue({ data: [], nextCursor: null });

vi.mock("@/lib/api/me", () => ({
  get: vi.fn(async () => ({
    user: { id: "u1", name: "Dana Cohen", email: "d@x.test" },
  })),
  update: vi.fn(),
}));

const { AgentsScreen } = await import("./agents-screen");

const AGENT: ConnectedAgent = {
  id: "a1",
  name: "deploy-bot",
  vaultId: "v1",
  vault: { id: "v1", name: "Engineering", personal: false, logoUrl: null },
  runtime: "docker",
  provider: null,
  kind: null,
  createdBy: null,
  lastSeenAt: null,
  createdAt: "2026-11-20T10:00:00.000Z",
  expiresAt: null,
  status: "active",
};

const show = (search = "") => {
  nav.state.search = search;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <AgentsScreen orgId="o1" />
    </QueryClientProvider>,
  );
};

beforeEach(signedIn);

afterEach(() => {
  api.list.mockReset();
  keysApi.list.mockReset();
  nav.push.mockClear();
  nav.replace.mockClear();
});

describe("the Agents page", () => {
  it("is titled Agents and reads its filter, search and page from the URL", async () => {
    api.list.mockResolvedValue({ data: [AGENT], nextCursor: null });
    show("?vault=v1&q=deploy&cursor=c2");
    expect(
      screen.getByRole("heading", { level: 1, name: "Agents" }),
    ).toBeInTheDocument();
    await screen.findByRole("link", { name: "deploy-bot" });
    expect(api.list).toHaveBeenCalledWith({
      vaultId: "v1",
      q: "deploy",
      cursor: "c2",
    });
  });

  it("a search lands in the URL and asks again, from the first page", async () => {
    api.list.mockResolvedValue({ data: [AGENT], nextCursor: null });
    show("?cursor=c2");
    await userEvent.type(await screen.findByRole("searchbox"), "qa");
    await waitFor(() =>
      expect(api.list).toHaveBeenLastCalledWith({
        vaultId: null,
        q: "qa",
        cursor: null,
      }),
    );
    expect(nav.replace).toHaveBeenLastCalledWith("/o/o1/agents?q=qa");
  });

  it("Connect an agent opens the dialog at its vault step", async () => {
    api.list.mockResolvedValue({ data: [AGENT], nextCursor: null });
    show();
    expect(screen.queryByText(/connect dialog/)).toBeNull();
    await userEvent.click(
      await screen.findByRole("button", { name: "Connect an agent" }),
    );
    expect(
      screen.getByText("connect dialog on the vault step"),
    ).toBeInTheDocument();
  });

  it("with no agents, the block's Connect an agent opens the same dialog", async () => {
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    show();
    expect(await screen.findByText("No agents yet")).toBeInTheDocument();
    await screen.findByText("Dana is connected");
    const buttons = screen.getAllByRole("button", { name: "Connect an agent" });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1]!);
    expect(
      screen.getByText("connect dialog on the vault step"),
    ).toBeInTheDocument();
  });

  it("before your agent signs in: the sign-in card above the list, and Connect an agent off", async () => {
    notSignedIn();
    api.list.mockResolvedValue({ data: [AGENT], nextCursor: null });
    show();
    const card = await screen.findByRole("region", { name: "Sign in" });
    expect(
      within(card).getByRole("heading", { level: 2, name: "Sign in" }),
    ).toBeVisible();
    // Its steps sit one level under its title.
    expect(within(card).getAllByRole("heading", { level: 3 })).toHaveLength(3);
    // No heading level is skipped: Agents, then Sign in and its steps,
    // then Connected to vaults.
    expect(
      screen.getAllByRole("heading").map((h) => Number(h.tagName.slice(1))),
    ).toEqual([1, 2, 3, 3, 3, 2]);
    expect(within(card).getByRole("status")).toHaveTextContent(
      "Waiting for you to sign in.",
    );
    // The agents already connected stay in view.
    expect(
      within(
        screen.getByRole("region", { name: "Connected to vaults" }),
      ).getByRole("link", { name: "deploy-bot" }),
    ).toBeVisible();
    const connect = screen.getByRole("button", { name: "Connect an agent" });
    expect(connect).toBeDisabled();
    // Off, and says why to a pointer and to the keyboard alike.
    await userEvent.tab();
    expect(connect.parentElement).toHaveFocus();
    expect(
      await screen.findByRole("tooltip", { name: "Sign in first" }),
    ).toBeInTheDocument();
  });

  it("the card turns into your agent's line when it signs in, with no reload", async () => {
    notSignedIn();
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    show();
    await screen.findByRole("heading", { name: "Sign in" });
    signedIn();
    expect(
      await screen.findByText("Dana is connected", {}, { timeout: 4000 }),
    ).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
    expect(
      screen.getAllByRole("button", { name: "Connect an agent" })[0],
    ).toBeEnabled();
  }, 10_000);

  it("once signed in: Your agent, then the agents connected to vaults", async () => {
    api.list.mockResolvedValue({ data: [AGENT], nextCursor: null });
    show();
    const row = await screen.findByRole("region", { name: "Your agent" });
    expect(await within(row).findByText("Dana is connected")).toBeVisible();
    expect(row).toHaveTextContent(
      "Your agent adds items, sets permissions and connects agents to vaults.",
    );
    expect(row).toHaveTextContent(/Signed in \d+ Nov 2026/);
    expect(
      screen.getByRole("heading", { name: "Connected to vaults" }),
    ).toBeVisible();
    await screen.findByRole("link", { name: "deploy-bot" });
  });
});
