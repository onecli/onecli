// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ rename: vi.fn(), disconnect: vi.fn() }));
vi.mock("@/lib/api/v2-agents", async (real) => ({
  ...(await real<typeof import("@/lib/api/v2-agents")>()),
  ...api,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));

const { RenameAgentDialog, agentNameProblem, AGENT_NAME_MAX } =
  await import("./rename-agent-dialog");
const { DisconnectAgentDialog } = await import("./disconnect-agent-dialog");
const { V2ApiError } = await import("@/lib/api/v2-client");

const AGENT = { id: "a1", name: "Bot" };

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "From the API.",
    details: [],
    requestId: "req-1",
  });

const wrap = (node: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { mutations: { retry: false } } })
      }
    >
      {node}
    </QueryClientProvider>,
  );

afterEach(() => vi.clearAllMocks());

describe("agentNameProblem", () => {
  it("takes a unicode name, trimmed, and one at the longest length", () => {
    expect(agentNameProblem("  日本のボット  ")).toBeNull();
    expect(agentNameProblem("a".repeat(AGENT_NAME_MAX))).toBeNull();
  });

  it("refuses an empty, a too long and a control-character name", () => {
    expect(agentNameProblem("   ")).toBe("Give the agent a name.");
    expect(agentNameProblem("a".repeat(AGENT_NAME_MAX + 1))).toBe(
      `Use at most ${AGENT_NAME_MAX} characters.`,
    );
    expect(agentNameProblem("bad\u0007name")).toBe(
      "Use letters, digits, spaces and punctuation only.",
    );
  });
});

describe("RenameAgentDialog", () => {
  const typeAndSave = async (name: string) => {
    const dialog = await screen.findByRole("dialog");
    const field = within(dialog).getByLabelText("Name");
    await userEvent.clear(field);
    await userEvent.type(field, name);
    return dialog;
  };

  it("sends one rename while the first is on its way", async () => {
    api.rename.mockReturnValue(new Promise(() => undefined));
    wrap(<RenameAgentDialog agent={AGENT} open onOpenChange={vi.fn()} />);
    const dialog = await typeAndSave("Prod bot");
    await userEvent.dblClick(
      within(dialog).getByRole("button", { name: "Save" }),
    );
    expect(api.rename).toHaveBeenCalledOnce();
    expect(
      within(dialog).getByRole("button", { name: /Saving/ }),
    ).toBeDisabled();
  });

  it("says the agent is gone on a 404, with the request id", async () => {
    api.rename.mockRejectedValue(refusal(404));
    wrap(<RenameAgentDialog agent={AGENT} open onOpenChange={vi.fn()} />);
    const dialog = await typeAndSave("Prod bot");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(
      "This agent is no longer here, or you can no longer manage it.",
    );
    expect(alert).toHaveTextContent("Request id: req-1");
  });

  it("closes without a call when the name is unchanged", async () => {
    const onOpenChange = vi.fn();
    wrap(<RenameAgentDialog agent={AGENT} open onOpenChange={onOpenChange} />);
    const dialog = await typeAndSave(" Bot ");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(api.rename).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("DisconnectAgentDialog", () => {
  const confirm = async () =>
    userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Disconnect",
      }),
    );

  it("stays open and says the agent is gone on a 403", async () => {
    api.disconnect.mockRejectedValue(refusal(403));
    const onDisconnected = vi.fn();
    wrap(
      <DisconnectAgentDialog
        agent={AGENT}
        open
        onOpenChange={vi.fn()}
        onDisconnected={onDisconnected}
      />,
    );
    await confirm();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This agent is no longer here, or you can no longer manage it.",
    );
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it("sends one disconnect on a double click", async () => {
    let finish: () => void = () => undefined;
    api.disconnect.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const onDisconnected = vi.fn();
    wrap(
      <DisconnectAgentDialog
        agent={AGENT}
        open
        onOpenChange={vi.fn()}
        onDisconnected={onDisconnected}
      />,
    );
    const action = within(await screen.findByRole("alertdialog")).getByRole(
      "button",
      { name: "Disconnect" },
    );
    await userEvent.dblClick(action);
    expect(api.disconnect).toHaveBeenCalledOnce();
    finish();
    await waitFor(() => expect(onDisconnected).toHaveBeenCalledOnce());
  });
});
