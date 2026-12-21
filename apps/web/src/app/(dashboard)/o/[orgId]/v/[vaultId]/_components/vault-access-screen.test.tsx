// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { Machine } from "@/lib/api/v2-machines";
import type { Vault } from "@/lib/api/v2-vaults";
import { stubMatchMedia } from "@/test/match-media";

// The address the screen reads and moves. Its two ways to move are kept
// apart: the router loads a page, the shallow pair moves in place.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(nav, "/o/o1/v/v1/access"),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// The Users and Groups tabs are the build's own: stand-ins here, so the
// test reads which tab is open and nothing of what the tabs draw.
vi.mock("@private/vault-share", () => ({
  VaultUsers: ({ vaultId }: { vaultId: string }) => (
    <p>the users of {vaultId}</p>
  ),
  VaultGroups: ({ vaultId }: { vaultId: string }) => (
    <p>the groups of {vaultId}</p>
  ),
  VaultUsersActionSkeleton: () => null,
  vaultGroupsPresent: true,
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const api = vi.hoisted(() => ({
  listOfVault:
    vi.fn<
      (vaultId: string, cursor?: string | null) => Promise<V2Page<Machine>>
    >(),
}));
vi.mock("@/lib/api/v2-machines", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-machines")>()),
  ...api,
}));

const { VaultAccessScreen } = await import("./vault-access-screen");
const { aMachine } = await import("@/lib/screens/machines/machine-fixtures");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { QUERY_STALE_MS } = await import("@/providers/query-provider");
const { V2ApiError } = await import("@/lib/api/v2-client");

const page = <T,>(data: T[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const show = (search = "") => {
  nav.start(search);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: {
              retry: false,
              retryDelay: 0,
              // As the app's client: a page under its screen reads fresh.
              staleTime: QUERY_STALE_MS,
            },
          },
        })
      }
    >
      <VaultAccessScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  stubMatchMedia();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  api.listOfVault.mockReset().mockResolvedValue(page<Machine>([]));
  vaultsApi.get.mockReset().mockResolvedValue(aVault({ canManage: true }));
  nav.reset();
});

describe("a vault's Access", () => {
  it("opens on Users, with the three tabs, and reads no machines", async () => {
    show();
    expect(
      await screen.findByRole("heading", { name: "Access", level: 1 }),
    ).toBeVisible();
    expect(
      (await screen.findAllByRole("tab")).map((tab) => tab.textContent),
    ).toEqual(["Users", "Machines", "Groups"]);
    expect(screen.getByRole("tab", { name: "Users" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("the users of v1")).toBeVisible();
    expect(api.listOfVault).not.toHaveBeenCalled();
  });

  it("moves to a tab in place, with the tab in the address", async () => {
    show();
    await userEvent.click(await screen.findByRole("tab", { name: "Machines" }));
    expect(nav.shallow.push).toHaveBeenCalledWith(
      "/o/o1/v/v1/access?tab=machines",
    );
    expect(nav.router.push).not.toHaveBeenCalled();
  });

  it("lists the vault's machines on the Machines tab, each a link to its page", async () => {
    api.listOfVault.mockResolvedValue(
      page([aMachine(), aMachine({ id: "mch2", name: "deploy-box" })]),
    );
    show("?tab=machines");
    expect(
      await screen.findByRole("link", { name: "ci-runner" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/access/machines/mch1");
    expect(screen.getByRole("link", { name: "deploy-box" })).toBeVisible();
    expect(api.listOfVault.mock.calls).toEqual([["v1", null]]);
  });

  it("offers New machine to whoever manages the vault, on the tabs' line and in the empty list", async () => {
    show("?tab=machines");
    expect(await screen.findByText("No machines yet")).toBeVisible();
    const buttons = screen.getAllByRole("button", { name: "New machine" });
    expect(buttons).toHaveLength(2);
    // The tab's own is beside the tabs, not in the tab's panel.
    const panel = screen.getByRole("tabpanel");
    expect(panel).not.toContainElement(buttons[0] ?? null);
    expect(panel).toContainElement(buttons[1] ?? null);
    expect(
      screen.getByRole("tablist").compareDocumentPosition(buttons[0]!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await userEvent.click(buttons[1] ?? document.body);
    expect(
      within(await screen.findByRole("dialog")).getByRole("heading", {
        name: "New machine",
      }),
    ).toBeVisible();
  });

  it("has no New machine for a person who cannot manage the vault", async () => {
    vaultsApi.get.mockResolvedValue(aVault({ canManage: false }));
    api.listOfVault.mockResolvedValue(page([aMachine({ canChange: false })]));
    show("?tab=machines");
    expect(
      await screen.findByRole("link", { name: "ci-runner" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "New machine" })).toBeNull();
  });

  it("reads an unknown tab as Users", async () => {
    show("?tab=identities");
    expect(await screen.findByRole("tab", { name: "Users" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("draws the page's own tab words while the vault loads", async () => {
    vaultsApi.get.mockReturnValue(new Promise<Vault>(() => {}));
    const { container } = show();
    expect(await screen.findByText("Loading access")).toBeInTheDocument();
    expect(container).toHaveTextContent("UsersMachinesGroups");
    expect(screen.queryByRole("tab")).toBeNull();
  });
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "Vault not found.",
    details: [],
    requestId: "req-7",
  });

describe("a vault's Access: first reads", () => {
  it("on Machines, asks for the machines' page beside the vault, once, before the vault answers", async () => {
    let answer: (vault: Vault) => void = () => {};
    vaultsApi.get.mockReturnValue(
      new Promise<Vault>((resolve) => {
        answer = resolve;
      }),
    );
    show("?tab=machines&cursor=c2");
    await waitFor(() => expect(api.listOfVault).toHaveBeenCalledTimes(1));
    answer(aVault({ canManage: true }));
    await screen.findByRole("heading", { level: 1, name: "Access" });
    expect(api.listOfVault).toHaveBeenCalledTimes(1);
  });

  it("is still Not found for a refused vault, and tries its early read once", async () => {
    vaultsApi.get.mockRejectedValue(refusal(404));
    api.listOfVault.mockRejectedValue(refusal(404));
    show("?tab=machines&cursor=c2");
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(api.listOfVault).toHaveBeenCalledTimes(1));
    // A refusal is not asked again.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(api.listOfVault).toHaveBeenCalledTimes(1);
  });

  it("asks for no machines beside the vault on the Users tab", async () => {
    vaultsApi.get.mockReturnValue(new Promise<Vault>(() => {}));
    show();
    expect(await screen.findByText("Loading access")).toBeInTheDocument();
    expect(api.listOfVault).not.toHaveBeenCalled();
  });
});
