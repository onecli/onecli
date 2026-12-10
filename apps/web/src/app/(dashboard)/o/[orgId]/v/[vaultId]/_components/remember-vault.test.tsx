// @vitest-environment jsdom
import { render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";
import { lastVaultKey } from "@/lib/last-vault";

/**
 * What this browser remembers as the vault last opened. Only a vault the
 * API answers for: a remembered id is what the sidebar links to.
 */

const getVault = vi.hoisted(() => vi.fn<(id: string) => Promise<Vault>>());
vi.mock("@/lib/api/v2-vaults", () => ({ get: getVault }));

const { RememberVault } = await import("./remember-vault");

const show = (vaultId: string) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RememberVault orgId="o1" vaultId={vaultId} />
    </QueryClientProvider>,
  );

const KEY = lastVaultKey("o1");

// With braces: a function a hook returns is run as its teardown.
beforeEach(() => {
  getVault.mockReset();
});
afterEach(() => window.localStorage.clear());

describe("RememberVault", () => {
  it("remembers a vault once the API answers for it", async () => {
    getVault.mockResolvedValue({ id: "v1" } as Vault);
    show("v1");
    await waitFor(() => expect(window.localStorage.getItem(KEY)).toBe("v1"));
  });

  it.each([403, 404])(
    "does not remember a vault the API answers %i for, and forgets it",
    async (status) => {
      window.localStorage.setItem(KEY, "gone");
      getVault.mockRejectedValue(
        new V2ApiError({
          status,
          code: null,
          message: "no",
          details: [],
          requestId: null,
        }),
      );
      show("gone");
      await waitFor(() => expect(window.localStorage.getItem(KEY)).toBeNull());
    },
  );

  it("leaves another vault's memory alone when this one is refused", async () => {
    window.localStorage.setItem(KEY, "v1");
    getVault.mockRejectedValue(
      new V2ApiError({
        status: 404,
        code: null,
        message: "no",
        details: [],
        requestId: null,
      }),
    );
    show("gone");
    await waitFor(() => expect(getVault).toHaveBeenCalled());
    expect(window.localStorage.getItem(KEY)).toBe("v1");
  });
});
