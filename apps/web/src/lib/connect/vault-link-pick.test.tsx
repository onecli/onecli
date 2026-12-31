// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Vault } from "@/lib/api/v2-vaults";
import { aVault } from "@/lib/screens/vaults/vault-fixtures";

// A connect link's pick of a vault. The vaults come a page at a time, the
// oldest first: a later page adds choices, never a new default.

const read = vi.hoisted((): { vaults: unknown } => ({ vaults: undefined }));
vi.mock("@/hooks/use-vault-pick", () => ({
  useVaultPick: () => read.vaults,
  useCatalogApps: () => ({ data: undefined }),
}));
vi.mock("@/hooks/use-me", () => ({
  useMe: () => ({
    isPending: false,
    data: {
      organizations: [{ id: "o1", name: "Acme" }],
      activeOrganizationId: "o1",
    },
  }),
}));
const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const { VaultLinkPick } = await import("./vault-link-pick");

/** What the vaults read holds once `vaults` are in, the first page first. */
const pagesOf = (vaults: Vault[], firstPageVaults: Vault[]) => ({
  isError: false,
  isPending: false,
  data: { vaults, firstPageVaults, pagesRead: 1 },
});

const ASK = {
  kind: "add_host",
  host: "api.example.com",
  session: null,
} as const;

afterEach(() => {
  cleanup();
  router.push.mockReset();
});

describe("a connect link's pick of a vault", () => {
  it("keeps the vault it shows when a later page brings one the person made", () => {
    const shared = aVault({ id: "v1", name: "Shared", createdByYou: false });
    const mine = aVault({ id: "v2", name: "Mine", createdByYou: true });
    read.vaults = pagesOf([shared], [shared]);
    const { rerender } = render(<VaultLinkPick ask={ASK} />);
    const field = screen.getByRole("combobox", { name: "Vault" });
    expect(field).toHaveTextContent("Shared");
    read.vaults = pagesOf([shared, mine], [shared]);
    rerender(<VaultLinkPick ask={ASK} />);
    expect(field).toHaveTextContent("Shared");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(router.push.mock.calls[0]?.[0]).toContain("/v/v1/");
  });

  it("leaves out the agent session of the link: it is of another vault", () => {
    const mine = aVault({ id: "v2", name: "Mine", createdByYou: true });
    read.vaults = pagesOf([mine], [mine]);
    render(<VaultLinkPick ask={{ ...ASK, session: "ag1" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(router.push).toHaveBeenCalledExactlyOnceWith(
      "/o/o1/v/v2/connect?add=api.example.com",
    );
  });

  it("starts on the vault the person made when the first page has it", () => {
    const shared = aVault({ id: "v1", name: "Shared", createdByYou: false });
    const mine = aVault({ id: "v2", name: "Mine", createdByYou: true });
    read.vaults = pagesOf([shared, mine], [shared, mine]);
    render(<VaultLinkPick ask={ASK} />);
    expect(screen.getByRole("combobox", { name: "Vault" })).toHaveTextContent(
      "Mine",
    );
  });
});
