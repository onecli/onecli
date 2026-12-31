// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aSummary } from "@/lib/screens/services/service-fixtures";
import { aSession } from "@/lib/screens/sessions/session-fixtures";
import { ConnectFlow } from "./connect-flow";

/**
 * Which account a connect landed on, on the page it ends on: its line is
 * held while the API is asked, and it is said once. Only the network is
 * faked.
 */

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({
  API_ORIGIN: "http://api.test",
  apiFetch,
  getAuthToken: vi.fn().mockResolvedValue(null),
}));

const NAME = "sam@acme.example";
const ACCOUNT = {
  id: "conn-1",
  vaultId: "v1",
  kind: "app",
  app: "gmail",
  name: NAME,
  enabled: true,
  permissionSummary: aSummary(),
};
const HAS_IT = [
  { id: "conn-1", kind: "app", app: "gmail", name: NAME, shared: false },
];

/** The account's answer waits until `land` is called. */
const world = ({
  account = {},
  services = [],
}: { account?: object; services?: unknown[] } = {}) => {
  let land: () => void = () => {};
  const asked = new Promise<void>((resolve) => {
    land = resolve;
  });
  const answers: Record<string, unknown> = {
    "/v2/me": { organization: { id: "o1" }, organizations: [{ id: "o1" }] },
    "/v2/vaults/v1": { id: "v1", name: "Engineering", organizationId: "o1" },
    "/v2/services/conn-1": { ...ACCOUNT, ...account },
    "/v2/agent-sessions/s1": {
      ...aSession({ id: "s1", name: "scout" }),
      services,
    },
  };
  apiFetch.mockImplementation(async (path) => {
    if (path === "/v2/services/conn-1") await asked;
    return path in answers
      ? new Response(JSON.stringify(answers[path]))
      : new Response("{}", { status: 404 });
  });
  return () => act(async () => land());
};

const show = (props: Partial<ComponentProps<typeof ConnectFlow>> = {}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectFlow
        app={{
          id: "gmail",
          name: "Gmail",
          icon: "/icons/gmail.svg",
          connectionType: "oauth",
        }}
        hasDefaults
        status="success"
        connectionId="conn-1"
        vaultId="v1"
        sameAccount
        {...props}
      />
    </QueryClientProvider>,
  );

const reads = (path: string) =>
  apiFetch.mock.calls.filter(([asked]) => asked === path).length;
const choose = () =>
  screen.getByRole("button", { name: "Choose a different account" });
/** What the page shows, without the words only a screen reader gets. */
const shown = () => {
  const copy = document.body.cloneNode(true) as HTMLElement;
  for (const unseen of copy.querySelectorAll(".sr-only")) unseen.remove();
  return copy.textContent ?? "";
};

beforeEach(() => apiFetch.mockReset());
afterEach(() => vi.unstubAllGlobals());

describe("an account signed in a second time", () => {
  it("holds the name's line while it is asked, with the way on there at once", async () => {
    const land = world();
    show();
    const line = screen.getByRole("status");
    expect(line).toHaveAttribute("aria-busy", "true");
    expect(line).toHaveTextContent("");
    expect(choose()).toBeEnabled();
    await land();
    expect(await screen.findByText(NAME)).toBeVisible();
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "false");
  });

  it("says it is connected already once, and all of it to a screen reader", async () => {
    await world()();
    show();
    await screen.findByText(NAME);
    expect(
      screen.getByRole("heading", {
        name: "This Gmail account is already connected",
      }),
    ).toBeInTheDocument();
    expect(shown().match(/already/g)).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent(
      `${NAME} is already in Engineering, so nothing was added.`,
    );
  });

  // Anyone can write an address: only the page's app, in this vault.
  it.each([{ app: "slack" }, { vaultId: "v2" }])(
    "is not named when the API says it is something else (%j)",
    async (account) => {
      await world({ account })();
      show();
      expect(
        await screen.findByText("Nothing was added to Engineering."),
      ).toBeVisible();
      expect(screen.queryByText(NAME)).toBeNull();
    },
  );

  it("of the organization is asked nothing of a vault", async () => {
    world();
    show({ vaultId: undefined, orgId: "o1" });
    expect(
      await screen.findByText("Nothing was added to your organization."),
    ).toBeVisible();
    expect(reads("/v2/services/conn-1")).toBe(0);
  });

  it("is the same in the dashboard's window", async () => {
    vi.stubGlobal("opener", { postMessage: vi.fn() });
    await world()();
    show();
    expect(await screen.findByText(NAME)).toBeVisible();
    expect(choose()).toBeEnabled();
    expect(screen.queryByText(/close this tab/)).toBeNull();
  });
});

describe("the same account, for the session that asked", () => {
  it("is named once, above what the session can do with it", async () => {
    await world({ services: HAS_IT })();
    show({ sessionId: "s1" });
    const can = await screen.findByText(/can use Gmail/);
    expect(can).toHaveTextContent(
      "scout can use Gmail. You can close this tab and tell your agent.",
    );
    expect(shown().split(NAME)).toHaveLength(2);
    expect(
      screen.getByText(NAME).compareDocumentPosition(can) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The page and the offer share one read of it.
    expect(reads("/v2/services/conn-1")).toBe(1);
  });

  it("is named above the button that lets the session use it", async () => {
    await world()();
    show({ sessionId: "s1" });
    const letUse = await screen.findByRole("button", {
      name: "Let scout use Gmail",
    });
    expect(shown().split(NAME)).toHaveLength(2);
    expect(
      screen.getByText(NAME).compareDocumentPosition(letUse) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Off for its first second, as on every page that has it.
    expect(letUse).toBeDisabled();
  });

  it("offers nothing when the API does not vouch for it", async () => {
    await world({ account: { app: "slack" } })();
    show({ sessionId: "s1" });
    await screen.findByText("Nothing was added to Engineering.");
    await screen.findByText(/You can close this tab/);
    expect(screen.queryByRole("button", { name: /^Let / })).toBeNull();
  });
});

describe("a new account in a tab of its own", () => {
  it("holds the name's line, then names it", async () => {
    const land = world();
    show({
      sameAccount: false,
      connectionId: undefined,
      connectedId: "conn-1",
    });
    expect(document.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    await land();
    expect(await screen.findByText(NAME)).toBeVisible();
    expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
  });

  it("holds nothing once the API does not vouch for it", async () => {
    await world({ account: { app: "slack" } })();
    show({
      sameAccount: false,
      connectionId: undefined,
      connectedId: "conn-1",
    });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="skeleton"]')).toBeNull(),
    );
    expect(screen.queryByText(NAME)).toBeNull();
    expect(screen.getByText(/You can close this tab/)).toBeVisible();
  });
});
