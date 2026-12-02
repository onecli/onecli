// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentListQuery, ConnectedAgent } from "@/lib/api/v2-agents";
import type { V2Page } from "@/lib/api/v2-client";
import type { PickedVault } from "@/lib/screens/items/vault-picker";

vi.mock("@/lib/shallow-url", () => ({ pushUrl: vi.fn(), replaceUrl: vi.fn() }));
const agentsApi = vi.hoisted(() => ({
  list: vi.fn<(query: AgentListQuery) => Promise<V2Page<ConnectedAgent>>>(),
  disconnect: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agents", () => ({
  ...agentsApi,
  AGENTS_PAGE_SIZE: 50,
  AGENT_SEARCH_MAX: 100,
}));
const keysApi = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api/v2-keys", () => keysApi);
// The dialog has its own tests: here, only whether it opens, and on which
// vault.
vi.mock("@/lib/screens/agents/new-agent-prompt-dialog", () => ({
  NewAgentPromptDialog: (props: { open: boolean; vault?: PickedVault }) =>
    props.open ? <p>connect dialog on {props.vault?.name}</p> : null,
}));

const { VaultAgents } = await import("./vault-agents");

const ENGINEERING: PickedVault = {
  id: "v1",
  name: "Engineering",
  personal: false,
};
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

/** The empty list's block: where a vault with no agents says so. */
const emptyBlock = async (): Promise<HTMLElement> => {
  const block = (await screen.findByText("No agents yet")).closest<HTMLElement>(
    "[data-slot=empty]",
  );
  if (!block) throw new Error("no empty block");
  return block;
};

const show = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <VaultAgents orgId="o1" vault={ENGINEERING} q="" cursor={null} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  agentsApi.list.mockReset().mockResolvedValue({ data: [], nextCursor: null });
  keysApi.list.mockReset();
});

describe("a vault's Agents tab", () => {
  it("before your agent signs in, every Connect an agent is off and points to the sign-in", async () => {
    keysApi.list.mockResolvedValue({ data: [], nextCursor: null });
    show();
    const block = await emptyBlock();
    for (const connect of screen.getAllByRole("button", {
      name: "Connect an agent",
    }))
      expect(connect).toBeDisabled();
    expect(
      within(block).getByRole("link", {
        name: "Sign in your agent first",
      }),
    ).toHaveAttribute("href", "/o/o1/agents");
  });

  it("once it has, the empty list's Connect an agent opens the prompt on this vault", async () => {
    keysApi.list.mockResolvedValue({ data: [CLI_KEY], nextCursor: null });
    show();
    const block = await emptyBlock();
    await userEvent.click(
      await within(block).findByRole("button", { name: "Connect an agent" }),
    );
    expect(
      screen.getByText("connect dialog on Engineering"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Sign in your agent first")).toBeNull();
  });
});
