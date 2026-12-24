// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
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
const { APPROVED, COULD_NOT_REACH, SENDING_NOW } =
  await import("./approval-standing");
const { toast } = await import("sonner");

const approval = (n: number, over: Partial<V2Approval> = {}): V2Approval => ({
  id: `ap${n}`,
  vaultId: "v1",
  sessionId: `agent_${n}_0123456`,
  sessionName: `Agent ${n}`,
  app: "stripe",
  serviceId: "svc1",
  tool: null,
  command: null,
  commandOnly: false,
  commandReadsOnly: false,
  request: {
    method: "POST",
    host: "api.stripe.com",
    path: "/v1/refunds",
    action: "Refund a test charge",
    details: [],
  },
  createdAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  expiresAt: null,
  kept: true,
  state: "waiting",
  sendFailure: null,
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
  return {
    spy,
    /** Reads what waits again, as a change notice does. */
    readAgain: () => act(() => client.invalidateQueries()),
  };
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

  describe("while the pointer is on the list", () => {
    const asked = () =>
      screen.getAllByRole("listitem").map((row) => row.textContent);
    const pointAtApprove = async () => {
      const user = userEvent.setup();
      await user.hover(await screen.findByRole("button", { name: "Approve" }));
      return user;
    };

    it("a new request comes last, so Approve stays the one pointed at", async () => {
      api.list.mockResolvedValue(listOf([approval(1)]));
      const { readAgain } = show();
      const user = await pointAtApprove();
      api.list.mockResolvedValue(listOf([approval(2), approval(1)]));
      await readAgain();
      expect(
        await screen.findByText("2 requests waiting on you"),
      ).toBeVisible();
      expect(asked()).toEqual([
        expect.stringContaining("Agent 1"),
        expect.stringContaining("Agent 2"),
      ]);

      // Newest first again once the pointer is away.
      await user.unhover(
        screen.getAllByRole("button", { name: "Approve" })[0]!,
      );
      expect(asked()).toEqual([
        expect.stringContaining("Agent 2"),
        expect.stringContaining("Agent 1"),
      ]);
    });

    it("a request answered elsewhere keeps its place, and takes no press", async () => {
      api.list.mockResolvedValue(listOf([approval(1)]));
      const { readAgain } = show();
      const user = await pointAtApprove();
      api.list.mockResolvedValue(listOf([approval(2)]));
      await readAgain();
      expect(await screen.findByText("Agent 2")).toBeVisible();
      const [gone, waits] = screen.getAllByRole("listitem");
      expect(gone).toHaveTextContent("Agent 1");
      expect(gone).toHaveTextContent("No longer waiting");
      for (const button of within(gone!).getAllByRole("button"))
        expect(button).toBeDisabled();
      expect(
        within(waits!).getByRole("button", { name: "Approve" }),
      ).toBeEnabled();

      await user.unhover(gone!);
      expect(screen.queryByText("Agent 1")).toBeNull();
    });

    it("a request that ends while it keeps its place says only what is still true of it", async () => {
      api.list.mockResolvedValue(
        listOf([
          approval(1, { sendFailure: "unreachable" }),
          approval(2, { state: "sending" }),
          approval(3),
        ]),
      );
      const { readAgain } = show();
      const user = userEvent.setup();
      const [first] = await screen.findAllByRole("button", { name: "Approve" });
      await user.hover(first!);
      api.list.mockResolvedValue(listOf([approval(3)]));
      await readAgain();
      expect(await screen.findByText("1 request waiting on you")).toBeVisible();

      const [failed, sent, waits] = screen.getAllByRole("listitem");
      if (!failed || !sent || !waits) throw new Error("three rows are drawn");
      // It offers no answer any more, so it does not say "Approve to try again".
      expect(failed).toHaveTextContent("No longer waiting");
      expect(within(failed).queryByText(COULD_NOT_REACH)).toBeNull();
      for (const button of within(failed).getAllByRole("button"))
        expect(button).toBeDisabled();
      // The send is over: it is not "sending it now", and no button comes back.
      expect(sent).toHaveTextContent("No longer waiting");
      expect(within(sent).getByText(APPROVED)).toBeVisible();
      expect(within(sent).queryByText(SENDING_NOW)).toBeNull();
      expect(within(sent).queryByRole("button")).toBeNull();
      expect(
        within(waits).getByRole("button", { name: "Approve" }),
      ).toBeEnabled();
    });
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

  it("a request being sent offers no answer, and one that could not be sent says so and keeps its answers", async () => {
    api.list.mockResolvedValue(
      listOf([
        approval(1, { state: "sending" }),
        approval(2, { sendFailure: "unreachable" }),
      ]),
    );
    show();
    const [sending, failed] = await screen.findAllByRole("listitem");
    if (!sending || !failed) throw new Error("two rows are drawn");
    expect(within(sending).getByText(SENDING_NOW)).toBeVisible();
    expect(within(sending).queryByRole("button")).toBeNull();
    expect(within(sending).queryByText(COULD_NOT_REACH)).toBeNull();
    expect(within(failed).getByText(COULD_NOT_REACH)).toBeVisible();
    expect(
      within(failed).getByRole("button", { name: "Approve" }),
    ).toBeEnabled();
    expect(within(failed).getByRole("button", { name: "Deny" })).toBeEnabled();
    expect(within(failed).queryByText(SENDING_NOW)).toBeNull();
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

    it("is not offered on a request OneCLI could not keep: its answers are Approve the command and Deny", async () => {
      api.list.mockResolvedValue(
        listOf([
          approval(1, {
            app: "gmail",
            tool: "gmail_send",
            command: "gmail send --to team",
            commandOnly: true,
            kept: true,
          }),
        ]),
      );
      show();
      const main = await screen.findByRole("button", {
        name: "Approve the command",
      });
      const row = within(main.closest("li")!);
      expect(
        row.getAllByRole("button").map((button) => button.textContent),
      ).toEqual(["Deny", "Approve the command"]);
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

  describe("a request that came from a command", () => {
    const COMMAND = "stripe refunds create --charge ch_1";

    it("shows no command and no approval of one for a request with none", async () => {
      api.list.mockResolvedValue(listOf([approval(1)]));
      show();
      await screen.findByRole("button", { name: "Approve" });
      expect(screen.queryByText("Command, as the agent gave it")).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Approve the command" }),
      ).toBeNull();
    });

    it("shows the command under its name and what approving it lets through, to a member too", async () => {
      role.useCanAlwaysAllow.mockReturnValue(false);
      api.list.mockResolvedValue(listOf([approval(1, { command: COMMAND })]));
      show();
      const lesser = await screen.findByRole("button", {
        name: "Approve the command",
      });
      expect(lesser.getAttribute("data-variant")).toBe("outline");
      expect(
        screen.getByRole("button", { name: "Approve" }).dataset.variant,
      ).toBe("default");
      expect(screen.getByRole("term").textContent).toBe(
        "Command, as the agent gave it",
      );
      const shown = screen.getByRole("definition");
      expect(shown.textContent).toBe(COMMAND);
      expect(shown.className).toContain("wrap-anywhere");
      expect(shown.className).not.toContain("truncate");
      expect(
        screen.getByText(
          "Approve the command lets this agent run it once: its calls that use the same service as this request go through without asking, for 15 minutes at most. OneCLI cannot check what the command does.",
        ),
      ).toBeVisible();
    });

    it("one OneCLI could not keep has no Approve: it says why, and Approve the command is the main answer", async () => {
      const waiting = approval(1, {
        command: COMMAND,
        commandOnly: true,
        kept: true,
      });
      api.list.mockResolvedValue(listOf([waiting, approval(2)]));
      api.decide.mockResolvedValue({
        id: "ap1",
        vaultId: "v1",
        status: "approved",
      });
      show();
      const main = await screen.findByRole("button", {
        name: "Approve the command",
      });
      expect(main.getAttribute("data-variant")).toBe("default");
      const row = within(main.closest("li")!);
      expect(row.queryByRole("button", { name: "Approve" })).toBeNull();
      expect(row.getByRole("button", { name: "Deny" })).toBeEnabled();
      expect(
        row.getByText(
          "OneCLI could not keep this request, so it cannot send it for the agent. Approve the command, and the agent runs it again.",
        ),
      ).toBeVisible();
      expect(
        row.getByText(/Approve the command lets this agent/),
      ).toBeVisible();
      // Only that row: a request OneCLI can send keeps its Approve.
      expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(
        1,
      );
      expect(screen.getAllByText(/OneCLI could not keep/)).toHaveLength(1);

      await userEvent.click(main);
      await waitFor(() =>
        expect(api.decide).toHaveBeenCalledWith(waiting, "approve_command"),
      );
    });

    it("answers approve_command on the request's vault, and its toast holds no word of the command", async () => {
      const waiting = approval(1, { command: COMMAND });
      api.list.mockResolvedValue(listOf([waiting]));
      api.decide.mockResolvedValue({
        id: "ap1",
        vaultId: "v1",
        status: "approved",
      });
      const { spy } = show();
      await userEvent.click(
        await screen.findByRole("button", { name: "Approve the command" }),
      );
      await waitFor(() =>
        expect(api.decide).toHaveBeenCalledWith(waiting, "approve_command"),
      );
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Command approved."),
      );
      expect(JSON.stringify(vi.mocked(toast.success).mock.calls)).not.toContain(
        "stripe refunds",
      );
      const keys = spy.mock.calls.map(([filter]) => filter?.queryKey);
      expect(keys).toContainEqual(queryKeys.v2.approvals.root());
      // No permission changed.
      expect(keys).not.toContainEqual(queryKeys.v2.permissions.root());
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
