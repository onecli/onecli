// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { ActivityFilters, ActivityRow } from "@/lib/api/v2-activity";
import type { V2Page } from "@/lib/api/v2-client";
import type { Usage, UsageDays, UsageFilters } from "@/lib/api/v2-usage";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

const activityApi = vi.hoisted(() => ({
  list: vi.fn<
    (f: ActivityFilters, cursor: string | null) => Promise<V2Page<ActivityRow>>
  >(),
}));
vi.mock("@/lib/api/v2-activity", () => activityApi);

const usageApi = vi.hoisted(() => ({
  summary: vi.fn<(days: UsageDays, f: UsageFilters) => Promise<Usage>>(),
  vaultNames: vi.fn(),
  agentNames: vi.fn(),
}));
vi.mock("@/lib/api/v2-usage", () => usageApi);

const { ACTIVITY_STALE_MS, useActivity, useUsage } =
  await import("./use-v2-activity");

const row = (id: string, vaultId: string): ActivityRow => ({
  id,
  createdAt: "2026-11-26T10:00:00.000Z",
  vaultId,
  agentId: "a1",
  agentName: "Bot",
  method: "GET",
  host: "api.github.com",
  path: "/user",
  provider: "github",
  status: 200,
  latencyMs: 12,
  result: "allowed",
  itemIds: [],
  items: [],
});

const USAGE: Usage = {
  days: 30,
  total: 0,
  byDay: [],
  byVault: [],
  byAgent: [],
  byResult: [],
  byItem: [],
  extra: {},
};

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

afterEach(() => {
  vi.clearAllMocks();
});

describe("useActivity", () => {
  it("drops empty filters, so no filter and an empty one share a key", async () => {
    activityApi.list.mockResolvedValue({ data: [], nextCursor: null });
    const { client, wrapper } = setup();
    const { result } = renderHook(
      () => useActivity({ vault: "", agent: null, result: null }, null),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(activityApi.list).toHaveBeenCalledWith({}, null);
    expect(
      client.getQueryData(queryKeys.v2.activity.list({}, null)),
    ).toBeDefined();
  });

  it("is fresh for 30 s, and no write invalidates it", async () => {
    activityApi.list.mockResolvedValue({ data: [], nextCursor: null });
    const { client, wrapper } = setup();
    renderHook(() => useActivity({}, null), { wrapper });
    await waitFor(() => expect(activityApi.list).toHaveBeenCalledTimes(1));
    const query = client
      .getQueryCache()
      .find({ queryKey: queryKeys.v2.activity.list({}, null) });
    expect(ACTIVITY_STALE_MS).toBe(30_000);
    expect(query?.isStaleByTime(ACTIVITY_STALE_MS)).toBe(false);
  });

  it("keeps the same vault's last page while the next loads, never another vault's", async () => {
    activityApi.list.mockImplementation(async (filters, cursor) => ({
      data: [row(`${filters.vault}-${cursor ?? "first"}`, filters.vault ?? "")],
      nextCursor: "c2",
    }));
    const { wrapper } = setup();
    let release: () => void = () => undefined;
    const first: { vault: string; cursor: string | null } = {
      vault: "v1",
      cursor: null,
    };
    const { result, rerender } = renderHook(
      ({ vault, cursor }: { vault: string; cursor: string | null }) =>
        useActivity({ vault }, cursor),
      { wrapper, initialProps: first },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    activityApi.list.mockImplementationOnce(
      (filters, cursor) =>
        new Promise((done) => {
          release = () =>
            done({
              data: [row(`${filters.vault}-${cursor}`, filters.vault ?? "")],
              nextCursor: null,
            });
        }),
    );
    rerender({ vault: "v1", cursor: "c2" });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data?.data[0]?.id).toBe("v1-first");
    release();
    await waitFor(() => expect(result.current.data?.data[0]?.id).toBe("v1-c2"));

    activityApi.list.mockImplementationOnce(() => new Promise(() => undefined));
    rerender({ vault: "v2", cursor: null });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPending).toBe(true);
  });
});

describe("useUsage", () => {
  it("asks for the span with only the filters set, 30 s fresh", async () => {
    usageApi.summary.mockResolvedValue(USAGE);
    const { client, wrapper } = setup();
    const { result } = renderHook(
      () => useUsage(4, { vault: "v1", agent: "" }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(usageApi.summary).toHaveBeenCalledWith(4, { vault: "v1" });
    const query = client
      .getQueryCache()
      .find({ queryKey: queryKeys.v2.usage.summary(4, { vault: "v1" }) });
    expect(query?.isStaleByTime(ACTIVITY_STALE_MS)).toBe(false);
  });
});
