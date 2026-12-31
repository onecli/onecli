// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLinkedVault } from "@/hooks/use-vault-link";
import type {
  ConnectedAccount,
  ConnectSession,
} from "@/lib/api/connect-session";
import { V2ApiError } from "@/lib/api/v2-client";
import type { VaultLinkReads } from "@/lib/dashboard/vault-link";
import { aSummary } from "@/lib/screens/services/service-fixtures";
import { SERVICE_NEVER_NOTE } from "@/lib/screens/services/service-words";
import { aSession } from "@/lib/screens/sessions/session-fixtures";
import { NOTHING_GRANTED_LINE } from "@/lib/screens/sessions/session-service-words";
import {
  TURNED_OFF,
  type AskingSession,
  type OfferedService,
} from "./asking-session";
import { ConnectDone } from "./connect-done";

// Where a connect from an agent's link ends, for the session that asked:
// what it still cannot use, and the one click that changes it.

const api = vi.hoisted(() => ({
  session:
    vi.fn<
      (id: string, organizationId: string) => Promise<ConnectSession | null>
    >(),
  account:
    vi.fn<
      (id: string, organizationId: string) => Promise<ConnectedAccount | null>
    >(),
  addService:
    vi.fn<
      (id: string, serviceId: string, organizationId?: string) => Promise<void>
    >(),
  vault: vi.fn<VaultLinkReads["vault"]>(),
}));
vi.mock("@/lib/api/connect-session", () => ({
  connectSessionOrNull: api.session,
  connectedAccountOrNull: api.account,
}));
vi.mock("@/lib/api/v2-agent-sessions", async (actual) => ({
  ...(await actual<typeof import("@/lib/api/v2-agent-sessions")>()),
  addService: api.addService,
}));
vi.mock("@/lib/api/vault-links", () => ({
  vaultLinkReads: {
    me: async () => ({
      organizationIds: ["o1", "o2"],
      activeOrganizationId: "o1",
    }),
    vault: api.vault,
    session: async () => null,
    service: async () => null,
  } satisfies VaultLinkReads,
}));

const CLOSE = /You can close this tab and tell your agent\./;

/** The done page after Linear's own sign-in, for the session `s1`: only the
 *  page's address names the new account. */
const AFTER_SIGN_IN = {
  named: { id: "linear-1", app: "linear" },
  nothing: null,
} satisfies AskingSession["may"];
const offered = (over: Partial<OfferedService> = {}): OfferedService => ({
  id: "linear-1",
  account: null,
  nothing: null,
  ...over,
});
/** Accounts the API listed for the page, by id. */
const listed = (...ids: string[]): AskingSession["may"] => ({
  services: ids.map((id) => offered({ id })),
});

interface PageProps {
  may: AskingSession["may"];
  orgId?: string;
}
/** The page reads its vault's name too, as the one after a sign-in does. */
const Page = ({ may, orgId }: PageProps) => {
  const vault = useLinkedVault(orgId ? undefined : "v1");
  return (
    <ConnectDone
      name="Linear"
      vault={{ id: "v1", name: vault.data?.name ?? "Engineering" }}
      orgId={orgId}
      session={{ id: "s1", may }}
    />
  );
};
const show = async (
  may: AskingSession["may"] = AFTER_SIGN_IN,
  {
    orgId,
    client = new QueryClient(),
  }: { orgId?: string; client?: QueryClient } = {},
) => {
  const page = render(
    <QueryClientProvider client={client}>
      <Page may={may} orgId={orgId} />
    </QueryClientProvider>,
  );
  // The lookup's reads.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  return page;
};
const secondPasses = () => act(() => vi.advanceTimersByTimeAsync(1_000));
const offer = () =>
  screen.getByRole("button", { name: "Let scout use Linear" });
/** The line under the button. */
const startedBy = () => screen.getByText(/^Started by/).closest("p");
const click = async () => {
  await secondPasses();
  fireEvent.click(offer());
  await secondPasses();
};
const scout = (over: Partial<ConnectSession> = {}): ConnectSession =>
  aSession({ id: "s1", name: "scout", ...over });
const linear = (over: Partial<ConnectedAccount> = {}): ConnectedAccount => ({
  id: "linear-1",
  vaultId: "v1",
  kind: "app",
  app: "linear",
  name: "dana@example.com",
  enabled: true,
  permissionSummary: aSummary(),
  ...over,
});
const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: "req-1",
  });

beforeEach(() => {
  vi.useFakeTimers();
  api.session.mockResolvedValue(scout());
  api.account.mockResolvedValue(linear());
  api.addService.mockResolvedValue(undefined);
  // The vault is in the person's second organization.
  api.vault.mockImplementation(async (vaultId, orgId) =>
    vaultId === "v1" && orgId === "o2"
      ? { status: 200, id: "v1", name: "Engineering" }
      : { status: 404 },
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  api.session.mockReset();
  api.account.mockReset();
  api.addService.mockReset();
  api.vault.mockReset();
});

describe("the end of a connect, for the session that asked", () => {
  it("asks once, says who started the session and which account, and adds nothing by itself", async () => {
    await show();
    await secondPasses();
    expect(screen.getByText("Let your agent use it too?")).toBeInTheDocument();
    // The name is the agent's own word, and is said as its claim before the
    // button uses it.
    const claim = screen.getByText(/^Says it is/);
    expect(claim).toHaveTextContent(/^Says it is scout$/);
    expect(
      claim.compareDocumentPosition(offer()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Which account it would get stands above the button, on its own. The
    // starter's line names nobody else: an address there reads as theirs.
    const account = screen.getByText("dana@example.com");
    expect(
      account.compareDocumentPosition(offer()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(startedBy()).toHaveTextContent(/^Started by Dana Levi$/);
    // The page's title says it too, so only a screen reader hears it here.
    expect(screen.getByText("Linear is connected to Engineering.")).toHaveClass(
      "sr-only",
    );
    // Closing now would leave the agent without it.
    expect(screen.queryByText(CLOSE)).toBeNull();
    expect(api.session).toHaveBeenCalledExactlyOnceWith("s1", "o2");
    expect(api.account).toHaveBeenCalledExactlyOnceWith("linear-1", "o2");
    expect(api.addService).not.toHaveBeenCalled();
  });

  it("one click lets it use the new service, in the vault's organization, and says so", async () => {
    await show();
    await click();
    expect(api.addService).toHaveBeenCalledExactlyOnceWith(
      "s1",
      "linear-1",
      "o2",
    );
    const now = screen.getByText(/can use Linear/);
    expect(now).toHaveTextContent(
      "scout can use Linear (dana@example.com) now. You can close this tab and tell your agent.",
    );
    // The button left: the keyboard is on what the click did.
    expect(now).toHaveFocus();
    expect(screen.queryByRole("button")).toBeNull();
  });

  // The words themselves hold the room: only they know how many lines they
  // take at this width.
  it("while it is read, the line the sign-in already told has its room", async () => {
    api.session.mockReturnValue(new Promise(() => undefined));
    await show({ ...AFTER_SIGN_IN, nothing: NOTHING_GRANTED_LINE });
    const room = screen.getByText(NOTHING_GRANTED_LINE);
    expect(room.closest('[aria-busy="true"]')).not.toBeNull();
    expect(room).toHaveAttribute("aria-hidden", "true");
  });

  it("a click in the button's first second does nothing", async () => {
    await show();
    fireEvent.click(offer());
    expect(offer()).toBeDisabled();
    expect(api.addService).not.toHaveBeenCalled();
    await secondPasses();
    expect(offer()).toBeEnabled();
  });

  it("sends one call for a double click", async () => {
    let done: () => void = () => {};
    api.addService.mockReturnValue(
      new Promise((resolve) => {
        done = resolve;
      }),
    );
    await show();
    await secondPasses();
    const button = offer();
    fireEvent.click(button);
    // The two clicks of a double click are never in the same instant.
    await act(() => vi.advanceTimersByTimeAsync(20));
    fireEvent.click(button);
    expect(screen.getByRole("button", { name: "Adding…" })).toBeDisabled();
    expect(api.addService).toHaveBeenCalledTimes(1);
    await act(async () => done());
  });

  it.each([
    [409, "This session is over, so nothing can be added to it."],
    [404, "That service is no longer in this vault, or the session is gone."],
    [503, "Could not add the service. Try again."],
  ])("a %i says why and keeps the button", async (status, line) => {
    api.addService.mockRejectedValue(refusal(status));
    await show();
    await click();
    expect(screen.getByRole("alert")).toHaveTextContent(line);
    expect(offer()).toBeEnabled();
  });

  // The page lists the vault's accounts. A session that has one of two is
  // said to have that one.
  it("names the one account of several that the session has", async () => {
    await show({
      services: [
        offered({ id: "svc2", account: "dana@example.com" }),
        offered({ id: "linear-1", account: "dana@home.example" }),
      ],
    });
    expect(screen.getByText(/can use Linear/)).toHaveTextContent(
      "scout can use Linear (dana@example.com). You can close this tab and tell your agent.",
    );
  });

  it("offers nothing to a session that has it already", async () => {
    await show(listed("svc2", "linear-1"));
    expect(screen.getByText(/can use Linear\./)).toHaveTextContent(
      "scout can use Linear. You can close this tab and tell your agent.",
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("with several accounts, sends the person to choose which", async () => {
    await show(listed("linear-1", "linear-2"));
    expect(screen.getByText(/more than one Linear/)).toHaveTextContent(
      "This vault has more than one Linear. Choose which one scout can use.",
    );
    expect(
      screen
        .getByRole("link", { name: "Open the session" })
        .getAttribute("href"),
    ).toBe("/o/o2/v/v1/sessions?open=s1");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["is over", scout({ status: "ended" })],
    ["ran out", scout({ status: "expired" })],
    ["is of another vault", scout({ vaultId: "v9" })],
    ["cannot be read", null],
  ])("a session that %s is not mentioned", async (_why, session) => {
    api.session.mockResolvedValue(session);
    await show();
    expect(screen.getByText(CLOSE)).toBeInTheDocument();
    expect(screen.queryByText(/scout/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  // Anyone can write a page's address, an agent too. One that says Linear
  // and names another service would trade a click on Linear for it.
  it.each([
    ["is another app's", linear({ app: "gmail" })],
    [
      "is a key, not an app's account",
      linear({ kind: "api_key", app: null, name: "Stripe" }),
    ],
    ["is in another vault", linear({ vaultId: "v9" })],
    ["cannot be read", null],
  ])(
    "an account the address names that %s is never offered",
    async (_why, account) => {
      api.account.mockResolvedValue(account);
      await show();
      await secondPasses();
      expect(screen.getByText(CLOSE)).toBeInTheDocument();
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.queryByText(/scout/)).toBeNull();
    },
  );

  it("asks nothing more about accounts the API itself listed", async () => {
    await show(listed("linear-1"));
    expect(offer()).toBeInTheDocument();
    expect(api.account).not.toHaveBeenCalled();
    // Named after its app: there is no account to add to the name.
    expect(startedBy()).toHaveTextContent(/^Started by Dana Levi$/);
  });

  it("reads and offers nothing for a link that names no session", () => {
    render(
      <ConnectDone name="Linear" vault={{ id: "v1", name: "Engineering" }} />,
    );
    expect(screen.getByText(CLOSE)).toBeInTheDocument();
    expect(
      screen.getByText("Linear is connected to Engineering."),
    ).not.toHaveClass("sr-only");
    expect(api.session).not.toHaveBeenCalled();
  });
});

// The session can have the service and still get nothing from it. The page
// never says the agent can use it then, before the click or after it.
describe("what still keeps the agent from the service", () => {
  const PAUSED =
    "Paused: Dana Levi can no longer use this vault. It works again when they can.";
  const NOT_SET =
    "Nobody set what agents may do with it yet, so a session gets nothing from it.";

  it.each([
    ["never", SERVICE_NEVER_NOTE],
    [null, NOT_SET],
  ] as const)("a service at %s", async (service, line) => {
    api.account.mockResolvedValue(
      linear({ permissionSummary: aSummary({ service }) }),
    );
    await show();
    expect(screen.getByText(line)).toBeInTheDocument();
    await click();
    expect(screen.getByText(/has Linear/)).toHaveTextContent(
      `scout has Linear (dana@example.com) now, but cannot use it yet. ${line}`,
    );
    expect(screen.queryByText(CLOSE)).toBeNull();
  });

  // An account that was off and signed out signs in again, and stays off.
  it("an account that is turned off, whatever its permission says", async () => {
    api.account.mockResolvedValue(linear({ enabled: false }));
    await show();
    expect(screen.getByText(TURNED_OFF)).toBeInTheDocument();
    await click();
    expect(screen.getByText(/has Linear/)).toHaveTextContent(
      `scout has Linear (dana@example.com) now, but cannot use it yet. ${TURNED_OFF}`,
    );
    expect(screen.queryByText(CLOSE)).toBeNull();
  });

  it("a paused session, which can be given it all the same", async () => {
    api.session.mockResolvedValue(scout({ status: "paused" }));
    await show();
    expect(screen.getByText(PAUSED)).toBeInTheDocument();
    await click();
    expect(api.addService).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/has Linear/)).toHaveTextContent(
      `scout has Linear (dana@example.com) now, but cannot use it yet. ${PAUSED}`,
    );
  });

  it("a service the session has already", async () => {
    await show({ services: [offered({ id: "svc2", nothing: NOT_SET })] });
    expect(screen.getByText(/has Linear/)).toHaveTextContent(
      `scout has Linear, but cannot use it yet. ${NOT_SET}`,
    );
    expect(screen.queryByText(CLOSE)).toBeNull();
  });

  it("nothing, when another account the session has works", async () => {
    await show({
      services: [
        offered({ id: "svc1", nothing: NOT_SET }),
        offered({ id: "svc2" }),
      ],
    });
    expect(screen.getByText(/can use Linear\./)).toBeInTheDocument();
  });
});

describe("the reads behind it", () => {
  it("look the vault up once for the whole page", async () => {
    await show();
    expect(offer()).toBeInTheDocument();
    expect(api.vault.mock.calls).toEqual([
      ["v1", "o1"],
      ["v1", "o2"],
    ]);
  });

  it("do not look for an organization the page knows", async () => {
    await show(listed("linear-1"), { orgId: "o2" });
    await click();
    expect(api.vault).not.toHaveBeenCalled();
    expect(api.session).toHaveBeenCalledExactlyOnceWith("s1", "o2");
    expect(api.addService).toHaveBeenCalledExactlyOnceWith(
      "s1",
      "linear-1",
      "o2",
    );
  });

  // The page's link opens the vault, where the session can be changed.
  it("are made again when the person comes back to the page", async () => {
    const client = new QueryClient();
    api.session.mockResolvedValue(
      scout({
        services: [
          {
            id: "linear-1",
            kind: "app",
            name: "dana@example.com",
            app: "linear",
            shared: false,
          },
        ],
      }),
    );
    const first = await show(AFTER_SIGN_IN, { client });
    expect(screen.getByText(/can use Linear/)).toBeInTheDocument();
    first.unmount();
    await secondPasses();

    api.session.mockResolvedValue(scout());
    await show(AFTER_SIGN_IN, { client });
    expect(offer()).toBeInTheDocument();
    expect(screen.queryByText(/can use Linear/)).toBeNull();
  });
});
