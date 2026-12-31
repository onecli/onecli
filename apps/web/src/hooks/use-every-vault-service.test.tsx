// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import { SESSION_SERVICES_MAX } from "@/lib/api/v2-agent-sessions";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const api = vi.hoisted(() => ({
  list: vi.fn<
    (
      vaultId: string,
      options?: { cursor?: string | null },
    ) => Promise<V2Page<Service>>
  >(),
}));
vi.mock("@/lib/api/v2-services", () => api);

const { useEveryVaultService } = await import("./use-services");
const { V2ApiError } = await import("@/lib/api/v2-client");

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

/** `count` services, numbered from `from`. */
const services = (from: number, count: number): Service[] =>
  Array.from({ length: count }, (_, at) =>
    aService({ id: `svc${from + at}`, name: `Service ${from + at}` }),
  );

const read = async (vaultId = "v1") => {
  const { client, wrapper } = setup();
  const { result } = renderHook(() => useEveryVaultService(vaultId), {
    wrapper,
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  return { client, result };
};

afterEach(() => {
  api.list.mockReset();
});

describe("every service of a vault, for a picker", () => {
  it("reads page after page until the cursor ends, in order", async () => {
    api.list
      .mockResolvedValueOnce({ data: services(1, 50), nextCursor: "c2" })
      .mockResolvedValueOnce({ data: services(51, 50), nextCursor: "c3" })
      .mockResolvedValueOnce({ data: services(101, 1), nextCursor: null });
    const { client, result } = await read();
    expect(api.list.mock.calls).toEqual([
      // No organization named: the page's own.
      ["v1", { cursor: null }, undefined],
      ["v1", { cursor: "c2" }, undefined],
      ["v1", { cursor: "c3" }, undefined],
    ]);
    expect(result.current.data?.services.map((service) => service.id)).toEqual(
      services(1, 101).map((service) => service.id),
    );
    expect(result.current.data?.truncated).toBe(false);
    // Under the vault's lists, so a service write asks for it again.
    expect(
      client.getQueryState(queryKeys.v2.services.every("v1"))?.status,
    ).toBe("success");
    expect(queryKeys.v2.services.every("v1").slice(0, -1)).toEqual(
      queryKeys.v2.services.list("v1"),
    );
  });

  it("one page with no cursor is the whole vault", async () => {
    api.list.mockResolvedValueOnce({ data: services(1, 3), nextCursor: null });
    const { result } = await read();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(result.current.data).toEqual({
      services: services(1, 3),
      truncated: false,
    });
  });

  it("stops at the most one session can be given, and says the rest is not here", async () => {
    const half = SESSION_SERVICES_MAX / 2;
    // A vault with no end: every page names a next one.
    api.list.mockImplementation(async (_vaultId, cursor) => {
      const page = cursor ? Number(cursor) : 0;
      return {
        data: services(page * half + 1, half),
        nextCursor: String(page + 1),
      };
    });
    const { result } = await read();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(result.current.data?.services).toHaveLength(SESSION_SERVICES_MAX);
    expect(result.current.data?.truncated).toBe(true);
  });

  it("a last page that runs past the most is cut there, and says so", async () => {
    api.list
      .mockResolvedValueOnce({
        data: services(1, SESSION_SERVICES_MAX - 1),
        nextCursor: "c2",
      })
      .mockResolvedValueOnce({ data: services(900, 3), nextCursor: null });
    const { result } = await read();
    expect(result.current.data?.services).toHaveLength(SESSION_SERVICES_MAX);
    expect(result.current.data?.services.at(-1)?.id).toBe("svc900");
    expect(result.current.data?.truncated).toBe(true);
  });

  it("a vault that holds exactly the most is whole", async () => {
    api.list.mockResolvedValueOnce({
      data: services(1, SESSION_SERVICES_MAX),
      nextCursor: null,
    });
    const { result } = await read();
    expect(result.current.data?.services).toHaveLength(SESSION_SERVICES_MAX);
    expect(result.current.data?.truncated).toBe(false);
  });

  it("asks nothing while it is held back", () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useEveryVaultService("v1", false), {
      wrapper,
    });
    expect(result.current.fetchStatus).toBe("idle");
    expect(api.list).not.toHaveBeenCalled();
  });

  it("a page that is refused fails the whole read, and is not asked again", async () => {
    api.list
      .mockResolvedValueOnce({ data: services(1, 50), nextCursor: "c2" })
      .mockRejectedValueOnce(
        new V2ApiError({
          status: 404,
          code: null,
          message: "no",
          details: [],
          requestId: "req-1",
        }),
      );
    const { wrapper } = setup();
    const { result } = renderHook(() => useEveryVaultService("v1"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    // Half a vault is never shown as the vault.
    expect(result.current.data).toBeUndefined();
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});
