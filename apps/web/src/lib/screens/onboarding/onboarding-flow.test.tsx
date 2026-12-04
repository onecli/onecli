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
import type { ConnectedAgent, AgentListQuery } from "@/lib/api/v2-agents";
import type { ActivityRow, ActivityFilters } from "@/lib/api/v2-activity";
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
const agents = vi.hoisted(() => ({
  list: vi.fn<(query: AgentListQuery) => Promise<V2Page<ConnectedAgent>>>(),
}));
vi.mock("@/lib/api/v2-agents", () => agents);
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
// The add-item dialog has its own tests: here only that the step opens it.
vi.mock("@/lib/screens/add-item/add-item-dialog", () => ({
  AddItemDialog: ({
    open,
    vault,
  }: {
    open: boolean;
    vault: { name: string };
  }) => (open ? <div role="dialog">Add an item to {vault.name}</div> : null),
}));
const { OnboardingFlow } = await import("./onboarding-flow");
const { V2ApiError } = await import("@/lib/api/v2-client");
const AFTER = "2026-11-30T10:00:01.000Z";
const BEFORE = "2026-11-30T09:59:59.000Z";
const KEY: Key = {
  id: "k1",
  name: "Manager",
  permissions: ["manage"],
  createdVia: "cli_login",
  agentKind: null,
  createdAt: AFTER,
  expiresAt: null,
  lastUsedAt: null,
};
const AGENT: ConnectedAgent = {
  id: "a1",
  name: "My agent",
  vaultId: "v1",
  vault: { id: "v1", name: "Personal", personal: true, logoUrl: null },
  runtime: "linux",
  provider: "boat",
  kind: null,
  createdBy: null,
  createdAt: AFTER,
  expiresAt: null,
  lastSeenAt: null,
  status: "active",
};
const CALL: ActivityRow = {
  id: "r1",
  vaultId: "v1",
  agentId: "a1",
  agentName: "My agent",
  createdAt: AFTER,
  method: "GET",
  // As the gateway logs it: the host with its port.
  host: "httpbin.org:443",
  path: "/bearer",
  provider: "generic",
  status: 200,
  latencyMs: 5,
  result: "allowed",
  itemIds: [],
  items: [],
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
const findFirstCall = async (timeout?: number) =>
  (await screen.findByText("First call:", {}, { timeout })).parentElement;

beforeEach(() => {
  auth.isAuthenticated = true;
  auth.isLoading = false;
  vaults.get.mockResolvedValue({
    id: "v1",
    name: "Personal",
    slug: "personal",
    personal: true,
    agentCount: 0,
    itemCount: 1,
    lastUsedAt: null,
    createdAt: BEFORE,
    members: [],
    memberCount: 0,
    logoUrl: null,
  });
  keys.list.mockResolvedValue({ data: [], nextCursor: null });
  agents.list.mockResolvedValue({ data: [], nextCursor: null });
  activity.list.mockResolvedValue({ data: [], nextCursor: null });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const mock of [
    ...Object.values(keys),
    ...Object.values(agents),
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
    await waitFor(() => expect(keys.list).toHaveBeenCalled());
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
  it("marks login only for an unexpired cli_login key, not an expired or dashboard key", async () => {
    keys.list.mockResolvedValue({
      data: [
        { ...KEY, createdVia: "dashboard" },
        { ...KEY, expiresAt: "2000-01-01T00:00:00.000Z" },
      ],
      nextCursor: null,
    });
    show();
    await waitFor(() => expect(keys.list).toHaveBeenCalled());
    expect(progress().getAllByText(/: Waiting/)).toHaveLength(3);
    // The checklist asks for the approval once it found none, while it is
    // the step being waited on.
    expect(
      await progress().findByText("Approve the link your agent shows you."),
    ).toBeVisible();
    expect(
      screen.getByText("Paste this into your agent, then approve its sign-in."),
    ).toBeVisible();
    keys.list.mockResolvedValue({ data: [KEY], nextCursor: null });
    await waitFor(
      () =>
        expect(
          progress().getByText("Signed in from your terminal"),
        ).toHaveTextContent(": Complete"),
      { timeout: 4000 },
    );
    expect(progress().getByText("Agent connected")).toHaveTextContent(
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
      progress().getByText("Waiting for your agent to connect."),
    ).toBeVisible();
    expect(screen.queryByText(/approve/i)).toBeNull();
  });
  it("never asks to approve a sign-in it has not checked yet: the terminal may be signed in already", async () => {
    let answer: (page: V2Page<Key>) => void = () => {};
    keys.list.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    show();
    await waitFor(() => expect(keys.list).toHaveBeenCalled());
    expect(
      progress().getByText("Signed in from your terminal"),
    ).toHaveTextContent(": Waiting");
    expect(progress().queryByText(/approve/i)).toBeNull();
    answer({ data: [KEY], nextCursor: null });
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
    keys.list.mockReturnValue(new Promise(() => {}));
    show("v1", true);
    await waitFor(() => expect(keys.list).toHaveBeenCalled());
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
      progress().getByText("Waiting for your agent to connect."),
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
  it("does not finish at agent arrival, and only accepts a successful httpbin call", async () => {
    keys.list.mockResolvedValue({ data: [KEY], nextCursor: null });
    agents.list.mockResolvedValue({ data: [AGENT], nextCursor: null });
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
      expect(progress().getByText("Agent connected")).toHaveTextContent(
        ": Complete",
      ),
    );
    expect(screen.queryByText("First call:")).toBeNull();
    activity.list.mockResolvedValue({ data: [CALL], nextCursor: null });
    expect(await findFirstCall(4000)).toHaveTextContent(
      "First call: GET httpbin.org:443/bearer · 200",
    );
    expect(
      screen.getByText("OneCLI added a key your agent did not have."),
    ).toBeVisible();
    expect(document.body.textContent).not.toContain("never saw the key");
    expect(activity.list).toHaveBeenCalledWith({ vault: "v1" }, null);
    expect(agents.list).toHaveBeenCalledWith({ vaultId: "v1", limit: 1 });
  });
  it("shows all three steps complete when the key, agent and call already exist on opening, then stops polling", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2099-01-01"));
    keys.list.mockResolvedValue({
      data: [{ ...KEY, createdAt: BEFORE }],
      nextCursor: null,
    });
    agents.list.mockResolvedValue({
      data: [{ ...AGENT, createdAt: BEFORE }],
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
      "Add an item to Personal",
    );
    const counts = [
      keys.list.mock.calls.length,
      agents.list.mock.calls.length,
      activity.list.mock.calls.length,
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect([
      keys.list.mock.calls.length,
      agents.list.mock.calls.length,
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
      keys.list.mock.calls.length,
      agents.list.mock.calls.length,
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
    keys.list.mockResolvedValue({ data: [KEY], nextCursor: null });
    show("v1", true);
    await waitFor(() => expect(keys.list).toHaveBeenCalled());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_010);
    });
    expect(screen.queryByText(/stopped checking/)).toBeNull();
    expect(screen.queryByLabelText("Prompt")).toBeNull();
  });
  it("shows a retrying read error without losing the prompt", async () => {
    keys.list.mockRejectedValue(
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
      expect(keys.list).not.toHaveBeenCalled();
    },
  );
  it("redirects signed-out visitors and asks for nothing", async () => {
    auth.isAuthenticated = false;
    show();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/auth/login"));
    expect(vaults.get).not.toHaveBeenCalled();
    expect(keys.list).not.toHaveBeenCalled();
    expect(agents.list).not.toHaveBeenCalled();
  });
  it("makes no calls for an address without a vault", () => {
    show("");
    expect(screen.getByText("Not found")).toBeVisible();
    expect(vaults.get).not.toHaveBeenCalled();
    expect(activity.list).not.toHaveBeenCalled();
  });
});
