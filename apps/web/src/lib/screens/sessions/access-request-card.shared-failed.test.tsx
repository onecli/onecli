// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccessRequest,
  AccessRequestListQuery,
} from "@/lib/api/v2-access-requests";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import type { App } from "@/lib/api/v2-apps";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";
import { stubMatchMedia } from "@/test/match-media";

/**
 * A request for what the vault lacked, when the organization's shared
 * services cannot be read. One of them may answer it, so the card must
 * not say the vault has none: a failed read is not "none".
 */

const accessApi = vi.hoisted(() => ({
  list: vi.fn<
    (query: AccessRequestListQuery) => Promise<V2Page<AccessRequest>>
  >(),
}));
vi.mock("@/lib/api/v2-access-requests", () => accessApi);
const sessionsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<AgentSession>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));
// The build's shared services, as the seam gives them when their read
// failed.
vi.mock("@private/vault-shared-services", () => ({
  useSharedServiceOptions: () => ({
    data: undefined,
    isError: true,
    error: new Error("no"),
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
vi.mock("@/lib/screens/add-service/add-service-dialog", () => ({
  AddServiceDialog: () => null,
}));

const { WaitingAccessRequests } = await import("./waiting-access-requests");
const { anAccessRequest, aSession } = await import("./session-fixtures");

const page = <T,>(data: T[]): V2Page<T> => ({ data, nextCursor: null });

const show = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <WaitingAccessRequests
        orgId="o1"
        vault={{ id: "v1", name: "Engineering" }}
      />
    </QueryClientProvider>,
  );

const card = async () =>
  within(
    await screen.findByRole("region", {
      name: "Access requests waiting on you",
    }),
  );

beforeEach(() => {
  stubMatchMedia();
  accessApi.list
    .mockReset()
    .mockResolvedValue(
      page([anAccessRequest({ service: null, wanted: "github" })]),
    );
  sessionsApi.get.mockReset().mockResolvedValue(aSession({ services: [] }));
  servicesApi.list.mockReset().mockResolvedValue(page<Service>([]));
});

describe("a request for what the vault lacked, with the shared services unread", () => {
  it("does not say the vault has none: no Add, and Allow is off", async () => {
    show();
    const box = await card();
    expect(await box.findByRole("alert")).toHaveTextContent(
      "Could not load the services your organization shares with this vault, so one of them may answer this. Reload the page to try again.",
    );
    expect(box.queryByText("This vault has no GitHub yet.")).toBeNull();
    expect(box.queryByRole("button", { name: "Add GitHub" })).toBeNull();
    expect(box.getByRole("button", { name: "Allow" })).toBeDisabled();
    expect(box.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  // A vault with more services than one read lists says that, once: the
  // person is sent to the session's page either way.
  it("says only that the vault has too many to check when its own list is cut", async () => {
    servicesApi.list.mockResolvedValue({
      data: Array.from({ length: 500 }, (_, n) =>
        aService({
          id: `key-${n}`,
          name: `Key ${n}`,
          app: null,
          kind: "api_key",
          hosts: ["api.acme.test"],
        }),
      ),
      nextCursor: "more",
    });
    show();
    const box = await card();
    expect(
      await box.findByText(/This vault has too many services to check here/),
    ).toBeInTheDocument();
    expect(box.queryByRole("alert")).toBeNull();
    expect(box.queryByText("This vault has no GitHub yet.")).toBeNull();
    expect(box.getByRole("button", { name: "Allow" })).toBeDisabled();
  });

  it("still gives one of the vault's own that answers it", async () => {
    servicesApi.list.mockResolvedValue(
      page([
        aService({ id: "svc7", name: "GitHub", app: "github", kind: "app" }),
      ]),
    );
    show();
    const box = await card();
    expect(await box.findByRole("button", { name: "Allow" })).toBeEnabled();
    expect(box.queryByRole("alert")).toBeNull();
    expect(box.queryByText("This vault has no GitHub yet.")).toBeNull();
  });
});
