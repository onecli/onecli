// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OldLinkReads } from "./old-workspace-redirect";

const nav = vi.hoisted(() => ({
  pathname: "/w/v1",
  search: "",
  replace: vi.fn<(href: string) => void>(),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));

const api = vi.hoisted(() => ({
  me: vi.fn<OldLinkReads["me"]>(),
  vault: vi.fn<OldLinkReads["vault"]>(),
  agent: vi.fn<OldLinkReads["agent"]>(),
  isApp: vi.fn<OldLinkReads["isApp"]>(),
}));
vi.mock("@/lib/api/old-links", () => ({ oldLinkReads: api }));

const { OldWorkspaceLink } = await import("./old-workspace-link");
const { queryKeysFor } = await import("@/lib/api/keys");
// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

const show = (pathname: string, search = "") => {
  nav.pathname = pathname;
  nav.search = search;
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <OldWorkspaceLink />
    </QueryClientProvider>,
  );
  return client;
};

const member = () =>
  api.me.mockResolvedValue({
    organizationIds: ["o1"],
    activeOrganizationId: "o1",
  });

afterEach(() => {
  cleanup();
  nav.replace.mockReset();
  for (const read of Object.values(api)) read.mockReset();
});

describe("OldWorkspaceLink", () => {
  it("shows a skeleton and goes nowhere while the lookup runs", () => {
    api.me.mockReturnValue(new Promise(() => {}));
    show("/w/v1");
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it("replaces the address with the vault's, built from the API's ids", async () => {
    member();
    api.vault.mockResolvedValue({ status: 200, id: "vault-from-api" });
    const client = show("/w/asked/activity");
    await waitFor(() =>
      expect(nav.replace).toHaveBeenCalledWith(
        "/o/o1/v/vault-from-api?tab=activity",
      ),
    );
    expect(nav.replace).toHaveBeenCalledTimes(1);
    // Still the skeleton: the next page is on its way.
    expect(screen.queryByRole("heading", { name: "Not found" })).toBeNull();
    expect(
      client.getQueryData(queryKeys.v2.oldLink("/w/asked/activity")),
    ).toEqual({ kind: "go", href: "/o/o1/v/vault-from-api?tab=activity" });
  });

  // The gateway's `app_not_connected` link, the link `onecli request` prints.
  it("sends an agent's connect link to the app's connect, in the API's vault", async () => {
    member();
    api.vault.mockResolvedValue({ status: 200, id: "v1" });
    api.isApp.mockResolvedValue(true);
    show(
      "/w/v1/connections",
      "connect=gmail&source=agent&agent_name=linux-0a9&agent_id=ag-1",
    );
    await waitFor(() =>
      expect(nav.replace).toHaveBeenCalledWith(
        "/app-connect/gmail?workspaceId=v1&settingsOrg=o1&agent_id=ag-1&agent_name=linux-0a9",
      ),
    );
    expect(api.isApp).toHaveBeenCalledWith("gmail", "o1");
  });

  it("lands on the vault for a connect value that is not an app id", async () => {
    member();
    api.vault.mockResolvedValue({ status: 200, id: "v1" });
    show("/w/v1/connections", "connect=%2F%2Fevil.example");
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/o/o1/v/v1"));
    expect(api.isApp).not.toHaveBeenCalled();
  });

  it("shows not found, and goes nowhere, for a vault no organization answers for", async () => {
    member();
    api.vault.mockResolvedValue({ status: 404 });
    show("/w/v1");
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeDefined();
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it("shows the same not found when a read fails, with one attempt", async () => {
    member();
    api.vault.mockResolvedValue({ status: 500 });
    show("/w/v1");
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeDefined();
    expect(api.vault).toHaveBeenCalledTimes(1);
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it("never navigates to a value from the URL", async () => {
    member();
    api.vault.mockResolvedValue({ status: 404 });
    show("/w/%2F%2Fevil.example/agents/%2F%2Fevil.example");
    await screen.findByRole("heading", { name: "Not found" });
    expect(nav.replace).not.toHaveBeenCalled();
  });

  // No leak of whether a vault exists: a vault that is not there, one the
  // person cannot use and a lookup that fails look the same on screen and
  // put the same questions to the API, in the same order.
  const outcome = async (answer: { status: number }) => {
    api.me.mockResolvedValue({
      organizationIds: ["o1"],
      activeOrganizationId: "o1",
    });
    api.vault.mockResolvedValue(answer);
    show("/w/asked/agents/ag1");
    await screen.findByRole("heading", { name: "Not found" });
    const seen = {
      me: api.me.mock.calls.length,
      vault: api.vault.mock.calls,
      agent: api.agent.mock.calls,
      replaced: nav.replace.mock.calls.length,
      body: document.body.innerHTML,
    };
    cleanup();
    for (const read of Object.values(api)) read.mockReset();
    nav.replace.mockReset();
    return seen;
  };

  it("answers an unknown, a refused and a failed vault the same way", async () => {
    const unknown = await outcome({ status: 404 });
    const refused = await outcome({ status: 403 });
    const failed = await outcome({ status: 500 });
    expect(refused).toEqual(unknown);
    expect(failed).toEqual(unknown);
    expect(unknown.vault).toEqual([["asked", "o1"]]);
    expect(unknown.agent).toEqual([]);
    expect(unknown.replaced).toBe(0);
  });

  it("asks every organization the same way for an unknown and a refused vault", async () => {
    const run = async (status: number) => {
      api.me.mockResolvedValue({
        organizationIds: ["o1", "o2"],
        activeOrganizationId: "o2",
      });
      api.vault.mockResolvedValue({ status });
      show("/w/asked");
      await screen.findByRole("heading", { name: "Not found" });
      const calls = api.vault.mock.calls.map((call) => [...call]);
      cleanup();
      for (const read of Object.values(api)) read.mockReset();
      return calls;
    };
    const unknown = await run(404);
    expect(await run(403)).toEqual(unknown);
    expect(unknown).toEqual([
      ["asked", "o2"],
      ["asked", "o1"],
    ]);
  });
});
