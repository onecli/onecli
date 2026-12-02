// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  V2Approval,
  V2ApprovalDecision,
  V2ApprovalList,
} from "@/lib/api/v2-approvals";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const api = vi.hoisted(() => ({
  list: vi.fn<(vault: string | null) => Promise<V2ApprovalList>>(),
  decide: vi.fn<
    (
      a: Pick<V2Approval, "id" | "vaultId">,
      d: V2ApprovalDecision,
    ) => Promise<{
      id: string;
      vaultId: string;
      status: "approved" | "denied";
    }>
  >(),
}));
vi.mock("@/lib/api/v2-approvals", () => api);

const { WaitingBox, waitingTitle } = await import("./waiting-box");
const { queryKeysFor } = await import("@/lib/api/keys");
// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});
const { V2ApiError } = await import("@/lib/api/v2-client");

const approval = (n: number, over: Partial<V2Approval> = {}): V2Approval => ({
  id: `ap${n}`,
  vaultId: "v1",
  agentId: `agent_${n}_0123456`,
  agentName: `Agent ${n}`,
  app: "stripe",
  itemId: "i1",
  tool: null,
  request: {
    method: "POST",
    host: "api.stripe.com",
    path: "/v1/refunds",
    action: "Refund a test charge",
    details: [],
  },
  createdAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  expiresAt: null,
  status: "pending",
  ...over,
});

const listOf = (data: V2Approval[]): V2ApprovalList => ({
  data,
  nextCursor: null,
  truncated: false,
});

const show = (vault: string | null = null, agent: string | null = null) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const spy = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <WaitingBox vault={vault} agent={agent} />
    </QueryClientProvider>,
  );
  return { spy };
};

afterEach(() => {
  vi.clearAllMocks();
});

describe("the requests waiting on you", () => {
  it("words its title by count", () => {
    expect(waitingTitle(1)).toBe("1 request waiting on you");
    expect(waitingTitle(3)).toBe("3 requests waiting on you");
  });

  it("lists who asked, what for, the request and how long it waited", async () => {
    api.list.mockResolvedValue(listOf([approval(1)]));
    show();
    const box = await screen.findByRole("region", {
      name: "Requests waiting on you",
    });
    expect(within(box).getByText("1 request waiting on you")).toBeVisible();
    expect(within(box).getByText("Agent 1")).toBeVisible();
    expect(within(box).getByText("agent_1_…")).toBeVisible();
    expect(within(box).getByText("Refund a test charge")).toBeVisible();
    expect(
      within(box).getByTitle("POST api.stripe.com/v1/refunds"),
    ).toBeVisible();
    expect(within(box).getByText("4 min")).toBeVisible();
    expect(api.list).toHaveBeenCalledWith(null);
  });

  it("is not drawn when nothing waits (control: one waiting is drawn)", async () => {
    api.list.mockResolvedValue(listOf([]));
    show();
    await waitFor(() => expect(api.list).toHaveBeenCalled());
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("asks for the page's vault, and keeps only the page's agent", async () => {
    api.list.mockResolvedValue(
      listOf([
        approval(1, { agentId: "a1" }),
        approval(2, { agentId: "a2", agentName: "Other" }),
      ]),
    );
    show("v1", "a1");
    expect(await screen.findByText("Agent 1")).toBeVisible();
    expect(screen.queryByText("Other")).toBeNull();
    expect(api.list).toHaveBeenCalledWith("v1");
  });

  it("Approve and Deny answer on the request's vault, and refresh the box and the bell", async () => {
    api.list.mockResolvedValue(listOf([approval(1)]));
    api.decide.mockResolvedValue({
      id: "ap1",
      vaultId: "v1",
      status: "approved",
    });
    const { spy } = show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Approve" }),
    );
    await waitFor(() =>
      expect(api.decide).toHaveBeenCalledWith(
        expect.objectContaining({ id: "ap1", vaultId: "v1" }),
        "approve",
      ),
    );
    await waitFor(() => {
      const keys = spy.mock.calls.map(([filters]) => filters?.queryKey);
      expect(keys).toContainEqual(queryKeys.v2.approvals.root());
      expect(keys).toContainEqual(queryKeys.approvals.all());
    });
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(api.decide).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: "ap1" }),
        "deny",
      ),
    );
  });

  it("a failed answer still refreshes both lists, so they cannot disagree", async () => {
    api.list.mockResolvedValue(listOf([approval(1)]));
    api.decide.mockRejectedValue(
      new V2ApiError({
        status: 410,
        code: null,
        message: "Gone.",
        details: [],
        requestId: "req-1",
      }),
    );
    const { spy } = show();
    await userEvent.click(await screen.findByRole("button", { name: "Deny" }));
    await waitFor(() => {
      const keys = spy.mock.calls.map(([filters]) => filters?.queryKey);
      expect(keys).toContainEqual(queryKeys.v2.approvals.root());
      expect(keys).toContainEqual(queryKeys.approvals.all());
    });
  });

  it("says when it could not look, with Try again", async () => {
    api.list.mockRejectedValue(
      new V2ApiError({
        status: 403,
        code: null,
        message: "No.",
        details: [],
        requestId: "req-2",
      }),
    );
    show();
    expect(
      await screen.findByText("Could not check for requests waiting on you."),
    ).toBeVisible();
    api.list.mockResolvedValue(listOf([approval(1)]));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Agent 1")).toBeVisible();
  });
});
