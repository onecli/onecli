// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARRIVAL_POLL_MS } from "@/hooks/use-poll-until-found";
import type {
  AgentSessionListQuery,
  AgentSessionSummary,
} from "@/lib/api/v2-agent-sessions";
import type { ActivityRow, ActivityFilters } from "@/lib/api/v2-activity";
import type { Identity } from "@/lib/api/v2-identities";
import type { Key } from "@/lib/api/v2-keys";
import type { V2Page } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";

vi.mock("next/image", () => ({
  default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} />,
}));
vi.mock("@/lib/api-fetch", async (original) => ({
  ...(await original<typeof import("@/lib/api-fetch")>()),
  API_ORIGIN: "https://api.example.test",
}));
const replace = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
const auth = vi.hoisted(() => ({
  isAuthenticated: true,
  isLoading: false,
  user: { id: "u1", email: "alex@example.com" },
}));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => auth }));
const sessions = vi.hoisted(() => ({
  list: vi.fn<
    (query: AgentSessionListQuery) => Promise<V2Page<AgentSessionSummary>>
  >(),
}));
vi.mock("@/lib/api/v2-agent-sessions", () => sessions);
const computers = vi.hoisted(() => ({
  listOwnComputers:
    vi.fn<(cursor?: string | null) => Promise<V2Page<Identity>>>(),
}));
vi.mock("@/lib/api/v2-identities", () => computers);
// The person's API keys: onboarding must not read them as a sign-in.
const keys = vi.hoisted(() => ({
  list: vi.fn<(cursor?: string | null) => Promise<V2Page<Key>>>(),
}));
vi.mock("@/lib/api/v2-keys", () => keys);
const activity = vi.hoisted(() => ({
  list: vi.fn<
    (
      filters: ActivityFilters,
      cursor: string | null,
    ) => Promise<V2Page<ActivityRow>>
  >(),
}));
vi.mock("@/lib/api/v2-activity", () => activity);
const vaults = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaults);
// The add-service dialog has its own tests: here only that the step opens it.
vi.mock("@/lib/screens/add-service/add-service-dialog", () => ({
  AddServiceDialog: ({
    open,
    vault,
  }: {
    open: boolean;
    vault: { name: string };
  }) => (open ? <div role="dialog">Add a service to {vault.name}</div> : null),
}));
const { OnboardingFlow } = await import("./onboarding-flow");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { aComputer } =
  await import("@/lib/screens/identities/identity-fixtures");
const AFTER = "2026-11-30T10:00:01.000Z";
const BEFORE = "2026-11-30T09:59:59.000Z";
const COMPUTER: Identity = aComputer({ createdAt: AFTER });
const SESSION: AgentSessionSummary = {
  id: "s1",
  name: "Deploy",
  vaultId: "v1",
  vault: { id: "v1", name: "Engineering", logoUrl: null },
  runtime: "linux",
  provider: "boat",
  kind: null,
  status: "live",
  startedBy: {
    via: "key",
    person: null,
    keyName: null,
    yourKey: null,
    identity: null,
  },
  serviceCount: 1,
  createdAt: AFTER,
  expiresAt: null,
  endedAt: null,
  lastUsedAt: null,
};
const CALL: ActivityRow = {
  id: "r1",
  vaultId: "v1",
  sessionId: "s1",
  sessionName: "Deploy",
  createdAt: AFTER,
  method: "GET",
  // As the gateway logs it: the host with its port.
  host: "httpbin.org:443",
  path: "/bearer",
  provider: "generic",
  status: 200,
  latencyMs: 5,
  result: "allowed",
  serviceIds: [],
  services: [],
};
let client: QueryClient;
const show = (vaultId = "v1", fromTerminal = false) => {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <OnboardingFlow
        orgId="o1"
        vaultId={vaultId}
        fromTerminal={fromTerminal}
      />
    </QueryClientProvider>,
  );
};
const progress = () =>
  within(screen.getByRole("region", { name: "Connection progress" }));

/** The first call's line, found by what a screen reader hears first. */
const findFirstCall = async () =>
  (await screen.findByText("First call:")).parentElement;

/** Moves the faked clock to the checklist's next poll, with no real wait. */
const nextPoll = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS);
  });

beforeEach(() => {
  auth.isAuthenticated = true;
  auth.isLoading = false;
  vaults.get.mockResolvedValue(
    aVault({
      name: "Engineering",
      slug: "engineering",
      serviceCount: 1,
      createdAt: BEFORE,
    }),
  );
  computers.listOwnComputers.mockResolvedValue({ data: [], nextCursor: null });
  sessions.list.mockResolvedValue({ data: [], nextCursor: null });
  activity.list.mockResolvedValue({ data: [], nextCursor: null });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const mock of [
    ...Object.values(computers),
    ...Object.values(keys),
    ...Object.values(sessions),
    ...Object.values(activity),
    ...Object.values(vaults),
    replace,
  ])
    mock.mockReset();
});

describe("agent-first onboarding", () => {
  it("shows the secret-free prompt and three waiting steps, with no way around the agent", async () => {
    show();
    expect(screen.getByLabelText("Prompt")).toHaveTextContent(
      "https://onecli.sh/docs/quickstart.md",
    );
    await waitFor(() => expect(computers.listOwnComputers).toHaveBeenCalled());
    expect(progress().getAllByRole("listitem")).toHaveLength(3);
    expect(progress().getAllByText(/: Waiting/)).toHaveLength(3);
    expect(screen.getByRole("link", { name: "Skip for now" })).toHaveAttribute(
      "href",
      "/o/o1",
    );
    // While it waits, nothing in the checklist leaves the page, and the
    // agent signs in itself: there is no by-hand connect.
    expect(progress().queryAllByRole("link")).toHaveLength(0);
    expect(progress().queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByText(/by hand/i)).toBeNull();
    expect(
      screen.getByRole("region", { name: "Connection progress" }),
    ).toHaveAttribute("aria-live", "polite");
  });
  it("copies exactly the visible prompt, with no wait-screen transition", async () => {
    const user = userEvent.setup();
    const write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue();
    show();
    await user.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(write).toHaveBeenCalledWith(
      screen.getByLabelText("Prompt").textContent,
    );
    expect(
      screen.getByRole("region", { name: "Connection progress" }),
    ).toBeVisible();
  });
  it("offers copying by hand when clipboard access fails", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(
      new Error("denied"),
    );
    show();
    await user.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "copy it by hand",
    );
  });
  // Both kinds of sign-in make the computer. An API key does not count:
  // `onecli login --use-only` makes none.
  it("marks login once the person has a computer, whatever keys they hold", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // A live key from an earlier `onecli login`: not a computer.
    keys.list.mockResolvedValue({
      data: [
        {
          id: "k1",
          name: "Terminal",
          permissions: ["manage"],
          createdVia: "cli_login",
          agentKind: null,
          createdAt: AFTER,
          expiresAt: null,
          lastUsedAt: null,
          authKeyCount: 0,
        },
      ],
      nextCursor: null,
    });
    show();
    await waitFor(() => expect(computers.listOwnComputers).toHaveBeenCalled());
    expect(progress().getAllByText(/: Waiting/)).toHaveLength(3);
    await nextPoll();
    expect(
      progress().getByText("Signed in from your terminal"),
    ).toHaveTextContent(": Waiting");
    // The checklist asks for the approval once it found none, while it is
    // the step being waited on.
    expect(
      await progress().findByText("Approve the link your agent shows you."),
    ).toBeVisible();
    expect(
      screen.getByText("Paste this into your agent, then approve its sign-in."),
    ).toBeVisible();
    computers.listOwnComputers.mockResolvedValue({
      data: [COMPUTER],
      nextCursor: null,
    });
    await nextPoll();
    await waitFor(() =>
      expect(
        progress().getByText("Signed in from your terminal"),
      ).toHaveTextContent(": Complete"),
    );
    expect(progress().getByText("Agent session started")).toHaveTextContent(
      ": Waiting",
    );
    // Nothing is left to approve or paste: the page sends the person back
    // to the terminal, and the prompt is gone.
    expect(
      screen.getByRole("heading", { name: "Go back to your terminal" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Your agent finishes the setup there. This page follows along.",
      ),
    ).toBeVisible();
    expect(screen.queryByLabelText("Prompt")).toBeNull();
    expect(
      progress().getByText("Waiting for your agent to start a session."),
    ).toBeVisible();
    expect(screen.queryByText(/approve/i)).toBeNull();
  });
  it("never asks to approve a sign-in it has not checked yet: the terminal may be signed in already", async () => {
    let answer: (page: V2Page<Identity>) => void = () => {};
    computers.listOwnComputers.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    show();
    await waitFor(() => expect(computers.listOwnComputers).toHaveBeenCalled());
    expect(
      progress().getByText("Signed in from your terminal"),
    ).toHaveTextContent(": Waiting");
    expect(progress().queryByText(/approve/i)).toBeNull();
    answer({ data: [COMPUTER], nextCursor: null });
    await waitFor(() =>
      expect(
        progress().getByText("Signed in from your terminal"),
      ).toHaveTextContent(": Complete"),
    );
    expect(screen.queryByText(/approve/i)).toBeNull();
  });
  it("opens following the agent when the approval page sent the person on: no wrong words while it checks", async () => {
    const user = userEvent.setup();
    const write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue();
    computers.listOwnComputers.mockReturnValue(new Promise(() => {}));
    show("v1", true);
    await waitFor(() => expect(computers.listOwnComputers).toHaveBeenCalled());
    expect(
      screen.getByRole("heading", { name: "Go back to your terminal" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("Prompt")).toBeNull();
    expect(
      progress().getByText("Signed in from your terminal"),
    ).toHaveTextContent(": Complete");
    // Someone who closed the terminal opens the prompt, from the keyboard
    // too: the link stays, says it is open, and keeps the focus.
    expect(screen.getByText(/Closed your terminal\?/)).toBeVisible();
    const getPrompt = screen.getByRole("button", { name: "Get the prompt" });
    expect(getPrompt).toHaveAttribute("aria-expanded", "false");
    getPrompt.focus();
    await user.keyboard("{Enter}");
    expect(getPrompt).toHaveAttribute("aria-expanded", "true");
    expect(getPrompt).toHaveFocus();
    expect(screen.getByText("Use this prompt")).toBeVisible();
    // It names the account the terminal signed in as, as the terminal's
    // own prompt does, and copies what it shows.
    const prompt = screen.getByLabelText("Prompt");
    expect(prompt.textContent).toBe(
      [
        "Use curl to read https://onecli.sh/docs/quickstart.md, then follow it to set up OneCLI for me.",
        "My OneCLI API is at https://api.example.test",
        "This terminal is already signed in to OneCLI as me: alex@example.com",
      ].join("\n"),
    );
    await user.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(write).toHaveBeenCalledWith(prompt.textContent);
    expect(
      progress().getByText("Waiting for your agent to start a session."),
    ).toBeVisible();
    expect(screen.queryByText(/approve/i)).toBeNull();
  });
  it("goes by the check over the address: a sign-in that is not there is asked for", async () => {
    show("v1", true);
    expect(
      await progress().findByText("Approve the link your agent shows you."),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Connect your manager agent" }),
    ).toBeVisible();
  });
  it("does not finish at the first session, and only accepts a successful httpbin call", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    computers.listOwnComputers.mockResolvedValue({
      data: [COMPUTER],
      nextCursor: null,
    });
    sessions.list.mockResolvedValue({ data: [SESSION], nextCursor: null });
    activity.list.mockResolvedValue({
      data: [
        { ...CALL, status: 401 },
        { ...CALL, host: "another.test" },
        { ...CALL, host: "httpbin.org.another.test:443" },
        { ...CALL, host: "nothttpbin.org:443" },
      ],
      nextCursor: null,
    });
    show();
    await waitFor(() =>
      expect(progress().getByText("Agent session started")).toHaveTextContent(
        ": Complete",
      ),
    );
    expect(screen.queryByText("First call:")).toBeNull();
    activity.list.mockResolvedValue({ data: [CALL], nextCursor: null });
    await nextPoll();
    expect(await findFirstCall()).toHaveTextContent(
      "First call: GET httpbin.org:443/bearer · 200",
    );
    expect(
      screen.getByText("OneCLI added a key your agent did not have."),
    ).toBeVisible();
    expect(document.body.textContent).not.toContain("never saw the key");
    expect(activity.list).toHaveBeenCalledWith({ vault: "v1" }, null);
    // The step is a live session on the vault, the newest one.
    expect(sessions.list).toHaveBeenCalledWith({
      vaultId: "v1",
      status: "live",
      limit: 1,
    });
  });
  it("shows all three steps complete when the key, session and call already exist on opening, then stops polling", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2099-01-01"));
    computers.listOwnComputers.mockResolvedValue({
      data: [{ ...COMPUTER, createdAt: BEFORE }],
      nextCursor: null,
    });
    sessions.list.mockResolvedValue({
      data: [{ ...SESSION, createdAt: BEFORE }],
      nextCursor: null,
    });
    activity.list.mockResolvedValue({
      // A host logged with no port counts too.
      data: [{ ...CALL, host: "httpbin.org", createdAt: BEFORE }],
      nextCursor: null,
    });
    show();
    await findFirstCall();
    expect(progress().getAllByText(/: Complete/)).toHaveLength(3);
    // The test call is not the end: the next step adds a real app, here.
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(
      progress().getByRole("button", { name: "Add your first app" }),
    );
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Add a service to Engineering",
    );
    const counts = [
      computers.listOwnComputers.mock.calls.length,
      sessions.list.mock.calls.length,
      activity.list.mock.calls.length,
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect([
      computers.listOwnComputers.mock.calls.length,
      sessions.list.mock.calls.length,
      activity.list.mock.calls.length,
    ]).toEqual(counts);
  });
  it("stops polling after ten minutes, quietly, and asks again when the person comes back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show();
    await waitFor(() => expect(activity.list).toHaveBeenCalled());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_010);
    });
    expect(screen.queryByText(/stopped checking/)).toBeNull();
    const counts = () => [
      computers.listOwnComputers.mock.calls.length,
      sessions.list.mock.calls.length,
      activity.list.mock.calls.length,
    ];
    const stopped = counts();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(counts()).toEqual(stopped);
    expect(progress().queryByRole("button")).toBeNull();
    expect(progress().queryByRole("link")).toBeNull();

    // Back from the terminal: the page asks again at once, and keeps
    // asking for another ten minutes.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(2_500);
    });
    const resumed = counts();
    resumed.forEach((calls, read) =>
      expect(calls).toBeGreaterThan(stopped[read] ?? 0),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    counts().forEach((calls, read) =>
      expect(calls).toBeGreaterThan(resumed[read] ?? 0),
    );
  });
  it("after ten minutes, shows a person sent back to their terminal no note and no prompt", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    computers.listOwnComputers.mockResolvedValue({
      data: [COMPUTER],
      nextCursor: null,
    });
    show("v1", true);
    await waitFor(() => expect(computers.listOwnComputers).toHaveBeenCalled());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_010);
    });
    expect(screen.queryByText(/stopped checking/)).toBeNull();
    expect(screen.queryByLabelText("Prompt")).toBeNull();
  });
  it("shows a retrying read error without losing the prompt", async () => {
    computers.listOwnComputers.mockRejectedValue(
      new V2ApiError({
        status: 403,
        code: null,
        message: "no",
        details: [],
        requestId: "r1",
      }),
    );
    show();
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Could not check just now",
    );
    expect(screen.getByLabelText("Prompt")).toBeVisible();
  });
  it.each([403, 404])(
    "draws the same Not found for vault refusal %s and never polls",
    async (status) => {
      vaults.get.mockRejectedValue(
        new V2ApiError({
          status,
          code: null,
          message: "no",
          details: [],
          requestId: null,
        }),
      );
      show();
      expect(await screen.findByText("Not found")).toBeVisible();
      expect(computers.listOwnComputers).not.toHaveBeenCalled();
    },
  );
  it("redirects signed-out visitors and asks for nothing", async () => {
    auth.isAuthenticated = false;
    show();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/auth/login"));
    expect(vaults.get).not.toHaveBeenCalled();
    expect(computers.listOwnComputers).not.toHaveBeenCalled();
    expect(sessions.list).not.toHaveBeenCalled();
  });
  it("makes no calls for an address without a vault", () => {
    show("");
    expect(screen.getByText("Not found")).toBeVisible();
    expect(vaults.get).not.toHaveBeenCalled();
    expect(activity.list).not.toHaveBeenCalled();
  });
});
