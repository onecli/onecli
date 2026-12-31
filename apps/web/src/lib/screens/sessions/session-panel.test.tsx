// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import { stubMatchMedia } from "@/test/match-media";

const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(
    nav,
    "/o/o1/v/v1/sessions",
  ),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
// The panel's tabs read lists of their own, with tests of their own.
vi.mock("@/lib/screens/activity/activity-log", () => ({
  ActivityLog: () => null,
}));
const sessionsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<AgentSession>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));

const { SessionPanel } = await import("./session-panel");
const { aSession } = await import("./session-fixtures");
const { V2ApiError } = await import("@/lib/api/v2-client");

const failure = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "No.",
    details: [],
    requestId: "req-1",
  });

/** The panel over a session it has read, read again and answered `status`. */
const readAgainAs = async (status: number) => {
  sessionsApi.get.mockResolvedValue(aSession({ name: "build" }));
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  render(
    <QueryClientProvider client={client}>
      <SessionPanel orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: "End session" });
  sessionsApi.get.mockRejectedValue(failure(status));
  await act(() => client.invalidateQueries());
};

describe("a session's panel, when the session is read again and that fails", () => {
  beforeEach(() => {
    stubMatchMedia();
    nav.start("?open=s1");
  });

  it("keeps the session on screen", async () => {
    await readAgainAs(500);
    expect(screen.getByRole("button", { name: "End session" })).toBeVisible();
    expect(screen.queryByText("Could not load this session")).toBeNull();
  });

  it.each([
    [401, "Could not load this session"],
    [404, "Session not found"],
  ])("takes it away on a %i", async (status, words) => {
    await readAgainAs(status);
    expect(await screen.findByText(words)).toBeVisible();
    expect(screen.queryByRole("button", { name: "End session" })).toBeNull();
  });
});
