// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrgRule } from "@/lib/api/v2-org-rules";

const rulesApi = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("@/lib/api/v2-org-rules", async (real) => ({
  ...(await real<typeof import("@/lib/api/v2-org-rules")>()),
  ...rulesApi,
}));

const gateway = vi.hoisted(() => ({ invalidateGatewayCache: vi.fn() }));
vi.mock("@/lib/api/cache", () => gateway);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { useCreateOrgRule, useDeleteOrgRule, useOrgRules, useUpdateOrgRule } =
  await import("./use-v2-org-rules");
const { orgRuleKeys: orgRuleKeysFor } = await import("@/lib/api/v2-org-rules");
const { queryKeysFor } = await import("@/lib/api/keys");
// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const orgRuleKeys = orgRuleKeysFor(queryKeysFor({}));
const { V2ApiError } = await import("@/lib/api/v2-client");

const RULE: OrgRule = {
  id: "r1",
  priority: 0,
  enabled: true,
  source: "custom",
  name: "No deletes",
  description: null,
  action: "block",
  rateLimit: null,
  rateLimitWindow: null,
  requireApproval: false,
  conditions: null,
  identities: [],
  targets: [],
  createdAt: "2026-11-27T00:00:00.000Z",
};

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, invalidate, wrapper };
};

afterEach(() => {
  vi.clearAllMocks();
});

describe("useOrgRules", () => {
  it("is loading, then holds the list under its own key", async () => {
    rulesApi.list.mockResolvedValue({ data: [RULE], nextCursor: null });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useOrgRules(), { wrapper });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.data).toEqual([RULE]);
    expect(client.getQueryData(orgRuleKeys.list())).toBeDefined();
  });

  it("does not ask again after a refusal", async () => {
    rulesApi.list.mockRejectedValue(
      new V2ApiError({
        status: 403,
        code: "forbidden",
        message: "No.",
        details: [],
        requestId: null,
      }),
    );
    const { wrapper } = setup();
    const { result } = renderHook(() => useOrgRules(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(rulesApi.list).toHaveBeenCalledTimes(1);
  });
});

describe("the rule writes", () => {
  const writes = [
    {
      name: "create",
      run: (r: ReturnType<typeof useAll>) =>
        r.create.mutateAsync({
          body: { name: "x", action: "block" },
          idempotencyKey: "k",
        }),
      api: rulesApi.create,
    },
    {
      name: "update",
      run: (r: ReturnType<typeof useAll>) =>
        r.update.mutateAsync({ id: "r1", body: { enabled: false } }),
      api: rulesApi.update,
    },
    {
      name: "delete",
      run: (r: ReturnType<typeof useAll>) => r.remove.mutateAsync("r1"),
      api: rulesApi.remove,
    },
  ];

  const useAll = () => ({
    create: useCreateOrgRule(),
    update: useUpdateOrgRule(),
    remove: useDeleteOrgRule(),
  });

  it.each(writes)(
    "$name sweeps the rules and leaves the flush to the API",
    async ({ run, api }) => {
      api.mockResolvedValue(RULE);
      const { invalidate, wrapper } = setup();
      const { result } = renderHook(useAll, { wrapper });
      await act(async () => {
        await run(result.current);
      });
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: orgRuleKeys.root(),
      });
      expect(gateway.invalidateGatewayCache).not.toHaveBeenCalled();
    },
  );

  it.each(writes)("$name refused: nothing is swept", async ({ run, api }) => {
    api.mockRejectedValue(new Error("down"));
    const { invalidate, wrapper } = setup();
    const { result } = renderHook(useAll, { wrapper });
    await act(async () => {
      await run(result.current).catch(() => undefined);
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(gateway.invalidateGatewayCache).not.toHaveBeenCalled();
  });

  it("sends the create with the key it was given", async () => {
    rulesApi.create.mockResolvedValue(RULE);
    const { wrapper } = setup();
    const { result } = renderHook(useAll, { wrapper });
    const body = { name: "x", action: "block" as const };
    await act(() =>
      result.current.create.mutateAsync({ body, idempotencyKey: "k-7" }),
    );
    expect(rulesApi.create).toHaveBeenCalledWith(body, "k-7");
  });
});
