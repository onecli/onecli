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

const servicesApi = vi.hoisted(() => ({
  permissions: vi.fn<(serviceId: string) => Promise<unknown>>(),
}));
vi.mock("@/lib/api/v2-services", () => servicesApi);

// Who may always allow: an admin or the owner. True unless a case says not.
const role = vi.hoisted(() => ({ useCanAlwaysAllow: vi.fn(() => true) }));
vi.mock("./use-can-always-allow", () => role);

const { WaitingBox } = await import("./waiting-box");
const { waitingTitle } = await import("./activity-words");
const { queryKeysFor } = await import("@/lib/api/keys");
// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const approval = (n: number, over: Partial<V2Approval> = {}): V2Approval => ({
  id: `ap${n}`,
  vaultId: "v1",
  sessionId: `agent_${n}_0123456`,
  sessionName: `Agent ${n}`,
  app: "stripe",
  serviceId: "svc1",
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

const show = (vault: string | null = null, session: string | null = null) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const spy = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <WaitingBox vault={vault} session={session} />
    </QueryClientProvider>,
  );
  return { spy };
};

afterEach(() => {
  vi.clearAllMocks();
  role.useCanAlwaysAllow.mockReturnValue(true);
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

  it("asks for the page's vault, and keeps only the page's session", async () => {
    api.list.mockResolvedValue(
      listOf([
        approval(1, { sessionId: "a1" }),
        approval(2, { sessionId: "a2", sessionName: "Other" }),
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
    });
  });

  describe("Always allow", () => {
    const SEND = {
      tool: "gmail_send",
      name: "Send message",
      description: "Sends an email.",
      class: "write",
      level: "ask",
    };

    const refusal = (status: number) =>
      new V2ApiError({
        status,
        code: null,
        message: "No.",
        details: [],
        requestId: "req-9",
      });

    it("is not offered for a request that names no tool", async () => {
      api.list.mockResolvedValue(listOf([approval(1)]));
      show();
      await screen.findByRole("button", { name: "Approve" });
      expect(screen.queryByRole("button", { name: /Always allow/ })).toBeNull();
      // Nothing to name, so the service's permissions are not read.
      expect(servicesApi.permissions).not.toHaveBeenCalled();
    });

    it("is not drawn for a member, and the service's permissions are not read", async () => {
      role.useCanAlwaysAllow.mockReturnValue(false);
      api.list.mockResolvedValue(
        listOf([approval(1, { app: "gmail", tool: "gmail_send" })]),
      );
      show();
      await screen.findByRole("button", { name: "Approve" });
      expect(screen.queryByRole("button", { name: /Always allow/ })).toBeNull();
      expect(servicesApi.permissions).not.toHaveBeenCalled();
    });

    it("is offered by the tool's name when the request names its tool", async () => {
      servicesApi.permissions.mockResolvedValue({
        service: "ask",
        tools: [SEND],
      });
      api.list.mockResolvedValue(
        listOf([approval(1, { app: "gmail", tool: "gmail_send" })]),
      );
      show();
      expect(
        await screen.findByRole("button", {
          name: "Always allow Send message",
        }),
      ).toBeVisible();
      expect(servicesApi.permissions).toHaveBeenCalledWith("svc1");
    });

    it("is drawn once: no button while the tool's name is read, then the named one", async () => {
      let answer: (value: unknown) => void = () => undefined;
      servicesApi.permissions.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      api.list.mockResolvedValue(listOf([approval(1, { tool: "gmail_send" })]));
      show();
      // The other two answers do not wait for it.
      await screen.findByRole("button", { name: "Approve" });
      expect(
        screen.getByRole("status", { name: "Loading the third answer" }),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: /Always allow/ })).toBeNull();
      answer({ service: "ask", tools: [SEND] });
      expect(
        await screen.findByRole("button", {
          name: "Always allow Send message",
        }),
      ).toBeVisible();
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("keeps plain words when the tool's name cannot be read", async () => {
      servicesApi.permissions.mockRejectedValue(refusal(404));
      api.list.mockResolvedValue(listOf([approval(1, { tool: "gmail_send" })]));
      show();
      expect(
        await screen.findByRole("button", { name: "Always allow this tool" }),
      ).toBeVisible();
    });

    it("answers always_allow on the request's vault, and reads the permissions and services again", async () => {
      servicesApi.permissions.mockResolvedValue({
        service: "ask",
        tools: [SEND],
      });
      api.list.mockResolvedValue(listOf([approval(1, { tool: "gmail_send" })]));
      api.decide.mockResolvedValue({
        id: "ap1",
        vaultId: "v1",
        status: "approved",
      });
      const { spy } = show();
      await userEvent.click(
        await screen.findByRole("button", {
          name: "Always allow Send message",
        }),
      );
      await waitFor(() =>
        expect(api.decide).toHaveBeenCalledWith(
          expect.objectContaining({ id: "ap1", vaultId: "v1" }),
          "always_allow",
        ),
      );
      await waitFor(() => {
        const keys = spy.mock.calls.map(([filters]) => filters?.queryKey);
        expect(keys).toContainEqual(queryKeys.v2.approvals.root());
        expect(keys).toContainEqual(queryKeys.v2.permissions.root());
        expect(keys).toContainEqual(queryKeys.v2.services.root());
      });
      expect(toast.success).toHaveBeenCalledWith(
        "Approved. This tool is now always allowed.",
      );
    });

    it("a plain Approve does not read the permissions again", async () => {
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
      await waitFor(() => expect(api.decide).toHaveBeenCalled());
      await waitFor(() =>
        expect(
          spy.mock.calls.map(([filters]) => filters?.queryKey),
        ).toContainEqual(queryKeys.v2.approvals.root()),
      );
      expect(
        spy.mock.calls.map(([filters]) => filters?.queryKey),
      ).not.toContainEqual(queryKeys.v2.permissions.root());
    });

    it.each([
      [
        403,
        "Only an admin or the owner can always allow. Approve it once instead.",
      ],
      [
        422,
        "Always allow is not offered for this request any more. Approve it once instead.",
      ],
    ])(
      "says why on a %i, and that Approve still works",
      async (status, words) => {
        servicesApi.permissions.mockResolvedValue({
          service: "ask",
          tools: [SEND],
        });
        api.list.mockResolvedValue(
          listOf([approval(1, { tool: "gmail_send" })]),
        );
        api.decide.mockRejectedValue(refusal(status));
        show();
        await userEvent.click(
          await screen.findByRole("button", {
            name: "Always allow Send message",
          }),
        );
        await waitFor(() =>
          expect(toast.error).toHaveBeenCalledWith(words, {
            description: "Request id req-9",
          }),
        );
        // The row is still there to approve once.
        expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
      },
    );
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
