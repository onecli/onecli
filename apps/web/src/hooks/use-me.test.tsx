// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/api/me";
import { queryKeysFor } from "@/lib/api/keys";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

const getMe = vi.hoisted(() => vi.fn<() => Promise<Me>>());
vi.mock("@/lib/api/me", () => ({ get: getMe }));

const { useMe } = await import("./use-me");
const { V2ApiError } = await import("@/lib/api/v2-client");

const ME: Me = {
  user: {
    id: "u1",
    email: "a@example.com",
    name: "A",
    signsInWithEmail: false,
  },
  organizations: [
    { id: "o1", name: "One", slug: "one", role: "owner", logoUrl: null },
  ],
  activeOrganizationId: "o1",
};

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, ...renderHook(() => useMe(), { wrapper }) };
};

afterEach(() => {
  getMe.mockReset();
});

describe("useMe", () => {
  it("is pending until the answer lands", () => {
    getMe.mockReturnValue(new Promise(() => {}));
    const { result } = setup();
    expect(result.current.isPending).toBe(true);
    expect(result.current.data).toBeUndefined();
  });

  it("answers the data under the v2 me key", async () => {
    getMe.mockResolvedValue(ME);
    const { result, client } = setup();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(ME);
    expect(client.getQueryData(queryKeys.me())).toEqual(ME);
    expect(getMe).toHaveBeenCalledTimes(1);
  });

  it("surfaces a refusal as the error", async () => {
    const refusal = new V2ApiError({
      status: 403,
      code: "forbidden",
      message: "No.",
      details: [],
      requestId: "r1",
    });
    getMe.mockRejectedValue(refusal);
    const { result } = setup();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBe(refusal);
    expect(result.current.data).toBeUndefined();
  });
});
