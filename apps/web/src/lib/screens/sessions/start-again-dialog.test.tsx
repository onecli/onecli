// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type {
  AgentSession,
  StartAgentSession,
  StartedAgentSession,
} from "@/lib/api/v2-agent-sessions";
import type { App } from "@/lib/api/v2-apps";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";
import { stubMatchMedia } from "@/test/match-media";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/o/o1/v/v1/sessions",
  useSearchParams: () => new URLSearchParams("status=ended"),
}));
vi.mock("@/lib/shallow-url", () => ({ pushUrl: vi.fn(), replaceUrl: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// A build with no shared services: what the open-source stand-in answers.
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: () => null,
  useSharedServiceOptions: () => ({ data: [], isError: false, error: null }),
  useCanOpenSharedServices: () => false,
}));
const sessionsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<AgentSession>>(),
  start: vi.fn<(body: StartAgentSession) => Promise<StartedAgentSession>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));
const servicesApi = vi.hoisted(() => ({
  list: vi.fn<
    (vaultId: string, cursor?: string | null) => Promise<V2Page<Service>>
  >(),
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  ...servicesApi,
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: vi.fn(
    async (): Promise<V2Page<App>> => ({ data: [], nextCursor: null }),
  ),
}));

const { StartAgainDialog } = await import("./start-again-dialog");
const { aSession, aSessionSummary } = await import("./session-fixtures");
const { V2ApiError } = await import("@/lib/api/v2-client");

const queryKeys = queryKeysFor({});

/** The row of the list: it counts the services and does not name them. */
const ROW = aSessionSummary({
  id: "s4",
  name: "old-run",
  status: "ended",
  endedAt: "2026-11-20T10:00:00.000Z",
});
/** The same session as its own read answers it, services by name. */
const FULL = aSession({ ...ROW });

const onOpenChange = vi.fn<(open: boolean) => void>();

const show = ({ rowInAList = true } = {}) => {
  // One more try for a server error, at once: the hook's own retry rule.
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  // The list the row was clicked in is in the cache, as on the real page.
  if (rowInAList)
    client.setQueryData(
      queryKeys.v2.agentSessions.list("v1", "ended", "", null),
      { data: [ROW], nextCursor: null },
    );
  render(
    <QueryClientProvider client={client}>
      <StartAgainDialog
        orgId="o1"
        session={ROW}
        open
        onOpenChange={onOpenChange}
      />
    </QueryClientProvider>,
  );
  return within(screen.getByRole("dialog"));
};

beforeEach(() => {
  stubMatchMedia();
  sessionsApi.get.mockReset();
  sessionsApi.start.mockReset();
  onOpenChange.mockReset();
  servicesApi.list.mockReset().mockResolvedValue({
    data: [
      aService({ id: "svc1", name: "Stripe test key" }),
      aService({ id: "svc2", name: "GitHub", kind: "app", app: "github" }),
      aService({ id: "svc3", name: "Linear key" }),
    ],
    nextCursor: null,
  });
});

describe("Start again, from a row of the list", () => {
  // The row is in the cache and has no services by name. Fields opened
  // from it would start with nothing ticked.
  it("holds the fields until the session's own read answers", async () => {
    let answer: (session: AgentSession) => void = () => {};
    sessionsApi.get.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const dialog = show();
    expect(
      dialog.getByRole("heading", { name: "Start again" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(
        "A new session on Engineering with the same services, and a new token.",
      ),
    ).toBeInTheDocument();
    expect(dialog.getByLabelText("Loading the session")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(dialog.queryByLabelText(/^Name/)).toBeNull();
    expect(dialog.queryByRole("checkbox")).toBeNull();
    expect(dialog.queryByRole("button", { name: "Start session" })).toBeNull();
    expect(sessionsApi.get.mock.calls).toEqual([["s4"]]);

    answer(FULL);
    expect(await dialog.findByLabelText(/^Name/)).toHaveValue("old-run");
    expect(
      await dialog.findByRole("checkbox", { name: /Stripe test key/ }),
    ).toBeChecked();
    expect(dialog.getByRole("checkbox", { name: /GitHub/ })).toBeChecked();
    expect(
      dialog.getByRole("checkbox", { name: /Linear key/ }),
    ).not.toBeChecked();
    expect(dialog.getByText("2 of 3 selected")).toBeInTheDocument();
    expect(dialog.queryByLabelText("Loading the session")).toBeNull();
  });

  it("waits the same way when no list holds the row", async () => {
    sessionsApi.get.mockReturnValue(new Promise(() => {}));
    const dialog = show({ rowInAList: false });
    expect(dialog.getByLabelText("Loading the session")).toBeInTheDocument();
    expect(dialog.queryByLabelText(/^Name/)).toBeNull();
  });

  it("starts a new session on the row's vault with the old name and services", async () => {
    sessionsApi.get.mockResolvedValue(FULL);
    sessionsApi.start.mockReturnValue(new Promise(() => {}));
    const dialog = show();
    await dialog.findByRole("checkbox", { name: /Stripe test key/ });
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    await waitFor(() => expect(sessionsApi.start).toHaveBeenCalledTimes(1));
    expect(sessionsApi.start.mock.calls[0]?.[0]).toMatchObject({
      vaultId: "v1",
      name: "old-run",
      services: ["svc1", "svc2"],
    });
  });

  it("says the session could not be read, with the request id, in place of the fields", async () => {
    sessionsApi.get.mockRejectedValue(
      new V2ApiError({
        status: 503,
        code: null,
        message: "from the api",
        details: [],
        requestId: "req-7",
      }),
    );
    const dialog = show();
    expect(
      await dialog.findByText("Could not load this session"),
    ).toBeInTheDocument();
    expect(dialog.getByText("req-7")).toBeInTheDocument();
    expect(dialog.queryByText("from the api")).toBeNull();
    // Never the fields of a session nobody read, and never the wait.
    expect(dialog.queryByLabelText(/^Name/)).toBeNull();
    expect(dialog.queryByLabelText("Loading the session")).toBeNull();
    expect(
      dialog.getByRole("heading", { name: "Start again" }),
    ).toBeInTheDocument();
  });

  it("Try again reads it again, and the fields open filled", async () => {
    sessionsApi.get.mockRejectedValue(
      new V2ApiError({
        status: 404,
        code: null,
        message: "no",
        details: [],
        requestId: "req-7",
      }),
    );
    const dialog = show();
    await dialog.findByText("Could not load this session");
    expect(sessionsApi.get).toHaveBeenCalledTimes(1);

    sessionsApi.get.mockResolvedValue(FULL);
    await userEvent.click(dialog.getByRole("button", { name: "Try again" }));
    expect(await dialog.findByLabelText(/^Name/)).toHaveValue("old-run");
    expect(
      await dialog.findByRole("checkbox", { name: /GitHub/ }),
    ).toBeChecked();
    expect(dialog.queryByText("Could not load this session")).toBeNull();
    expect(sessionsApi.get).toHaveBeenCalledTimes(2);
  });
});
