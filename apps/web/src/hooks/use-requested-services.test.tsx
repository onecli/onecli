// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestedService } from "@/lib/api/v2-requested-services";

const api = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<RequestedService[]>>(),
  clear: vi.fn<(vaultId: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-requested-services", () => api);

const { useClearRequestedServices, useRequestedServices } =
  await import("./use-requested-services");
const { V2ApiError } = await import("@/lib/api/v2-client");

const ASKED: RequestedService[] = [
  { name: "github", kind: "app", requestedAt: "2026-12-15T10:00:00.000Z" },
];

const setup = () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

afterEach(() => {
  api.list.mockReset();
  api.clear.mockReset();
});

describe("what agents asked for on a vault", () => {
  it("reads the vault's list", async () => {
    api.list.mockResolvedValue(ASKED);
    const { wrapper } = setup();
    const { result } = renderHook(() => useRequestedServices("v1"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.data).toEqual(ASKED));
    expect(api.list.mock.calls).toEqual([["v1"]]);
  });

  // A server that takes no agent sign-ups, or an older one.
  it.each([404, 500])(
    "asks once when the API answers %i: the page waits for it",
    async (status) => {
      api.list.mockRejectedValue(
        new V2ApiError({
          status,
          code: null,
          message: "no",
          details: [],
          requestId: null,
        }),
      );
      const { wrapper } = setup();
      const { result } = renderHook(() => useRequestedServices("v1"), {
        wrapper,
      });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(api.list).toHaveBeenCalledTimes(1);
    },
  );

  it("is asked again when a service is added to a vault", async () => {
    api.list.mockResolvedValue(ASKED);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useRequestedServices("v1"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.data).toEqual(ASKED));
    api.list.mockResolvedValue([]);
    // What every service write refreshes: the vaults' service lists.
    await act(() =>
      client.invalidateQueries({
        queryKey: ["v2", "default", "services", "list"],
      }),
    );
    await waitFor(() => expect(result.current.data).toEqual([]));
  });

  it("Not now empties the list, with no second read", async () => {
    api.list.mockResolvedValue(ASKED);
    api.clear.mockResolvedValue();
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({
        asked: useRequestedServices("v1"),
        clear: useClearRequestedServices("v1"),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.asked.data).toEqual(ASKED));
    await act(() => result.current.clear.mutateAsync());
    expect(api.clear.mock.calls).toEqual([["v1"]]);
    await waitFor(() => expect(result.current.asked.data).toEqual([]));
    expect(api.list).toHaveBeenCalledTimes(1);
  });
});
