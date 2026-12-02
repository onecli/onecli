// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

const api = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<App>>>(),
}));
vi.mock("@/lib/api/v2-apps", () => api);

const { appById, useApps } = await import("./use-apps");
const { V2ApiError } = await import("@/lib/api/v2-client");

const app = (id: string, name: string): App => ({
  id,
  name,
  description: "An app.",
  icon: `/icons/${id}.svg`,
  darkIcon: null,
  connection: "oauth",
  database: false,
  setup: "ready",
  available: true,
});
const GITHUB = app("github", "GitHub");
const POSTGRES = app("postgres", "PostgreSQL");

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: "req-1",
  });

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

afterEach(() => {
  api.list.mockReset();
});

describe("the apps that can be connected", () => {
  it("is the list's rows, under a key that holds the organization", async () => {
    api.list.mockResolvedValue({ data: [GITHUB, POSTGRES], nextCursor: null });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useApps(), { wrapper });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([GITHUB, POSTGRES]);
    expect(api.list).toHaveBeenCalledTimes(1);
    const key = queryKeys.v2.apps.list();
    expect(client.getQueryData(key)).toEqual([GITHUB, POSTGRES]);
    // One organization's "needs setup" is never another's.
    expect(key.slice(0, queryKeys.v2.root().length)).toEqual(
      queryKeys.v2.root(),
    );
  });

  it("does not ask while it is not enabled", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useApps({ enabled: false }), {
      wrapper,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.list).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe("idle");
  });

  it("a refusal is not asked for again, and a server error is, once", async () => {
    api.list.mockRejectedValue(refusal(401));
    const first = setup();
    const refused = renderHook(() => useApps(), { wrapper: first.wrapper });
    await waitFor(() => expect(refused.result.current.isError).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(1);

    api.list.mockReset();
    api.list.mockRejectedValue(refusal(500));
    const second = setup();
    const failed = renderHook(() => useApps(), { wrapper: second.wrapper });
    await waitFor(() => expect(failed.result.current.isError).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it("finds one app by its id, or nothing", () => {
    expect(appById([GITHUB, POSTGRES], "postgres")).toEqual(POSTGRES);
    expect(appById([GITHUB, POSTGRES], "stripe")).toBeNull();
    expect(appById([GITHUB], null)).toBeNull();
    expect(appById(undefined, "github")).toBeNull();
  });
});
