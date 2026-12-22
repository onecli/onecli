// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

// The identity pickers' people read on /v2: the answers reach the pickers in
// the row shape they read, and a plain member's picker stays empty. The groups
// read is tested beside the private pickers.

const v2 = vi.hoisted(() => ({ v2Page: vi.fn() }));
vi.mock("@/lib/api/v2-client", () => ({ v2Page: v2.v2Page }));

const { useOrgMembersList } = await import("./use-org-members");

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
  >
    {children}
  </QueryClientProvider>
);

class Forbidden extends Error {
  readonly status = 403;
}

beforeEach(() => vi.clearAllMocks());

describe("useOrgMembersList on /v2/members", () => {
  it("maps every page to the picker's row", async () => {
    v2.v2Page
      .mockResolvedValueOnce({
        data: [
          {
            id: "u1",
            email: "a@x.io",
            name: "A",
            role: "admin",
            status: "active",
            roleManaged: false,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        nextCursor: "c2",
      })
      .mockResolvedValueOnce({
        data: [
          {
            id: "u2",
            email: "b@x.io",
            name: null,
            role: "member",
            status: "suspended",
            roleManaged: true,
            createdAt: "2026-02-01T00:00:00.000Z",
          },
        ],
        nextCursor: null,
      });
    const { result } = renderHook(() => useOrgMembersList(true), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(v2.v2Page).toHaveBeenNthCalledWith(1, "/members", {
      limit: "100",
      cursor: undefined,
      status: undefined,
    });
    expect(v2.v2Page).toHaveBeenNthCalledWith(2, "/members", {
      limit: "100",
      cursor: "c2",
      status: undefined,
    });
    expect(result.current.data).toEqual([
      {
        userId: "u1",
        email: "a@x.io",
        name: "A",
        role: "admin",
        status: "active",
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        userId: "u2",
        email: "b@x.io",
        name: null,
        role: "member",
        status: "suspended",
        joinedAt: "2026-02-01T00:00:00.000Z",
      },
    ]);
  });

  it("a plain member (403) gets no people, and the read is not retried", async () => {
    v2.v2Page.mockRejectedValue(new Forbidden("forbidden"));
    const { result } = renderHook(() => useOrgMembersList(true), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
    expect(v2.v2Page).toHaveBeenCalledTimes(1);
  });
});
