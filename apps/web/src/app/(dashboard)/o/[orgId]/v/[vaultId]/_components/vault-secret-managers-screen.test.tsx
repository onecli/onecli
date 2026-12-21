// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { VaultSource } from "@/lib/api/v2-sources";
import type { Vault } from "@/lib/api/v2-vaults";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/o/o1/v/v1/secret-managers",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const sourcesApi = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<VaultSource>>>(),
}));
vi.mock("@/lib/api/v2-sources", () => sourcesApi);

const { VaultSecretManagersScreen } =
  await import("./vault-secret-managers-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { QUERY_STALE_MS } = await import("@/providers/query-provider");

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "Vault not found.",
    details: [],
    requestId: "req-7",
  });

const show = () =>
  render(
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
      <VaultSecretManagersScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );

beforeEach(() => {
  vaultsApi.get.mockReset();
  sourcesApi.list.mockReset().mockResolvedValue({ data: [], nextCursor: null });
});

describe("a vault's Secret managers: first reads", () => {
  it("asks for the vault's secret managers beside the vault, once, before the vault answers", async () => {
    let answer: (vault: Vault) => void = () => {};
    vaultsApi.get.mockReturnValue(
      new Promise<Vault>((resolve) => {
        answer = resolve;
      }),
    );
    show();
    await waitFor(() => expect(sourcesApi.list.mock.calls).toEqual([["v1"]]));
    answer(aVault());
    await screen.findByRole("heading", { level: 1, name: "Secret managers" });
    expect(sourcesApi.list).toHaveBeenCalledTimes(1);
  });

  it("is still Not found for a refused vault, and tries its early read once", async () => {
    vaultsApi.get.mockRejectedValue(refusal(404));
    sourcesApi.list.mockRejectedValue(refusal(404));
    show();
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(sourcesApi.list).toHaveBeenCalledTimes(1));
    // A refusal is not asked again.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sourcesApi.list).toHaveBeenCalledTimes(1);
  });
});
