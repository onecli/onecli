// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { V2ApiError, type V2Page } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";
import { aVault } from "@/lib/screens/vaults/vault-fixtures";

// The vaults of a pick (the claim page, a connect link's pick): the first
// page shows at once, and the rest follow to the last page.

const api = vi.hoisted(() => ({
  vaultsPage:
    vi.fn<(org: string, cursor: string | null) => Promise<V2Page<Vault>>>(),
}));
vi.mock("@/lib/api/v2-vault-pick", () => ({
  vaultsPage: api.vaultsPage,
  services: vi.fn(),
  apps: vi.fn(),
}));

const { useVaultPick } = await import("./use-vault-pick");

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);

/** A page of `size` vaults from `start`, with the next page's cursor. */
const page = (
  start: number,
  size: number,
  next: string | null,
): V2Page<Vault> => ({
  data: Array.from({ length: size }, (_, n) =>
    aVault({ id: `v${String(start + n)}` }),
  ),
  nextCursor: next,
});

/** A promise and the hand that settles it, to hold a page back. */
const held = <T,>() => {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

afterEach(() => api.vaultsPage.mockReset());

describe("useVaultPick", () => {
  it("shows the first page before the next one comes back", async () => {
    const second = held<V2Page<Vault>>();
    api.vaultsPage
      .mockResolvedValueOnce(page(0, 2, "c1"))
      .mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useVaultPick("org-1"), { wrapper });
    await waitFor(() =>
      expect(result.current.data?.vaults.map((v) => v.id)).toEqual([
        "v0",
        "v1",
      ]),
    );
    expect(result.current.isSuccess).toBe(true);
    await waitFor(() => expect(api.vaultsPage).toHaveBeenCalledTimes(2));
    expect(api.vaultsPage).toHaveBeenLastCalledWith("org-1", "c1");
    second.release(page(2, 1, null));
    await waitFor(() => expect(result.current.data?.vaults).toHaveLength(3));
  });

  // The list answers the oldest first: the reading goes on to the last
  // page, so the newest vault is always reached. Pages come back at once
  // here, faster than a render, and one holds no vault: each still asks
  // for the next.
  it("reads on to the last page", async () => {
    const sizes = [2, 2, 0, 2, 2, 2];
    sizes.forEach((size, n) => {
      api.vaultsPage.mockResolvedValueOnce(
        page(n * 2, size, n < sizes.length - 1 ? `c${String(n + 1)}` : null),
      );
    });
    const { result } = renderHook(() => useVaultPick("org-1"), { wrapper });
    await waitFor(() => expect(result.current.data?.vaults).toHaveLength(10));
    expect(result.current.data?.vaults.at(-1)?.id).toBe("v11");
    expect(result.current.hasNextPage).toBe(false);
    expect(api.vaultsPage).toHaveBeenCalledTimes(sizes.length);
  });

  it("stops at a page that is refused, and says so", async () => {
    api.vaultsPage
      .mockResolvedValueOnce(page(0, 1, "c1"))
      .mockRejectedValueOnce(
        new V2ApiError({
          status: 403,
          code: "forbidden",
          message: "No.",
          details: [],
          requestId: null,
        }),
      );
    const { result } = renderHook(() => useVaultPick("org-1"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.vaultsPage).toHaveBeenCalledTimes(2);
  });

  it("reads nothing with no organization", () => {
    const { result } = renderHook(() => useVaultPick(undefined), { wrapper });
    expect(result.current.fetchStatus).toBe("idle");
    expect(api.vaultsPage).not.toHaveBeenCalled();
  });
});
