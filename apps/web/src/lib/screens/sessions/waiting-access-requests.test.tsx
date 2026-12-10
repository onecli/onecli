// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccessRequest,
  AccessRequestListQuery,
  AnswerAccess,
} from "@/lib/api/v2-access-requests";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import type { App } from "@/lib/api/v2-apps";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";
import type { AddServiceStart } from "@/lib/screens/add-service/add-service-words";
import { stubMatchMedia } from "@/test/match-media";

const accessApi = vi.hoisted(() => ({
  list: vi.fn<
    (query: AccessRequestListQuery) => Promise<V2Page<AccessRequest>>
  >(),
  get: vi.fn<(id: string) => Promise<AccessRequest>>(),
  answer: vi.fn<(id: string, body: AnswerAccess) => Promise<AccessRequest>>(),
}));
vi.mock("@/lib/api/v2-access-requests", () => accessApi);
const sessionsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<AgentSession>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));
// The build's shared services, as the seam gives them. Empty: a build
// with no shared services.
const sharedSeam = vi.hoisted(() => ({
  options:
    [] as import("@/lib/screens/sessions/session-service-words").PickableService[],
}));
vi.mock("@private/vault-shared-services", () => ({
  useSharedServiceOptions: () => ({
    data: sharedSeam.options,
    isError: false,
    error: null,
  }),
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
    async (): Promise<V2Page<Pick<App, "id" | "name">>> => ({
      data: [{ id: "github", name: "GitHub" }],
      nextCursor: null,
    }),
  ),
}));
// The dialog has its own tests: here, only that it opens on what was asked.
vi.mock("@/lib/screens/add-service/add-service-dialog", () => ({
  AddServiceDialog: ({
    open,
    vault,
    start,
  }: {
    open: boolean;
    vault: { name: string };
    start?: AddServiceStart;
  }) =>
    open ? (
      <p>
        add service to {vault.name}: {JSON.stringify(start)}
      </p>
    ) : null,
}));

const { waitingAccessTitle } = await import("./access-request-words");
const { WaitingAccessRequests } = await import("./waiting-access-requests");
const { anAccessRequest, aSession } = await import("./session-fixtures");
const { V2ApiError } = await import("@/lib/api/v2-client");

const service = (id: string, name: string, app: string | null): Service =>
  aService({
    id,
    name,
    app,
    kind: app ? "app" : "api_key",
    hosts: app ? [] : ["api.acme.test"],
  });

const page = <T,>(data: T[]): V2Page<T> => ({ data, nextCursor: null });

/** A request that names what the vault lacked when the session asked. */
const lacking = (over: Partial<AccessRequest> = {}): AccessRequest =>
  anAccessRequest({ service: null, wanted: "github", ...over });

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "from the api",
    details: [],
    requestId: "req-7",
  });

const show = (props: { sessionId?: string; markedId?: string | null } = {}) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <WaitingAccessRequests
        orgId="o1"
        vault={{ id: "v1", name: "Engineering" }}
        {...props}
      />
    </QueryClientProvider>,
  );

const box = () =>
  screen.findByRole("region", { name: "Access requests waiting on you" });

beforeEach(() => {
  stubMatchMedia();
  // The Select's pointer handling, which jsdom does not have.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView = vi.fn();
  for (const fn of Object.values(accessApi)) fn.mockReset();
  accessApi.list.mockResolvedValue(page([anAccessRequest()]));
  accessApi.answer.mockResolvedValue(anAccessRequest({ status: "allowed" }));
  servicesApi.list.mockReset().mockResolvedValue(page<Service>([]));
  sessionsApi.get.mockReset().mockResolvedValue(aSession({ services: [] }));
  sharedSeam.options = [];
});

describe("access requests waiting on a person", () => {
  it("draws nothing when nothing waits", async () => {
    accessApi.list.mockResolvedValue(page<AccessRequest>([]));
    const { container } = show();
    await waitFor(() => expect(accessApi.list).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("asks only for what nobody answered yet, on this vault", async () => {
    show();
    await box();
    expect(accessApi.list).toHaveBeenCalledWith({
      vaultId: "v1",
      status: "pending",
    });
  });

  it("says who asks, for what, why and since when, with Deny and Allow", async () => {
    show();
    const card = within(await box());
    expect(
      card.getByRole("heading", { name: waitingAccessTitle(1) }),
    ).toBeInTheDocument();
    expect(card.getByRole("link", { name: "qa-7f3a" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/sessions/s1",
    );
    expect(card.getByText(/asks to use GitHub/)).toBeInTheDocument();
    expect(card.getByText("“To open the pull request.”")).toBeInTheDocument();
    expect(card.getByRole("button", { name: "Deny" })).toBeEnabled();
    expect(card.getByRole("button", { name: "Allow" })).toBeEnabled();
  });

  it("draws the session's name and its reason as text, never as markup", async () => {
    accessApi.list.mockResolvedValue(
      page([
        anAccessRequest({
          sessionName: '<img src=x onerror="alert(1)">',
          reason: "<a href='https://evil.test'>click</a>",
        }),
      ]),
    );
    show();
    const card = within(await box());
    expect(
      card.getByText("“<a href='https://evil.test'>click</a>”"),
    ).toBeInTheDocument();
    expect(document.querySelector("img[src='x']")).toBeNull();
    expect(document.querySelector("a[href*='evil.test']")).toBeNull();
  });

  it("words a request for more time by its length", async () => {
    accessApi.list.mockResolvedValue(
      page([
        anAccessRequest({
          kind: "time",
          service: null,
          wanted: null,
          moreSeconds: 2 * 60 * 60,
        }),
      ]),
    );
    show();
    expect(
      within(await box()).getByText(/asks for 2 hours more/),
    ).toBeInTheDocument();
  });

  it("Allow sends the answer alone and reads what waits again", async () => {
    show();
    await userEvent.click(
      within(await box()).getByRole("button", { name: "Allow" }),
    );
    await waitFor(() =>
      expect(accessApi.answer.mock.calls).toEqual([
        ["r1", { decision: "allow" }],
      ]),
    );
    await waitFor(() => expect(accessApi.list).toHaveBeenCalledTimes(2));
  });

  it("Deny sends the answer alone", async () => {
    show();
    await userEvent.click(
      within(await box()).getByRole("button", { name: "Deny" }),
    );
    await waitFor(() =>
      expect(accessApi.answer.mock.calls).toEqual([
        ["r1", { decision: "deny" }],
      ]),
    );
  });

  // GET /v2/access-requests?vault= answers 403 for a vault the person can
  // no longer use, 404 for one outside the organization.
  it.each([403, 404])(
    "draws nothing when the vault's requests are refused with %i",
    async (status) => {
      accessApi.list.mockRejectedValue(refusal(status));
      const { container } = show();
      await waitFor(() => expect(accessApi.list).toHaveBeenCalled());
      await waitFor(() => expect(container).toBeEmptyDOMElement());
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    },
  );

  it("offers to try again when the read fails for another reason", async () => {
    accessApi.list.mockRejectedValue(refusal(500));
    show();
    // The read is tried once more before it is called failed.
    const failed = await screen.findByRole("region", {
      name: "Access requests waiting on you",
    });
    expect(
      within(failed).getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
  });

  it("says a request someone else answered first, without the API's words", async () => {
    accessApi.answer.mockRejectedValue(refusal(409));
    show();
    const card = within(await box());
    await userEvent.click(card.getByRole("button", { name: "Allow" }));
    const alert = await card.findByRole("alert");
    expect(alert).toHaveTextContent(
      "This request was already answered, or it expired. Nothing was changed.",
    );
    expect(alert).toHaveTextContent("req-7");
    expect(alert).not.toHaveTextContent("from the api");
  });

  it("on a session's own page, shows only that session's, with its name not a link", async () => {
    accessApi.list.mockResolvedValue(
      page([
        anAccessRequest({ id: "r1", sessionId: "s1", sessionName: "mine" }),
      ]),
    );
    show({ sessionId: "s1" });
    const card = within(await box());
    expect(card.getByText("mine")).toBeInTheDocument();
    expect(card.queryByRole("link", { name: "mine" })).toBeNull();
    // The API picks the session's requests: nothing is sifted here, so a
    // request past the vault's first page is not missed.
    expect(accessApi.list.mock.calls).toEqual([
      [{ vaultId: "v1", sessionId: "s1", status: "pending" }],
    ]);
  });

  it("says a plus when the API has more than the page, never a whole count", async () => {
    accessApi.list.mockResolvedValue({
      data: [anAccessRequest({ id: "r1" }), anAccessRequest({ id: "r2" })],
      nextCursor: "c2",
    });
    show();
    expect(
      within(await box()).getByRole("heading", {
        name: "2+ access requests waiting on you",
      }),
    ).toBeInTheDocument();
    expect(waitingAccessTitle(1, true)).toBe(
      "1+ access requests waiting on you",
    );
    expect(waitingAccessTitle(1)).toBe("1 access request waiting on you");
  });

  it("marks the request a link named", async () => {
    accessApi.list.mockResolvedValue(
      page([anAccessRequest({ id: "r1" }), anAccessRequest({ id: "r2" })]),
    );
    show({ markedId: "r2" });
    const rows = within(await box()).getAllByRole("listitem");
    expect(rows[0]).not.toHaveAttribute("aria-current");
    expect(rows[1]).toHaveAttribute("aria-current", "true");
  });
});

describe("a request for what the vault lacked", () => {
  it("says the vault has none yet, and offers to add it in place of Allow", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    show();
    const card = within(await box());
    expect(
      await card.findByText("This vault has no GitHub yet."),
    ).toBeInTheDocument();
    expect(card.queryByRole("button", { name: "Allow" })).toBeNull();
    await userEvent.click(
      await card.findByRole("button", { name: "Add GitHub" }),
    );
    expect(
      screen.getByText('add service to Engineering: {"app":"github"}'),
    ).toBeInTheDocument();
    // Deny still works with nothing to give.
    expect(card.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("does not claim the vault lacks it before its services are read", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    servicesApi.list.mockReturnValue(new Promise(() => {}));
    show();
    const card = within(await box());
    expect(card.queryByText(/has no GitHub yet/)).toBeNull();
    expect(card.getByRole("button", { name: "Allow" })).toBeDisabled();
  });

  it("once the vault has one, Allow gives that service by its id", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    servicesApi.list.mockResolvedValue(
      page([service("svc9", "Acme GitHub", "github")]),
    );
    show();
    const card = within(await box());
    expect(
      await card.findByText("Allow gives it Acme GitHub."),
    ).toBeInTheDocument();
    await userEvent.click(card.getByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(accessApi.answer.mock.calls).toEqual([
        ["r1", { decision: "allow", serviceId: "svc9" }],
      ]),
    );
  });

  // The API counts the shared services the vault may use, and so does
  // the card: a vault whose only GitHub is shared has one to give.
  it("counts a shared service the vault may use", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    sharedSeam.options = [
      {
        ...service("sh1", "Company GitHub", "github"),
        shared: { usable: true },
      },
      {
        ...service("sh2", "Old GitHub", "github"),
        shared: { usable: false },
      },
    ];
    show();
    const card = within(await box());
    expect(
      await card.findByText("Allow gives it Company GitHub."),
    ).toBeInTheDocument();
    expect(card.queryByText(/has no GitHub yet/)).toBeNull();
    await userEvent.click(card.getByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(accessApi.answer.mock.calls).toEqual([
        ["r1", { decision: "allow", serviceId: "sh1" }],
      ]),
    );
  });

  it("leaves out a service the session lists already", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    servicesApi.list.mockResolvedValue(
      page([
        service("svc9", "Zed GitHub", "github"),
        service("svc8", "Acme GitHub", "github"),
      ]),
    );
    sessionsApi.get.mockResolvedValue(
      aSession({
        services: [
          {
            id: "svc8",
            name: "Acme GitHub",
            kind: "app",
            app: "github",
            shared: false,
          },
        ],
      }),
    );
    show();
    const card = within(await box());
    expect(
      await card.findByText("Allow gives it Zed GitHub."),
    ).toBeInTheDocument();
    expect(card.queryByRole("combobox")).toBeNull();
  });

  it("says so, with Try again, when what can be given cannot be read", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    servicesApi.list.mockRejectedValue(refusal(403));
    show();
    const card = within(await box());
    expect(await card.findByRole("alert")).toHaveTextContent(
      "Could not read what this session can be given.",
    );
    expect(card.getByRole("button", { name: "Allow" })).toBeDisabled();
    servicesApi.list.mockResolvedValue(page<Service>([]));
    await userEvent.click(card.getByRole("button", { name: "Try again" }));
    expect(
      await card.findByText("This vault has no GitHub yet."),
    ).toBeInTheDocument();
  });

  // The session's own read says what it lists already. When it fails the
  // card cannot know what is left to give, and says so like the other read.
  it("says so, with Try again, when the session cannot be read", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    servicesApi.list.mockResolvedValue(
      page([service("svc9", "Acme GitHub", "github")]),
    );
    sessionsApi.get.mockRejectedValue(refusal(403));
    show();
    const card = within(await box());
    expect(await card.findByRole("alert")).toHaveTextContent(
      "Could not read what this session can be given.",
    );
    expect(card.getByRole("button", { name: "Allow" })).toBeDisabled();
    sessionsApi.get.mockResolvedValue(aSession({ services: [] }));
    await userEvent.click(card.getByRole("button", { name: "Try again" }));
    expect(
      await card.findByText("Allow gives it Acme GitHub."),
    ).toBeInTheDocument();
    expect(card.queryByRole("alert")).toBeNull();
  });

  // One read lists 500 services at most. A vault with more may hold a
  // GitHub among the rest, so the card must not say it has none.
  it("does not claim the vault lacks it when the vault has more services than one read lists", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    servicesApi.list.mockResolvedValue({
      data: Array.from({ length: 500 }, (_, at) =>
        service(`k${String(at)}`, `Key ${String(at)}`, null),
      ),
      nextCursor: "more",
    });
    show();
    const card = within(await box());
    expect(
      await card.findByText(
        "This vault has too many services to check here. Give it one with Add service on the session's page.",
      ),
    ).toBeInTheDocument();
    expect(card.queryByText(/has no GitHub yet/)).toBeNull();
    expect(card.queryByRole("button", { name: "Add GitHub" })).toBeNull();
  });

  // A session drawn from a list's row names no service yet. Until its own
  // read answers, the card cannot know the session has this GitHub already.
  it("waits for the session's own read when only a list's row stands in for it", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    servicesApi.list.mockResolvedValue(
      page([service("svc9", "Acme GitHub", "github")]),
    );
    let answer: (session: AgentSession) => void = () => undefined;
    sessionsApi.get.mockReturnValue(
      new Promise<AgentSession>((resolve) => {
        answer = resolve;
      }),
    );
    const has = aSession({
      id: "s1",
      services: [
        {
          id: "svc9",
          name: "Acme GitHub",
          kind: "app",
          app: "github",
          shared: false,
        },
      ],
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // The vault's session list is cached: its row stands in for the session.
    const keys = queryKeysFor({}).v2;
    client.setQueryData(
      keys.agentSessions.list("v1", "live", "", null),
      page([has]),
    );
    // The vault's services are read already, so the card's first drawing
    // has them and only the session's own read is still out.
    client.setQueryData(keys.services.every("v1"), {
      services: [service("svc9", "Acme GitHub", "github")],
      truncated: false,
    });
    render(
      <QueryClientProvider client={client}>
        <WaitingAccessRequests
          orgId="o1"
          vault={{ id: "v1", name: "Engineering" }}
        />
      </QueryClientProvider>,
    );
    const card = within(await box());
    await waitFor(() => expect(sessionsApi.get).toHaveBeenCalled());
    // Nothing is offered on the row's word: it lists no service.
    expect(card.queryByText("Allow gives it Acme GitHub.")).toBeNull();
    expect(card.queryByText(/has no GitHub yet/)).toBeNull();
    expect(card.getByRole("button", { name: "Allow" })).toBeDisabled();
    answer(has);
    // The session has the vault's one GitHub already: nothing is left.
    expect(
      await card.findByText("This vault has no GitHub yet."),
    ).toBeInTheDocument();
    expect(card.queryByText("Allow gives it Acme GitHub.")).toBeNull();
  });

  it("when the vault has two, Allow waits for the person to choose which", async () => {
    accessApi.list.mockResolvedValue(page([lacking()]));
    servicesApi.list.mockResolvedValue(
      page([
        service("svc9", "Zed GitHub", "github"),
        service("svc8", "Acme GitHub", "github"),
      ]),
    );
    show();
    const card = within(await box());
    const choose = await card.findByRole("combobox", {
      name: /This vault has 2 GitHub services/,
    });
    const allow = card.getByRole("button", { name: "Allow" });
    expect(allow).toBeDisabled();
    await userEvent.click(choose);
    await userEvent.click(
      await screen.findByRole("option", { name: "Zed GitHub" }),
    );
    expect(allow).toBeEnabled();
    await userEvent.click(allow);
    await waitFor(() =>
      expect(accessApi.answer.mock.calls).toEqual([
        ["r1", { decision: "allow", serviceId: "svc9" }],
      ]),
    );
  });

  it("says to choose when the API still asks which service", async () => {
    accessApi.answer.mockRejectedValue(refusal(422));
    show();
    const card = within(await box());
    await userEvent.click(card.getByRole("button", { name: "Allow" }));
    expect(await card.findByRole("alert")).toHaveTextContent(
      "Choose which service to give it, then allow again.",
    );
  });
});
