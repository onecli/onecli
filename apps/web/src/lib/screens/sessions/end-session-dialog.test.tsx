// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionStartedBy } from "@/lib/api/v2-agent-sessions";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const sessionsApi = vi.hoisted(() => ({
  end: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));

const { EndSessionDialog } = await import("./end-session-dialog");
const { aSessionSummary } = await import("./session-fixtures");
const { V2ApiError } = await import("@/lib/api/v2-client");

const byKey = (
  over: Partial<AgentSessionStartedBy> = {},
): AgentSessionStartedBy => ({
  via: "key",
  person: "Dana Levi",
  keyName: "CI key",
  yourKey: null,
  identity: null,
  mcpApp: null,
  ...over,
});

const yours = (live: boolean) => ({
  id: "k1",
  login: false,
  agentKind: null,
  live,
});

const onOpenChange = vi.fn<(open: boolean) => void>();
const onEnded = vi.fn<() => void>();

const show = (
  startedBy: AgentSessionStartedBy = aSessionSummary().startedBy,
) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <EndSessionDialog
        session={aSessionSummary({ startedBy })}
        open
        onOpenChange={onOpenChange}
        onEnded={onEnded}
      />
    </QueryClientProvider>,
  );
  return within(screen.getByRole("alertdialog"));
};

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "from the api",
    details: [],
    requestId: "req-7",
  });

beforeEach(() => {
  sessionsApi.end.mockReset();
  onOpenChange.mockReset();
  onEnded.mockReset();
});

const REST =
  "Whoever holds that key can start another session. To stop that, revoke the key.";

describe("End session, and the key that started it", () => {
  it("names another person's key", () => {
    const dialog = show(byKey());
    expect(
      dialog.getByText(`It was started with Dana Levi's key “CI key”. ${REST}`),
    ).toBeInTheDocument();
  });

  it("says your key for your own key that still works", () => {
    const dialog = show(byKey({ yourKey: yours(true) }));
    expect(
      dialog.getByText(`It was started with your key “CI key”. ${REST}`),
    ).toBeInTheDocument();
    expect(dialog.queryByText(/Dana Levi's key/)).toBeNull();
  });

  // The safety sentence: nobody is told to revoke a key they already
  // revoked.
  it("says nothing of your own key that no longer works", () => {
    const dialog = show(byKey({ yourKey: yours(false) }));
    expect(dialog.queryByText(/revoke the key/)).toBeNull();
    expect(dialog.queryByText(/It was started with/)).toBeNull();
  });

  it("says a key when the person who held it is gone", () => {
    const dialog = show(byKey({ person: null }));
    expect(
      dialog.getByText(`It was started with a key “CI key”. ${REST}`),
    ).toBeInTheDocument();
  });

  it("leaves the quoted name out for a key with no name", () => {
    const dialog = show(byKey({ keyName: null }));
    expect(
      dialog.getByText(`It was started with Dana Levi's key. ${REST}`),
    ).toBeInTheDocument();
    expect(dialog.queryByText(/“/)).toBeNull();
  });

  it.each(["dashboard", "request"] as const)(
    "says nothing of a key for a session started by %s",
    (via) => {
      const dialog = show(byKey({ via }));
      expect(dialog.queryByText(/It was started with/)).toBeNull();
    },
  );

  it("draws a key's name an agent could have written as text", () => {
    show(byKey({ keyName: '<img src=x onerror="alert(1)">' }));
    expect(document.querySelector("img[src='x']")).toBeNull();
  });
});

describe("End session, the call", () => {
  it("ends it, closes, and says it is over", async () => {
    sessionsApi.end.mockResolvedValue();
    const dialog = show();
    await userEvent.click(dialog.getByRole("button", { name: "End session" }));
    await waitFor(() => expect(sessionsApi.end.mock.calls).toEqual([["s1"]]));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      403,
      "This session is no longer here, or you can no longer use its vault.",
    ],
    [
      404,
      "This session is no longer here, or you can no longer use its vault.",
    ],
    [500, "Could not end the session. Try again."],
  ])("a %i says so in the dialog, which stays open", async (status, words) => {
    sessionsApi.end.mockRejectedValue(refusal(status));
    const dialog = show();
    await userEvent.click(dialog.getByRole("button", { name: "End session" }));
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent(words);
    expect(alert).toHaveTextContent("Request id: req-7");
    expect(alert).not.toHaveTextContent("from the api");
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onEnded).not.toHaveBeenCalled();
  });
});
