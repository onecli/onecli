// @vitest-environment jsdom
import { useState } from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectedAgent } from "@/lib/api/v2-agents";

const api = vi.hoisted(() => ({
  rename: vi.fn(),
  disconnect: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agents", async (real) => ({
  ...(await real<typeof import("@/lib/api/v2-agents")>()),
  ...api,
}));
const keysApi = vi.hoisted(() => ({
  revoke: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-keys", async (real) => ({
  ...(await real<typeof import("@/lib/api/v2-keys")>()),
  ...keysApi,
}));
vi.mock("@/lib/api/me", () => ({
  get: vi.fn(async () => ({
    user: { id: "u1", name: "Alex Kim", email: "alex.kim@example.com" },
  })),
  update: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));

const { RenameAgentDialog, agentNameProblem, AGENT_NAME_MAX } =
  await import("./rename-agent-dialog");
const { DisconnectAgentDialog } = await import("./disconnect-agent-dialog");
const { V2ApiError } = await import("@/lib/api/v2-client");

type CreatedBy = NonNullable<ConnectedAgent["createdBy"]>;

const AGENT = { id: "a1", name: "Bot", createdBy: null };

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

describe("DisconnectAgentDialog, for an agent made with a key", () => {
  const LOGIN_KEY = "onecli login on a terminal";
  const byKey = (yourKey: CreatedBy["yourKey"]): CreatedBy => ({
    via: "key",
    person: "Dana Levi",
    keyName: LOGIN_KEY,
    yourKey,
  });
  // The person's own keys, both still working.
  const LOGIN = { id: "k1", login: true, agentKind: "claude", live: true };
  const OTHER_KEY = { id: "k2", login: false, agentKind: null, live: true };

  // What ran, in order: the key must go before the agent.
  const calls: string[] = [];
  const answer = () => {
    api.disconnect.mockImplementation(async (id) => {
      calls.push(`disconnect ${id}`);
    });
    keysApi.revoke.mockImplementation(async (id) => {
      calls.push(`revoke ${id}`);
    });
  };
  afterEach(() => {
    calls.length = 0;
  });

  const onOpenChange = vi.fn();
  const show = (createdBy: CreatedBy) =>
    wrap(
      <DisconnectAgentDialog
        agent={{ id: "a1", name: "claude-code-macbook", createdBy }}
        open
        onOpenChange={onOpenChange}
      />,
    );
  const dialog = () => within(screen.getByRole("alertdialog"));
  const disconnect = () =>
    userEvent.click(dialog().getByRole("button", { name: "Disconnect" }));
  const box = () =>
    dialog().getByRole("checkbox", {
      name: `Also revoke its key “${LOGIN_KEY}”`,
    });
  const closed = () =>
    waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));

  it("revokes a login key with the agent by default, the key first, and says the agent it signs out", async () => {
    answer();
    show(byKey(LOGIN));
    expect(box()).toBeChecked();
    expect(box()).toHaveAccessibleDescription(
      "While that key works, the agent can connect itself again. The agent that signed in with it is signed out too.",
    );
    await disconnect();
    await closed();
    expect(calls).toEqual(["revoke k1", "disconnect a1"]);
  });

  it("starts each opening from the key's own default", async () => {
    const Reopens = () => {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open
          </button>
          <DisconnectAgentDialog
            agent={{
              id: "a1",
              name: "claude-code-macbook",
              createdBy: byKey(LOGIN),
            }}
            open={open}
            onOpenChange={setOpen}
          />
        </>
      );
    };
    wrap(<Reopens />);
    await userEvent.click(box());
    expect(box()).not.toBeChecked();
    await userEvent.click(dialog().getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(box()).toBeChecked();
    expect(calls).toEqual([]);
  });

  it("keeps the key when the person unticks it", async () => {
    answer();
    show(byKey(LOGIN));
    await userEvent.click(box());
    expect(box()).not.toBeChecked();
    await disconnect();
    await closed();
    expect(calls).toEqual(["disconnect a1"]);
  });

  it("leaves any other key of theirs alone unless they ask, and says what else it stops", async () => {
    answer();
    show(byKey(OTHER_KEY));
    expect(box()).not.toBeChecked();
    expect(box()).toHaveAccessibleDescription(
      "While that key works, the agent can connect itself again. Anything else using it stops working too.",
    );
    await disconnect();
    await closed();
    expect(calls).toEqual(["disconnect a1"]);
  });

  it("only says so for a key that is not theirs to revoke", async () => {
    answer();
    show(byKey(null));
    expect(dialog().queryByRole("checkbox")).toBeNull();
    expect(
      dialog().getByText(
        `It was connected with Dana Levi's key “${LOGIN_KEY}”. While that key works, the agent can connect itself again.`,
      ),
    ).toBeVisible();
    await disconnect();
    await closed();
    expect(calls).toEqual(["disconnect a1"]);
  });

  it("says nothing of their own key once it has stopped", async () => {
    answer();
    // Revoked in Settings, or expired: it can no longer connect anything,
    // and it is not someone else's either.
    show(byKey({ ...LOGIN, live: false }));
    expect(dialog().queryByRole("checkbox")).toBeNull();
    expect(dialog().queryByText(/connect itself again/)).toBeNull();
    await disconnect();
    await closed();
    expect(calls).toEqual(["disconnect a1"]);
  });

  it("says nothing of a key for an agent made any other way", async () => {
    show({ via: "connect", person: "Dana Levi", keyName: "k", yourKey: null });
    expect(dialog().queryByRole("checkbox")).toBeNull();
    expect(dialog().queryByText(/connect itself again/)).toBeNull();
  });

  it("changes nothing when the key cannot be revoked", async () => {
    answer();
    keysApi.revoke.mockRejectedValue(refusal(503));
    show(byKey(LOGIN));
    await disconnect();
    const alert = await dialog().findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not revoke the key, so nothing was changed. Try again.",
    );
    expect(alert).toHaveTextContent("Request id: req-1");
    expect(calls).toEqual([]);
    expect(api.disconnect).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("goes on when the key was revoked meanwhile, elsewhere", async () => {
    answer();
    keysApi.revoke.mockRejectedValue(refusal(404));
    show(byKey(LOGIN));
    await disconnect();
    await closed();
    expect(calls).toEqual(["disconnect a1"]);
    expect(dialog().queryByRole("alert")).toBeNull();
  });

  it("does not revoke twice when the disconnect fails and is tried again", async () => {
    answer();
    api.disconnect.mockRejectedValueOnce(refusal(503));
    show(byKey(LOGIN));
    await disconnect();
    expect(await dialog().findByRole("alert")).toHaveTextContent(
      "The key is revoked. Could not disconnect the agent. Try again.",
    );
    // The key is gone: there is nothing left to offer.
    expect(dialog().queryByRole("checkbox")).toBeNull();
    await disconnect();
    await closed();
    expect(calls).toEqual(["revoke k1", "disconnect a1"]);
  });
});
