// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectedAgent } from "@/lib/api/v2-agents";
import type { V2Page } from "@/lib/api/v2-client";

const listMine = vi.hoisted(() =>
  vi.fn<
    (query: { since: string; limit: number }) => Promise<V2Page<ConnectedAgent>>
  >(),
);
vi.mock("@/lib/api/v2-agents", () => ({ listMine }));

const { AgentConnectedBanner, closedKey } =
  await import("./agent-connected-banner");
const { NEW_AGENTS_READ } = await import("@/hooks/use-connected-agents");

const HOUR = 60 * 60 * 1_000;

const ENGINEERING = {
  id: "v1",
  name: "Engineering",
  personal: false,
  logoUrl: null,
};
const PERSONAL = { id: "v2", name: "Personal", personal: true, logoUrl: null };

const agent = (
  n: number,
  hoursAgo: number,
  over: Partial<ConnectedAgent> = {},
): ConnectedAgent => ({
  id: `a${n}`,
  name: `agent-${n}`,
  vaultId: "v1",
  vault: ENGINEERING,
  runtime: "macos",
  provider: null,
  kind: "claude",
  createdBy: null,
  lastSeenAt: null,
  createdAt: new Date(Date.now() - hoursAgo * HOUR).toISOString(),
  expiresAt: null,
  status: "active",
  ...over,
});

const page = (
  data: ConnectedAgent[],
  nextCursor: string | null = null,
): V2Page<ConnectedAgent> => ({ data, nextCursor });

const draw = (orgId = "o1") =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AgentConnectedBanner orgId={orgId} />
    </QueryClientProvider>,
  );

const lastSince = (): number =>
  Date.parse(listMine.mock.calls.at(-1)?.[0].since ?? "");

beforeEach(() => {
  window.localStorage.clear();
  listMine.mockReset();
});
afterEach(cleanup);

describe("agent connected banner", () => {
  it("asks only for the person's agents of the last day", async () => {
    listMine.mockResolvedValue(page([]));
    const before = Date.now();
    draw();
    await waitFor(() => expect(listMine).toHaveBeenCalled());
    expect(listMine.mock.calls[0]?.[0].limit).toBe(NEW_AGENTS_READ);
    const since = lastSince();
    expect(since).toBeGreaterThanOrEqual(before - 24 * HOUR);
    expect(since).toBeLessThanOrEqual(Date.now() - 24 * HOUR);
  });

  it("names one agent, what it is and where it runs, and links to it", async () => {
    listMine.mockResolvedValue(page([agent(1, 1)]));
    draw();
    const link = await screen.findByRole("link", { name: "agent-1" });
    expect(link.getAttribute("href")).toBe("/o/o1/a/a1");
    expect(screen.getByText("Agent connected")).toBeTruthy();
    expect(screen.getByText("Claude Code on macOS")).toBeTruthy();
  });

  it("names three of several, and links the rest to the vault they share", async () => {
    listMine.mockResolvedValue(
      page([agent(1, 1), agent(2, 2), agent(3, 3), agent(4, 4), agent(5, 5)]),
    );
    draw();
    expect(await screen.findByText("5 agents connected")).toBeTruthy();
    for (const name of ["agent-1", "agent-2", "agent-3"])
      expect(screen.getByRole("link", { name })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "agent-4" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "and 2 more" }).getAttribute("href"),
    ).toBe("/o/o1/v/v1?tab=agents");
    // Several: no single summary line.
    expect(screen.queryByText("Claude Code on macOS")).toBeNull();
  });

  it("links the rest to Agents when they are on different vaults", async () => {
    listMine.mockResolvedValue(
      page([
        agent(1, 1),
        agent(2, 2),
        agent(3, 3),
        agent(4, 4, { vaultId: "v2", vault: PERSONAL }),
      ]),
    );
    draw();
    expect(
      (await screen.findByRole("link", { name: "and 1 more" })).getAttribute(
        "href",
      ),
    ).toBe("/o/o1/agents");
  });

  it("says the count is a floor when there are more than it read", async () => {
    listMine.mockResolvedValue(
      page(
        Array.from({ length: NEW_AGENTS_READ }, (_, i) => agent(i, 1)),
        "next",
      ),
    );
    draw();
    expect(
      await screen.findByText(`${NEW_AGENTS_READ}+ agents connected`),
    ).toBeTruthy();
    // Past one page they may span vaults: the rest are on Agents.
    expect(
      screen.getByRole("link", { name: "and more" }).getAttribute("href"),
    ).toBe("/o/o1/agents");
  });

  it("draws nothing with no new agent, and keeps its status region", async () => {
    listMine.mockResolvedValue(page([]));
    draw();
    await waitFor(() => expect(listMine).toHaveBeenCalled());
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("closes for the agents shown, and comes back for a newer one only", async () => {
    const first = agent(1, 1);
    listMine.mockResolvedValue(page([first]));
    draw();
    await screen.findByRole("link", { name: "agent-1" });

    listMine.mockResolvedValue(page([]));
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.getByRole("status").textContent).toBe("");
    // The focus stays where the banner was, not lost to the page's top.
    expect(screen.getByRole("status")).toHaveFocus();
    expect(window.localStorage.getItem(closedKey("o1"))).toBe(first.createdAt);
    // The next read starts just after the agent it was closed for.
    await waitFor(() =>
      expect(lastSince()).toBe(Date.parse(first.createdAt) + 1),
    );
    cleanup();

    // A newer agent, on a later page: the banner is back, for that one.
    listMine.mockResolvedValue(page([agent(2, 0)]));
    draw();
    expect(await screen.findByRole("link", { name: "agent-2" })).toBeTruthy();
    expect(lastSince()).toBe(Date.parse(first.createdAt) + 1);
    expect(screen.queryByRole("link", { name: "agent-1" })).toBeNull();
  });

  it("remembers a close for its own organization only", async () => {
    window.localStorage.setItem(
      closedKey("o1"),
      new Date(Date.now() - HOUR).toISOString(),
    );
    listMine.mockResolvedValue(page([]));
    draw("o2");
    await waitFor(() => expect(listMine).toHaveBeenCalled());
    expect(lastSince()).toBeLessThan(Date.now() - 23 * HOUR);
  });
});
