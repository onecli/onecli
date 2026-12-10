// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Vault } from "@/lib/api/v2-vaults";

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);
// The log has its own tests: here, only that the page gives it its vault
// and asks for the waiting requests above it.
vi.mock("@/lib/screens/activity/activity-log", () => ({
  ActivityLog: (props: {
    orgId: string;
    vaultId?: string;
    waiting?: boolean;
  }) => (
    <p>
      log of {props.vaultId} in {props.orgId}
      {props.waiting ? ", with what waits" : ""}
    </p>
  ),
}));

const { VaultActivityScreen } = await import("./vault-activity-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

const VAULT: Vault = aVault({
  sessionCount: 2,
  serviceCount: 3,
});

const show = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <VaultActivityScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );

beforeEach(() => {
  vaultsApi.get.mockReset();
});

describe("a vault's Activity", () => {
  it("shows a skeleton, then the page's title and this vault's log", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show();
    expect(screen.getByText("Loading activity")).toBeInTheDocument();
    // The title is the skeleton's too: the page is in once the log is.
    expect(
      await screen.findByText("log of v1 in o1, with what waits"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Activity" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Loading activity")).toBeNull();
  });

  it.each([404, 403])(
    "is Not found for a %i, and draws no log",
    async (status) => {
      vaultsApi.get.mockRejectedValue(
        new V2ApiError({
          status,
          code: null,
          message: "Vault not found.",
          details: [],
          requestId: "req-7",
        }),
      );
      show();
      expect(
        await screen.findByRole("heading", { name: "Not found" }),
      ).toBeInTheDocument();
      expect(screen.queryByText(/log of v1/)).toBeNull();
    },
  );
});
