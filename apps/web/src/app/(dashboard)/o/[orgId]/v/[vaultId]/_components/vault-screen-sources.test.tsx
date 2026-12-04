// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { SourceProvider, SourceStatus } from "@/lib/api/gateway-sources";
import type { V2Page } from "@/lib/api/v2-client";
import type { Item } from "@/lib/api/v2-items";
import type { VaultSource } from "@/lib/api/v2-sources";
import type { Vault } from "@/lib/api/v2-vaults";

// A vault's page and its "External sources" panel: the entry in the
// vault's menu, and that nothing is asked for the panel before it opens.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/o/o1/v/v1",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
  pick: vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
  // The page's rename and delete dialogs read these when they are drawn.
  rename: vi.fn<(id: string, name: string) => Promise<Vault>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const itemsApi = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<Item>>>(),
}));
vi.mock("@/lib/api/v2-items", () => ({ ...itemsApi, ITEMS_PAGE_SIZE: 50 }));

vi.mock("@/lib/api/v2-org-apps", () => ({
  list: vi.fn(async () => ({ data: [], nextCursor: null })),
}));

const sourcesApi = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<VaultSource>>>(),
}));
vi.mock("@/lib/api/v2-sources", () => sourcesApi);

const gateway = vi.hoisted(() => ({
  status:
    vi.fn<
      (vaultId: string, provider: SourceProvider) => Promise<SourceStatus>
    >(),
}));
vi.mock("@/lib/api/gateway-sources", async (original) => ({
  ...(await original<typeof import("@/lib/api/gateway-sources")>()),
  ...gateway,
}));

vi.mock("@/lib/api/v2-usage", () => ({
  vaultNames: vi.fn(async () => []),
  agentNames: vi.fn(async () => []),
}));
vi.mock("@private/vault-people", () => ({
  VaultPeople: () => null,
}));
vi.mock("@private/vault-shared-items", () => ({
  VaultSharedItems: () => null,
}));

const { VaultScreen } = await import("./vault-screen");
const { VaultRowMenu } = await import("@/lib/screens/vaults/vault-row-menu");

const VAULT: Vault = {
  id: "v1",
  name: "Engineering",
  slug: "engineering",
  personal: false,
  agentCount: 2,
  itemCount: 0,
  lastUsedAt: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  members: [],
  memberCount: 0,
  logoUrl: null,
};

const PAIRED: VaultSource = {
  id: "src-1",
  provider: "bitwarden",
  name: null,
  status: "paired",
  lastConnectedAt: null,
  createdAt: "2026-11-04T10:00:00.000Z",
};

const show = async () => {
  vaultsApi.get.mockResolvedValue(VAULT);
  vaultsApi.pick.mockResolvedValue({ data: [VAULT], nextCursor: null });
  itemsApi.list.mockResolvedValue({ data: [], nextCursor: null });
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, retryDelay: 0 } },
        })
      }
    >
      <VaultScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
  const menu = await screen.findByRole("button", {
    name: "More actions for Engineering",
  });
  return { user, menu };
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  for (const fn of Object.values(vaultsApi)) fn.mockReset();
  itemsApi.list.mockReset();
  sourcesApi.list.mockReset();
  gateway.status.mockReset();
});

describe("a vault: its external sources", () => {
  it("asks nothing for the panel while it is closed, menu open or not", async () => {
    sourcesApi.list.mockResolvedValue({ data: [PAIRED], nextCursor: null });
    const { user, menu } = await show();
    await screen.findByText("No items yet");
    await user.click(menu);
    expect(
      await screen.findByRole("menuitem", { name: "External sources" }),
    ).toBeInTheDocument();
    await new Promise((done) => setTimeout(done, 20));
    expect(sourcesApi.list).not.toHaveBeenCalled();
    expect(gateway.status).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers it between Rename and Delete vault", async () => {
    const { user, menu } = await show();
    await user.click(menu);
    await screen.findByRole("menuitem", { name: "External sources" });
    expect(
      screen.getAllByRole("menuitem").map((entry) => entry.textContent),
    ).toEqual([
      "Rename",
      // After Rename, as the mock's vault menu has it.
      "Change image",
      "External sources",
      "Recently deleted",
      "Delete vault",
    ]);
  });

  it("opens the panel for this vault, by its id and in its name", async () => {
    sourcesApi.list.mockResolvedValue({ data: [PAIRED], nextCursor: null });
    gateway.status.mockResolvedValue({ paired: true, reachable: true });
    const { user, menu } = await show();
    await user.click(menu);
    await user.click(
      await screen.findByRole("menuitem", { name: "External sources" }),
    );
    const panel = within(await screen.findByRole("dialog"));
    expect(
      panel.getByRole("heading", { name: "External sources" }),
    ).toBeInTheDocument();
    expect(
      panel.getByText(/^Agents on Engineering can use credentials/),
    ).toBeInTheDocument();
    expect(
      await panel.findByRole("button", { name: "Disconnect Bitwarden" }),
    ).toBeInTheDocument();
    expect(sourcesApi.list).toHaveBeenCalledTimes(1);
    expect(sourcesApi.list).toHaveBeenCalledWith("v1");
    await waitFor(() => expect(gateway.status).toHaveBeenCalledTimes(1));
    expect(gateway.status).toHaveBeenCalledWith("v1", "bitwarden");
  });

  it("gives the keyboard back to the menu's button when the panel closes", async () => {
    sourcesApi.list.mockResolvedValue({ data: [], nextCursor: null });
    const { user, menu } = await show();
    await user.click(menu);
    await user.click(
      await screen.findByRole("menuitem", { name: "External sources" }),
    );
    const panel = within(await screen.findByRole("dialog"));
    await user.click(panel.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(menu).toHaveFocus());
  });
});

describe("the vault's menu, where no panel can open", () => {
  it("offers no External sources entry when it is given no handler", async () => {
    const user = userEvent.setup();
    render(
      <VaultRowMenu name="Platform" onRename={() => {}} onDelete={() => {}} />,
    );
    await user.click(
      screen.getByRole("button", { name: "More actions for Platform" }),
    );
    await screen.findByRole("menuitem", { name: "Rename" });
    expect(
      screen.getAllByRole("menuitem").map((entry) => entry.textContent),
    ).toEqual(["Rename", "Delete vault"]);
  });

  it("hands its own button to the handler it is given", async () => {
    const onSources = vi.fn<(opener: HTMLElement | null) => void>();
    const user = userEvent.setup();
    render(
      <VaultRowMenu
        name="Platform"
        onRename={() => {}}
        onDelete={() => {}}
        onSources={onSources}
      />,
    );
    const button = screen.getByRole("button", {
      name: "More actions for Platform",
    });
    await user.click(button);
    await user.click(
      await screen.findByRole("menuitem", { name: "External sources" }),
    );
    expect(onSources).toHaveBeenCalledTimes(1);
    expect(onSources).toHaveBeenCalledWith(button);
  });
});
