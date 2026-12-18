// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSessionListQuery,
  AgentSessionSummary,
} from "@/lib/api/v2-agent-sessions";
import type { V2Page } from "@/lib/api/v2-client";
import type { Device } from "@/lib/api/v2-devices";
import type { Machine } from "@/lib/api/v2-machines";
import type { Service } from "@/lib/api/v2-services";

const sidebar = vi.hoisted(() => ({
  state: "expanded" as "expanded" | "collapsed",
  isMobile: false,
  setOpen: vi.fn(),
  setOpenMobile: vi.fn(),
}));
vi.mock("@onecli/ui/components/sidebar", () => ({
  useSidebar: () => sidebar,
}));
const devices = vi.hoisted(() => ({
  listDevices:
    vi.fn<
      (cursor?: string | null, limit?: number) => Promise<V2Page<Device>>
    >(),
}));
vi.mock("@/lib/api/v2-devices", () => devices);
const machines = vi.hoisted(() => ({
  listOfVault:
    vi.fn<
      (
        vaultId: string,
        cursor?: string | null,
        limit?: number,
      ) => Promise<V2Page<Machine>>
    >(),
}));
vi.mock("@/lib/api/v2-machines", () => machines);
const services = vi.hoisted(() => ({
  list: vi.fn<
    (
      vaultId: string,
      cursor?: string | null,
      kind?: Service["kind"] | null,
      limit?: number,
    ) => Promise<V2Page<Service>>
  >(),
}));
vi.mock("@/lib/api/v2-services", () => services);
const sessions = vi.hoisted(() => ({
  list: vi.fn<
    (query: AgentSessionListQuery) => Promise<V2Page<AgentSessionSummary>>
  >(),
}));
vi.mock("@/lib/api/v2-agent-sessions", () => sessions);

const { ScreensGetStarted } = await import("./screens-get-started");
const { SETUP_POLL_MS } = await import("@/hooks/use-get-started-progress");
const { WATCH_WINDOW_MS } = await import("@/hooks/use-watch-window");
const { queryKeysFor } = await import("@/lib/api/keys");
const queryKeys = queryKeysFor({});
const { aService } = await import("@/lib/screens/services/service-fixtures");
const { aSessionSummary } =
  await import("@/lib/screens/sessions/session-fixtures");
const { aDevice } = await import("@/lib/account/devices/device-fixtures");
const { aMachine } = await import("@/lib/screens/machines/machine-fixtures");

const page = <T,>(data: T[]): V2Page<T> => ({ data, nextCursor: null });
/** The key a new account starts with. */
const TEST_KEY = aService({
  id: "seed",
  name: "Test key",
  hosts: ["httpbin.org"],
});
const GITHUB = aService({
  id: "gh",
  name: "GitHub",
  hosts: ["api.github.com"],
});

let client: QueryClient;
const show = () => {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ScreensGetStarted orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
};
const card = () => screen.findByRole("region", { name: "Get started" });
const stateOf = (region: HTMLElement, title: string) =>
  within(region).getByText(title).closest("li")?.getAttribute("data-state");
const hrefOf = (region: HTMLElement, title: string) =>
  within(region).getByText(title).closest("a")?.getAttribute("href");
const ask = (mock: { mock: { calls: unknown[] } }) => mock.mock.calls.length;

beforeEach(() => {
  sidebar.state = "expanded";
  sidebar.isMobile = false;
  devices.listDevices.mockResolvedValue(page<Device>([]));
  machines.listOfVault.mockResolvedValue(page<Machine>([]));
  services.list.mockResolvedValue(page([TEST_KEY]));
  sessions.list.mockResolvedValue(page<AgentSessionSummary>([]));
  window.localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  for (const mock of [
    devices.listDevices,
    machines.listOfVault,
    services.list,
    sessions.list,
    sidebar.setOpen,
    sidebar.setOpenMobile,
  ])
    mock.mockReset();
});

describe("Get started", () => {
  it("lists the three steps under a heading, the first one current, each linking to where it is done", async () => {
    show();
    const region = await card();
    expect(
      within(region).getByRole("heading", { name: "Get started" }),
    ).toBeVisible();
    expect(within(region).getByText("0 of 3")).toBeVisible();
    // Connecting the agent is the first-run prompt, which comes back to
    // the vault; the others open their page's own dialog.
    expect(hrefOf(region, "Connect your agent")).toBe(
      "/o/o1/onboarding?vault=v1",
    );
    expect(hrefOf(region, "Add a service")).toBe("/o/o1/v/v1/services?new=1");
    expect(hrefOf(region, "Start an agent session")).toBe(
      "/o/o1/v/v1/sessions?new=1",
    );
    expect(stateOf(region, "Connect your agent")).toBe("current");
    expect(stateOf(region, "Add a service")).toBe("upcoming");
    expect(stateOf(region, "Start an agent session")).toBe("upcoming");
    expect(
      within(region).getByRole("link", { current: "step" }),
    ).toHaveAccessibleName(/^Connect your agent/);
    // Only the current step explains itself.
    expect(
      within(region).getByText("Give it a prompt, then approve its sign-in."),
    ).toBeVisible();
    expect(
      within(region).queryByText("An app or key your agent can use."),
    ).toBeNull();
  });

  it("asks for the fewest rows that answer each step", async () => {
    show();
    await card();
    expect(devices.listDevices).toHaveBeenCalledWith(null, 1);
    expect(machines.listOfVault).toHaveBeenCalledWith("v1", null, 1);
    expect(services.list).toHaveBeenCalledWith("v1", null, null, 2);
    expect(sessions.list).toHaveBeenCalledWith({ vaultId: "v1", limit: 1 });
  });

  it("counts a device of the person's as the agent, and then links to where their devices are", async () => {
    devices.listDevices.mockResolvedValue(page([aDevice()]));
    show();
    const region = await card();
    expect(within(region).getByText("1 of 3")).toBeVisible();
    expect(stateOf(region, "Connect your agent")).toBe("done");
    expect(hrefOf(region, "Connect your agent")).toBe("/account");
    // The seeded key is there, and the step is still to do.
    expect(stateOf(region, "Add a service")).toBe("current");
  });

  it("counts a machine of the vault as the agent, and then links to the vault's machines", async () => {
    machines.listOfVault.mockResolvedValue(page([aMachine()]));
    show();
    const region = await card();
    expect(stateOf(region, "Connect your agent")).toBe("done");
    expect(hrefOf(region, "Connect your agent")).toBe(
      "/o/o1/v/v1/access?tab=machines",
    );
  });

  it("ticks steps done in any order, and links a done step to its list", async () => {
    sessions.list.mockResolvedValue(page([aSessionSummary()]));
    show();
    const region = await card();
    expect(within(region).getByText("1 of 3")).toBeVisible();
    expect(stateOf(region, "Connect your agent")).toBe("current");
    expect(stateOf(region, "Start an agent session")).toBe("done");
    expect(hrefOf(region, "Start an agent session")).toBe(
      "/o/o1/v/v1/sessions",
    );
    // The strip fills one segment for each step done, whichever they are.
    expect(region.querySelectorAll('[data-filled="true"]')).toHaveLength(1);
    expect(region.querySelectorAll('[data-filled="false"]')).toHaveLength(2);
  });

  it("draws nothing until every step has answered: a done step is never shown as open", async () => {
    let answer: (page: V2Page<AgentSessionSummary>) => void = () => {};
    sessions.list.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    show();
    await waitFor(() => expect(services.list).toHaveBeenCalled());
    expect(screen.queryByRole("region", { name: "Get started" })).toBeNull();
    answer(page([aSessionSummary()]));
    const region = await card();
    expect(stateOf(region, "Start an agent session")).toBe("done");
  });

  // What happens outside the page (an agent signs in or starts a session)
  // is found by asking again, with no write of this page.
  it("follows what is done elsewhere: it asks again every 5 s while a step is open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show();
    const region = await card();
    expect(stateOf(region, "Start an agent session")).toBe("upcoming");
    sessions.list.mockResolvedValue(page([aSessionSummary()]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SETUP_POLL_MS + 50);
    });
    await waitFor(() =>
      expect(stateOf(region, "Start an agent session")).toBe("done"),
    );
    // A step that is done is not asked about on a timer any more.
    const asked = ask(sessions.list);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SETUP_POLL_MS * 3);
    });
    expect(ask(sessions.list)).toBe(asked);
  });

  it("stops asking after ten minutes left alone, and asks again when the person comes back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show();
    await card();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WATCH_WINDOW_MS + 10);
    });
    const stopped = ask(devices.listDevices);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SETUP_POLL_MS * 4);
    });
    expect(ask(devices.listDevices)).toBe(stopped);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(SETUP_POLL_MS + 50);
    });
    expect(ask(devices.listDevices)).toBeGreaterThan(stopped);
  });

  // Every write in the dashboard refreshes its list's reads: the card's
  // reads sit under the same keys, so they are asked again at once.
  it.each([
    [
      "a machine is made",
      () => queryKeys.v2.machines.root(),
      () => machines.listOfVault.mockResolvedValue(page([aMachine()])),
      "Connect your agent",
    ],
    [
      "a service is added",
      () => queryKeys.v2.services.lists(),
      () => services.list.mockResolvedValue(page([GITHUB, TEST_KEY])),
      "Add a service",
    ],
    [
      "a session is started",
      () => queryKeys.v2.agentSessions.root(),
      () => sessions.list.mockResolvedValue(page([aSessionSummary()])),
      "Start an agent session",
    ],
  ] as const)(
    "updates at once when %s in the dashboard",
    async (_name, refreshed, change, title) => {
      show();
      const region = await card();
      expect(stateOf(region, title)).not.toBe("done");
      change();
      // What the write's own hook does when it succeeds.
      await act(() => client.invalidateQueries({ queryKey: refreshed() }));
      await waitFor(() => expect(stateOf(region, title)).toBe("done"));
    },
  );

  it("comes back when a step is undone: the only service was deleted", async () => {
    services.list.mockResolvedValue(page([GITHUB]));
    show();
    const region = await card();
    expect(stateOf(region, "Add a service")).toBe("done");
    services.list.mockResolvedValue(page<Service>([]));
    await act(() =>
      client.invalidateQueries({ queryKey: queryKeys.v2.services.lists() }),
    );
    await waitFor(() =>
      expect(stateOf(region, "Add a service")).not.toBe("done"),
    );
  });

  it("says Setup done when the last step is finished, and stays until it is closed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    devices.listDevices.mockResolvedValue(page([aDevice()]));
    services.list.mockResolvedValue(page([GITHUB]));
    show();
    const region = await card();
    expect(within(region).getByText("2 of 3")).toBeVisible();
    sessions.list.mockResolvedValue(page([aSessionSummary()]));
    await act(() =>
      client.invalidateQueries({ queryKey: queryKeys.v2.agentSessions.root() }),
    );
    expect(await within(region).findByText("Setup done")).toBeVisible();
    expect(within(region).getByText("3 of 3")).toBeVisible();
    expect(within(region).getByText("Your agent can work now.")).toBeVisible();
    // No timer takes it away.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(within(region).getByText("Setup done")).toBeVisible();
    await userEvent.click(
      within(region).getByRole("button", { name: "Close Get started" }),
    );
    expect(screen.queryByRole("region", { name: "Get started" })).toBeNull();
  });

  it("is not drawn at all for a vault that is set up already", async () => {
    devices.listDevices.mockResolvedValue(page([aDevice()]));
    services.list.mockResolvedValue(page([GITHUB]));
    sessions.list.mockResolvedValue(page([aSessionSummary()]));
    show();
    await waitFor(() => expect(sessions.list).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole("region", { name: "Get started" })).toBeNull();
    expect(screen.queryByText("Setup done")).toBeNull();
  });

  it("closes for good in this browser, and asks for nothing once closed", async () => {
    const first = show();
    const region = await card();
    await userEvent.click(
      within(region).getByRole("button", { name: "Close Get started" }),
    );
    expect(screen.queryByRole("region", { name: "Get started" })).toBeNull();
    first.unmount();
    for (const mock of [
      devices.listDevices,
      machines.listOfVault,
      services.list,
      sessions.list,
    ])
      mock.mockClear();
    show();
    await act(async () => {});
    expect(screen.queryByRole("region", { name: "Get started" })).toBeNull();
    expect(services.list).not.toHaveBeenCalled();
    expect(devices.listDevices).not.toHaveBeenCalled();
  });

  it("folded to icons, is one button that names the count and opens the sidebar", async () => {
    sidebar.state = "collapsed";
    devices.listDevices.mockResolvedValue(page([aDevice()]));
    show();
    const button = await screen.findByRole("button", {
      name: "Get started, 1 of 3",
    });
    await userEvent.click(button);
    expect(sidebar.setOpen).toHaveBeenCalledWith(true);
  });

  it("closes the sheet on a small screen when a step is followed", async () => {
    sidebar.isMobile = true;
    show();
    const region = await card();
    // Only the click is under test: jsdom cannot follow the link.
    const stay = (event: Event) => event.preventDefault();
    document.addEventListener("click", stay, { capture: true });
    await userEvent.click(
      within(region).getByRole("link", { name: /^Add a service/ }),
    );
    document.removeEventListener("click", stay, { capture: true });
    expect(sidebar.setOpenMobile).toHaveBeenCalledWith(false);
  });
});
