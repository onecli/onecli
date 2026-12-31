// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { V2Approval, V2ApprovalDecision } from "@/lib/api/v2-approvals";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const api = vi.hoisted(() => ({
  list: vi.fn(),
  decide:
    vi.fn<
      (
        approval: Pick<V2Approval, "id" | "vaultId">,
        decision: V2ApprovalDecision,
      ) => Promise<unknown>
    >(),
}));
vi.mock("@/lib/api/v2-approvals", () => api);

const servicesApi = vi.hoisted(() => ({
  permissions: vi.fn<(serviceId: string) => Promise<unknown>>(),
}));
vi.mock("@/lib/api/v2-services", () => servicesApi);

const appsApi = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<object>()),
  list: appsApi.list,
}));

// Who may always allow: an admin or the owner. True unless a case says not.
const role = vi.hoisted(() => ({ useCanAlwaysAllow: vi.fn(() => true) }));
vi.mock("./use-can-always-allow", () => role);

const { WaitingRequestCard } = await import("./waiting-request-card");
const { useDecideV2Approval } = await import("@/hooks/use-v2-approvals");
const { ALWAYS_ALLOW_NOTE } = await import("./activity-words");
const { APPROVED, COULD_NOT_REACH, SENDING_NOW } =
  await import("./approval-standing");
const { APPROVE_THE_COMMAND, approveCommandWords, COULD_NOT_KEEP } =
  await import("./command-words");

const TITLE =
  "Signup funnel is unmeasurable: add seven activation events from signup to first purchase";
const MORE = "More ways to approve";

const issue = (over: Partial<V2Approval> = {}): V2Approval => ({
  id: "ap1",
  vaultId: "v1",
  sessionId: "9f11d130-4c7a-4e3b",
  sessionName: "scout",
  app: "github",
  serviceId: "svc1",
  tool: "create_issue",
  command: null,
  commandOnly: false,
  commandReadsOnly: false,
  request: {
    method: "POST",
    host: "api.github.com:443",
    path: "/repos/acme/web/issues",
    // As the gateway writes it: the title, cut to 80 characters.
    action: `Create issue ${TITLE.slice(0, 79)}…`,
    details: [
      { label: "Endpoint", text: "/repos/acme/web/issues" },
      { label: "Repository", text: "acme/web" },
      { label: "Repo", text: "acme" },
      { label: "Title", text: TITLE },
    ],
  },
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 10.5 * 60_000).toISOString(),
  kept: true,
  state: "waiting",
  sendFailure: null,
  status: "pending",
  ...over,
});

const Card = ({
  approval,
  over = false,
  sharesName = false,
}: {
  approval: V2Approval;
  over?: boolean;
  sharesName?: boolean;
}) => (
  <WaitingRequestCard
    approval={approval}
    over={over}
    decide={useDecideV2Approval()}
    vaultName="Engineering"
    sharesName={sharesName}
  />
);

const show = (
  approval: V2Approval,
  props: { over?: boolean; sharesName?: boolean } = {},
) => {
  appsApi.list.mockResolvedValue({
    data: [
      {
        id: "github",
        name: "GitHub",
        icon: "/icons/github.svg",
        darkIcon: null,
      },
    ],
    nextCursor: null,
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const list = (next: typeof props) => (
    <QueryClientProvider client={client}>
      <ul>
        <Card approval={approval} {...next} />
      </ul>
    </QueryClientProvider>
  );
  const { rerender } = render(list(props));
  return {
    ...within(screen.getByRole("listitem")),
    /** The same card, drawn again with other props. */
    update: (next: typeof props) => rerender(list(next)),
  };
};

beforeAll(() => {
  // The menu moves the pointer's capture and scrolls to its line: jsdom
  // has neither.
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  role.useCanAlwaysAllow.mockReturnValue(true);
});

describe("a request in the bell's list", () => {
  it("says which app, what it does and where, how long is left, the whole title, and who asks", async () => {
    const card = show(issue());
    expect(await card.findByRole("img", { name: "GitHub" })).toBeVisible();
    expect(card.getByText("Create issue")).toBeVisible();
    expect(card.getByText("acme/web")).toBeVisible();
    expect(card.getByText("10 min left")).toBeVisible();
    expect(card.getByText(TITLE)).toBeVisible();
    expect(await card.findByText("scout · Engineering")).toBeVisible();
    // Said once: neither the cut title nor the request's line is there too.
    expect(card.queryByText(/…/)).toBeNull();
    expect(card.queryByText(/api\.github\.com/)).toBeNull();
  });

  it("tells two sessions of one name apart by the start of the id, and always holds the whole id on hover", async () => {
    const card = show(issue(), { sharesName: true });
    const who = await card.findByText("scout (9f11d130…) · Engineering");
    expect(who).toHaveAttribute(
      "title",
      expect.stringContaining("9f11d130-4c7a-4e3b"),
    );
  });

  it("See details opens the page of that very request, in a tab of its own", () => {
    const card = show(issue());
    const link = card.getByRole("link", { name: /^See details/ });
    expect(link).toHaveAttribute(
      "href",
      "/approve/v1/9f11d130-4c7a-4e3b?request=ap1",
    );
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveTextContent("See details (opens in a new tab)");
  });

  it("a request that names nothing shows its own line, and one with no end says how long ago it came", async () => {
    const card = show(
      issue({
        app: null,
        sessionId: null,
        sessionName: null,
        expiresAt: null,
        request: {
          method: "POST",
          host: "api.example.com:443",
          path: "/v1/refunds",
          action: "Create refund",
          details: [{ label: "Amount", text: "12.00 USD" }],
        },
      }),
    );
    expect(card.getByText("Create refund")).toBeVisible();
    expect(card.getByText(/api\.example\.com/)).toHaveTextContent(
      "POST api.example.com/v1/refunds",
    );
    expect(card.getByText("5 min ago")).toBeVisible();
    expect(
      await card.findByText("Removed session · Engineering"),
    ).toBeVisible();
    // No session, no page of its requests. No app, no catalogue read.
    expect(card.queryByRole("link")).toBeNull();
    expect(appsApi.list).not.toHaveBeenCalled();
  });

  it("a named request to a host of no known app says the host beside what it does", () => {
    const card = show(
      issue({
        app: null,
        request: {
          method: "POST",
          host: "collector.example.net:443",
          path: "/repos/acme/web/issues",
          action: "Create issue",
          details: [
            { label: "Repository", text: "acme/web" },
            { label: "Title", text: "Fix the login" },
          ],
        },
      }),
    );
    expect(card.getByText("Fix the login")).toBeVisible();
    expect(card.getByText("collector.example.net")).toBeVisible();
    expect(card.queryByText("acme/web")).toBeNull();
  });

  it("Deny and Approve answer that request", async () => {
    api.decide.mockResolvedValue({});
    const card = show(issue());
    await userEvent.click(card.getByRole("button", { name: "Approve" }));
    expect(api.decide).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "ap1", vaultId: "v1" }),
      "approve",
    );
    await userEvent.click(await card.findByRole("button", { name: "Deny" }));
    expect(api.decide).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "ap1", vaultId: "v1" }),
      "deny",
    );
  });

  describe("the answers that let through more", () => {
    it("are a click away: none is on the card, and nothing is read for them", () => {
      const card = show(issue());
      expect(
        card.getAllByRole("button").map((button) => button.textContent),
      ).toEqual(["Deny", "Approve", ""]);
      expect(card.getByRole("button", { name: MORE })).toBeEnabled();
      expect(servicesApi.permissions).not.toHaveBeenCalled();
    });

    it("Always allow is named by its tool, says what it does, and answers", async () => {
      servicesApi.permissions.mockResolvedValue({
        service: "ask",
        tools: [{ tool: "create_issue", name: "Create issue" }],
      });
      api.decide.mockResolvedValue({});
      const card = show(issue());
      await userEvent.click(card.getByRole("button", { name: MORE }));
      const always = await screen.findByRole("menuitem", {
        name: /^Always allow Create issue/,
      });
      expect(always).toHaveTextContent(ALWAYS_ALLOW_NOTE);
      expect(servicesApi.permissions).toHaveBeenCalledWith("svc1");
      expect(api.decide).not.toHaveBeenCalled();
      await userEvent.click(always);
      expect(api.decide).toHaveBeenCalledWith(
        expect.objectContaining({ id: "ap1", vaultId: "v1" }),
        "always_allow",
      );
    });

    it("Always allow takes no press until its tool is named, and has plain words when it cannot be", async () => {
      let answer: (reason: Error) => void = () => undefined;
      servicesApi.permissions.mockReturnValue(
        new Promise((_, reject) => {
          answer = reject;
        }),
      );
      const card = show(issue());
      await userEvent.click(card.getByRole("button", { name: MORE }));
      expect(await screen.findByRole("menuitem")).toHaveAttribute(
        "aria-disabled",
        "true",
      );
      answer(new Error("no"));
      expect(
        await screen.findByRole("menuitem", {
          name: /^Always allow this tool/,
        }),
      ).not.toHaveAttribute("aria-disabled");
    });

    it("no arrow for a member, nor for a request that names no tool", () => {
      role.useCanAlwaysAllow.mockReturnValue(false);
      expect(show(issue()).queryByRole("button", { name: MORE })).toBeNull();
      cleanup();
      role.useCanAlwaysAllow.mockReturnValue(true);
      expect(
        show(issue({ tool: null })).queryByRole("button", { name: MORE }),
      ).toBeNull();
    });

    it("a member may approve the command: it is on the card to read, and what it lets through is in the menu", async () => {
      role.useCanAlwaysAllow.mockReturnValue(false);
      api.decide.mockResolvedValue({});
      const approval = issue({ command: "gh issue create --title x" });
      const card = show(approval);
      expect(card.getByText("gh issue create --title x")).toBeVisible();
      await userEvent.click(card.getByRole("button", { name: MORE }));
      const command = await screen.findByRole("menuitem");
      expect(within(command).getByText(APPROVE_THE_COMMAND)).toBeVisible();
      expect(command).toHaveTextContent(approveCommandWords(approval));
      await userEvent.click(command);
      expect(api.decide).toHaveBeenCalledWith(
        expect.objectContaining({ id: "ap1" }),
        "approve_command",
      );
    });

    it.each(["its row is over", "another answer is on its way"])(
      "a menu already open takes no press once %s",
      async (reason) => {
        servicesApi.permissions.mockResolvedValue({
          service: "ask",
          tools: [{ tool: "create_issue", name: "Create issue" }],
        });
        api.decide.mockReturnValue(new Promise(() => undefined));
        const card = show(issue({ command: "gh issue create --title x" }));
        const deny = card.getByRole("button", { name: "Deny" });
        await userEvent.click(card.getByRole("button", { name: MORE }));
        await screen.findByRole("menuitem", {
          name: /^Always allow Create issue/,
        });
        const items = screen.getAllByRole("menuitem");
        expect(items).toHaveLength(2);
        for (const item of items)
          expect(item).not.toHaveAttribute("aria-disabled");

        const over = reason === "its row is over";
        if (over) card.update({ over });
        // The open menu covers the card, so a pointer cannot reach Deny.
        else fireEvent.click(deny);
        await vi.waitFor(() => {
          for (const item of screen.getAllByRole("menuitem"))
            expect(item).toHaveAttribute("aria-disabled", "true");
        });
        expect(screen.getAllByRole("menuitem")).toEqual(items);

        for (const item of items) fireEvent.click(item);
        expect(api.decide.mock.calls.map(([, decision]) => decision)).toEqual(
          over ? [] : ["deny"],
        );
      },
    );
  });

  it("one OneCLI could not keep has no Approve: it says why, and Approve the command is its answer", () => {
    const approval = issue({
      command: "gh issue create --title x",
      commandOnly: true,
    });
    const card = show(approval);
    expect(
      card.getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Deny", APPROVE_THE_COMMAND]);
    expect(card.getByText(COULD_NOT_KEEP)).toBeVisible();
    expect(card.getByText(approveCommandWords(approval))).toBeVisible();
  });

  it("one being sent has no answer, and one that could not be sent says so and keeps its own", () => {
    const sending = show(issue({ state: "sending" }));
    expect(sending.getByText(SENDING_NOW)).toBeVisible();
    expect(sending.queryByRole("button")).toBeNull();
    cleanup();
    const failed = show(issue({ sendFailure: "unreachable" }));
    expect(failed.getByText(COULD_NOT_REACH)).toBeVisible();
    expect(failed.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("a row that only keeps its place says it no longer waits, and takes no press", () => {
    const card = show(issue({ sendFailure: "unreachable" }), { over: true });
    expect(card.getByText("No longer waiting")).toBeVisible();
    expect(card.queryByText(/left$/)).toBeNull();
    expect(card.queryByText(COULD_NOT_REACH)).toBeNull();
    for (const button of card.getAllByRole("button"))
      expect(button).toBeDisabled();
    cleanup();
    expect(
      show(issue({ state: "sending" }), { over: true }).getByText(APPROVED),
    ).toBeVisible();
  });
});
