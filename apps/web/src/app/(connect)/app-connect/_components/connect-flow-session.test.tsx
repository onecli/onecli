// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aSummary } from "@/lib/screens/services/service-fixtures";
import { aSession } from "@/lib/screens/sessions/session-fixtures";
import { NOTHING_GRANTED_LINE } from "@/lib/screens/sessions/session-service-words";
import { ConnectFlow } from "./connect-flow";

/**
 * The account a connect lands on is the one the session that asked is
 * given, whichever way the connect went: a new account, one that signed in
 * again, or a key the vault had already. Only the network is faked.
 */

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({
  API_ORIGIN: "http://api.test",
  apiFetch,
  getAuthToken: vi.fn().mockResolvedValue(null),
}));

const SEND = { scope: "send", name: "Send email", description: "Sends." };

const json = (body: unknown) => new Response(JSON.stringify(body));

/** The vault `v1` with one Resend account, `accountId`, and the live
 *  session `s1`, which has no service yet. */
const world = (accountId: string) => {
  const answers = new Map<string, () => Response>([
    [
      "GET /v2/agent-sessions/s1",
      () => json(aSession({ name: "scout", services: [], serviceCount: 0 })),
    ],
    [
      `GET /v2/services/${accountId}`,
      () =>
        json({
          id: accountId,
          vaultId: "v1",
          kind: "app",
          app: "resend",
          name: "Work",
          enabled: true,
          permissionSummary: aSummary(),
        }),
    ],
    [
      "GET /v2/vaults/v1",
      () => json({ id: "v1", name: "Engineering", organizationId: "o1" }),
    ],
    [
      "GET /v2/me",
      () => json({ organization: { id: "o1" }, organizations: [{ id: "o1" }] }),
    ],
    [
      "POST /v1/apps/resend/connect",
      // Not one the save made: the vault had this key.
      () => json({ success: true, connectionId: accountId }),
    ],
    [
      `PUT /v2/agent-sessions/s1/services/${accountId}`,
      () => new Response(null, { status: 204 }),
    ],
  ]);
  apiFetch.mockImplementation(async (path, init) => {
    const answer = answers.get(`${init?.method ?? "GET"} ${path}`);
    return answer ? answer() : new Response("{}", { status: 404 });
  });
};

const show = (props: Partial<ComponentProps<typeof ConnectFlow>>) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectFlow
        app={{
          id: "resend",
          name: "Resend",
          icon: "/icons/resend.svg",
          connectionType: "api_key",
          fields: [{ name: "apiKey", label: "API key", placeholder: "re_" }],
        }}
        hasDefaults
        vaultId="v1"
        settingsOrgId="o1"
        sessionId="s1"
        {...props}
      />
    </QueryClientProvider>,
  );

const given = () =>
  apiFetch.mock.calls.flatMap(([path, init]) =>
    init?.method === "PUT" ? [path] : [],
  );

const letItUse = async () => {
  const button = await screen.findByRole("button", {
    name: "Let scout use Resend",
  });
  expect(given()).toEqual([]);
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 3_000 });
  await userEvent.click(button);
  expect(await screen.findByText(/can use Resend/)).toHaveTextContent(
    "scout can use Resend (Work) now.",
  );
};

beforeEach(() => {
  apiFetch.mockReset();
});

describe("what the session that asked is given after a connect", () => {
  it.each([
    ["a new account", { connectedId: "conn-1" }],
    ["an account that signed in again", { connectionId: "conn-1" }],
  ])("%s, once the person says so", async (_what, landed) => {
    world("conn-1");
    show({ status: "success", ...landed });
    await letItUse();
    expect(given()).toEqual(["/v2/agent-sessions/s1/services/conn-1"]);
  });

  // Nothing in the list of what was allowed does not say it: a tool can work
  // by a permission the app does not name.
  it.each([true, false])(
    "keeps room for the line of a sign-in that gave nothing: %s",
    async (gaveNothing) => {
      apiFetch.mockReturnValue(new Promise(() => undefined));
      show({
        status: "success",
        connectedId: "conn-1",
        missingPermissions: [SEND],
        gaveNothing,
      });
      expect(await screen.findByText("Loading")).toBeInTheDocument();
      expect(screen.queryAllByText(NOTHING_GRANTED_LINE)).toHaveLength(
        gaveNothing ? 1 : 0,
      );
    },
  );

  it("a key the vault had already, saved in the form", async () => {
    world("conn-old");
    show({});
    await userEvent.type(screen.getByLabelText(/API key/), "re_test");
    await userEvent.click(
      screen.getByRole("button", { name: "Connect Resend" }),
    );
    await letItUse();
    expect(given()).toEqual(["/v2/agent-sessions/s1/services/conn-old"]);
  });
});

// Two accounts of one app read alike without it.
it("names the new account when no session asked for it", async () => {
  world("conn-1");
  show({ status: "success", connectedId: "conn-1", sessionId: undefined });
  expect(await screen.findByText("Work")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});
