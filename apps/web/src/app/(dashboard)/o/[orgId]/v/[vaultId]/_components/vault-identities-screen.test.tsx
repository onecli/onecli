// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type {
  Identity,
  IdentityChange,
  IdentityKind,
} from "@/lib/api/v2-identities";
import type { Vault } from "@/lib/api/v2-vaults";
import { stubMatchMedia } from "@/test/match-media";

// The address the screen reads and moves. Its two ways to move are kept
// apart: the router loads a page, the shallow pair moves in place.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(
    nav,
    "/o/o1/v/v1/identities",
  ),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const api = vi.hoisted(() => ({
  listOfVault:
    vi.fn<
      (
        vaultId: string,
        query: { kind: IdentityKind; cursor?: string | null },
      ) => Promise<V2Page<Identity>>
    >(),
  change: vi.fn<(id: string, change: IdentityChange) => Promise<Identity>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-identities", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-identities")>()),
  ...api,
}));

const { VaultIdentitiesScreen } = await import("./vault-identities-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aComputer, anIdentity } =
  await import("@/lib/screens/identities/identity-fixtures");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { toast } = await import("sonner");

const page = <T,>(data: T[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "from the api",
    details: [],
    requestId: "req-7",
  });

/** What each of the vault's two lists answers. */
const lists = (
  identities: V2Page<Identity> | Error,
  computers: V2Page<Identity> | Error = page<Identity>([]),
) =>
  api.listOfVault.mockImplementation(async (_, { kind }) => {
    const answer = kind === "vault" ? identities : computers;
    if (answer instanceof Error) throw answer;
    return answer;
  });

const show = (search = "") => {
  nav.start(search);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, retryDelay: 0 } },
        })
      }
    >
      <VaultIdentitiesScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
};

const computersSection = () =>
  within(
    screen.getByRole("region", {
      name: "Computers of people who can use this vault",
    }),
  );

beforeEach(() => {
  stubMatchMedia();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  for (const fn of Object.values(api)) fn.mockReset();
  vaultsApi.get.mockReset().mockResolvedValue(aVault({ canManage: true }));
  lists(page<Identity>([]));
  nav.reset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

describe("a vault's Identities", () => {
  it("lists the vault's identities, then the computers of its people, as two reads", async () => {
    lists(
      page([
        anIdentity(),
        anIdentity({
          id: "idn2",
          name: "deploy-box",
          description: null,
          paused: true,
          liveSessionCount: 0,
          authKeyCount: 0,
          lastUsedAt: null,
          createdBy: { person: "Dana Levi", keyName: "ci-deploy" },
        }),
      ]),
      page([aComputer()]),
    );
    show();
    expect(
      await screen.findByRole("heading", { name: "Identities", level: 1 }),
    ).toBeVisible();
    const first = within(
      (await screen.findByRole("link", { name: "ci-runner" })).closest("tr") ??
        document.body,
    );
    expect(screen.getByRole("link", { name: "ci-runner" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/identities/idn1",
    );
    expect(first.getByText("Runs the nightly build")).toBeInTheDocument();
    expect(first.getByText("Dana Levi")).toBeInTheDocument();
    const second = within(
      screen.getByRole("link", { name: "deploy-box" }).closest("tr") ??
        document.body,
    );
    expect(second.getByText("Paused")).toBeInTheDocument();
    expect(second.getByText("Never used")).toBeInTheDocument();
    expect(
      second.getByText("Dana Levi, with the key ci-deploy"),
    ).toBeInTheDocument();

    // The computers, with whose each is. A computer has no page: no link.
    const computers = computersSection();
    expect(computers.getByText("dana-mbp")).toBeVisible();
    expect(
      computers.getByRole("columnheader", { name: "Person" }),
    ).toBeInTheDocument();
    expect(computers.queryByRole("link")).toBeNull();

    expect(api.listOfVault.mock.calls).toEqual(
      expect.arrayContaining([
        ["v1", { kind: "vault", cursor: null }],
        ["v1", { kind: "computer", cursor: null }],
      ]),
    );
    expect(api.listOfVault).toHaveBeenCalledTimes(2);
  });

  it("marks an identity nothing has used for 90 days", async () => {
    lists(page([anIdentity({ lastUsedAt: "2020-01-01T00:00:00.000Z" })]));
    show();
    expect(await screen.findByText("Unused for 90 days")).toBeVisible();
  });

  it("offers New identity to whoever manages the vault, in the header and in the empty list", async () => {
    show();
    expect(await screen.findByText("No identities yet")).toBeVisible();
    const buttons = screen.getAllByRole("button", { name: "New identity" });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1] ?? document.body);
    expect(
      within(await screen.findByRole("dialog")).getByRole("heading", {
        name: "New identity",
      }),
    ).toBeVisible();
  });

  it("has no New identity for a person who cannot manage the vault, who still sees the list", async () => {
    vaultsApi.get.mockResolvedValue(aVault({ canManage: false }));
    lists(page([anIdentity({ canChange: false })]));
    show();
    expect(
      await screen.findByRole("link", { name: "ci-runner" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "New identity" })).toBeNull();
  });

  it("says who can make one, in the empty list of a person who cannot", async () => {
    vaultsApi.get.mockResolvedValue(aVault({ canManage: false }));
    show();
    expect(
      await screen.findByText(
        "Whoever manages this vault can make one for a CI job, a server or a sandbox.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "New identity" })).toBeNull();
  });

  it("draws no computers section while the vault's people have none", async () => {
    lists(page([anIdentity()]));
    show();
    await screen.findByRole("link", { name: "ci-runner" });
    await waitFor(() => expect(api.listOfVault).toHaveBeenCalledTimes(2));
    expect(
      screen.queryByRole("heading", {
        name: "Computers of people who can use this vault",
      }),
    ).toBeNull();
  });

  it("a failed read of the identities is an error block with its request id, and Try again", async () => {
    lists(refusal(500));
    show();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this vault's identities");
    expect(alert).toHaveTextContent("req-7");
    lists(page([anIdentity()]));
    await userEvent.click(
      within(alert).getByRole("button", { name: /Try again/ }),
    );
    expect(
      await screen.findByRole("link", { name: "ci-runner" }),
    ).toBeVisible();
  });

  it("a failed read of the computers says so, and leaves the identities on screen", async () => {
    lists(page([anIdentity()]), refusal(500));
    show();
    expect(
      await screen.findByRole("link", { name: "ci-runner" }),
    ).toBeVisible();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load the computers of this vault’s people.",
    );
  });

  it("a vault the person cannot see is Not found, and neither list is asked for", async () => {
    vaultsApi.get.mockRejectedValue(refusal(404));
    show();
    expect(await screen.findByText(/not found/i)).toBeVisible();
    expect(api.listOfVault).not.toHaveBeenCalled();
  });
});

describe("a vault's Identities: each list's own page", () => {
  it("reads each list at the page its own part of the address names", async () => {
    lists(page([anIdentity()]), page([aComputer()]));
    show("?cursor=i2&computers=c2");
    await screen.findByRole("link", { name: "ci-runner" });
    await waitFor(() => expect(api.listOfVault).toHaveBeenCalledTimes(2));
    expect(api.listOfVault.mock.calls).toEqual(
      expect.arrayContaining([
        ["v1", { kind: "vault", cursor: "i2" }],
        ["v1", { kind: "computer", cursor: "c2" }],
      ]),
    );
  });

  it("Next moves one list in place, and keeps the other where it is", async () => {
    lists(page([anIdentity()], "i2"), page([aComputer()], "c2"));
    show("?computers=c1");
    await screen.findByRole("link", { name: "ci-runner" });
    const next = within(
      await screen.findByRole("navigation", { name: "Pages of identities" }),
    ).getByRole("link", { name: "Go to next page" });
    expect(next).toHaveAttribute(
      "href",
      "/o/o1/v/v1/identities?cursor=i2&computers=c1",
    );
    await userEvent.click(next);
    // A page of a list: Back returns to it, and no page is loaded.
    expect(nav.shallow.push).toHaveBeenCalledWith(
      "/o/o1/v/v1/identities?cursor=i2&computers=c1",
    );
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
  });

  it("a cursor the API no longer takes is a dead link back to the first page", async () => {
    lists(refusal(400));
    show("?cursor=gone");
    expect(await screen.findByText("Nothing on this page")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Go to the first page" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/identities");
  });

  // The computers list at a later page: a dead link and a failure each
  // say so, and neither is drawn as rows that load for ever.
  it("a computers cursor the API no longer takes is a dead link that keeps the identities' page", async () => {
    lists(page([anIdentity()]), refusal(400));
    show("?cursor=i2&computers=gone");
    await screen.findByRole("link", { name: "ci-runner" });
    const section = computersSection();
    expect(await section.findByText("Nothing on this page")).toBeVisible();
    expect(
      section.getByRole("link", { name: "Go to the first page" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/identities?cursor=i2");
    expect(screen.queryByText("Loading computers")).toBeNull();
  });

  it("a later page of computers that fails says so, and Try again reads it again", async () => {
    lists(page([anIdentity()]), refusal(500));
    show("?computers=c2");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not load the computers of this vault’s people.",
    );
    expect(alert).toHaveTextContent("req-7");
    expect(screen.queryByText("Loading computers")).toBeNull();

    lists(page([anIdentity()]), page([aComputer()]));
    await userEvent.click(
      within(alert).getByRole("button", { name: "Try again" }),
    );
    await waitFor(() =>
      expect(computersSection().getByText("dana-mbp")).toBeVisible(),
    );
    expect(api.listOfVault).toHaveBeenLastCalledWith("v1", {
      kind: "computer",
      cursor: "c2",
    });
  });
});

describe("a vault's Identities: its people's computers", () => {
  it("has a menu only on the computers the API lets this person change", async () => {
    lists(
      page<Identity>([]),
      page([
        aComputer({ canChange: true }),
        aComputer({
          id: "cmp2",
          name: "noa-laptop",
          owner: { id: "u2", name: "Noa Bar", email: "noa@example.com" },
          canChange: false,
        }),
      ]),
    );
    show();
    expect(
      await screen.findByRole("button", {
        name: "More actions for dana-mbp",
      }),
    ).toBeVisible();
    expect(computersSection().getByText("noa-laptop")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "More actions for noa-laptop" }),
    ).toBeNull();
  });

  it("removes a computer through the identity's own address, after asking", async () => {
    lists(page<Identity>([]), page([aComputer({ liveSessionCount: 2 })]));
    api.remove.mockResolvedValue(undefined);
    show();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "More actions for dana-mbp",
      }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Remove" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(
        "Its 2 live sessions end, and its auth keys stop working. The next onecli login on that computer makes it again.",
      ),
    ).toBeInTheDocument();
    expect(api.remove).not.toHaveBeenCalled();
    lists(page<Identity>([]));
    await userEvent.click(
      dialog.getByRole("button", { name: "Remove computer" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.remove.mock.calls).toEqual([["cmp1"]]);
    expect(toast.success).toHaveBeenCalledWith("Computer removed");
  });

  // No second Turn on while the first runs: the menu waits for it.
  it("holds a computer's menu while its Turn on runs, and no other's", async () => {
    lists(
      page<Identity>([]),
      page([
        aComputer({ paused: true }),
        aComputer({ id: "cmp2", name: "ada-mbp", paused: true }),
      ]),
    );
    api.change.mockReturnValue(new Promise(() => {}));
    show();
    const menu = await screen.findByRole("button", {
      name: "More actions for dana-mbp",
    });
    await userEvent.click(menu);
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Turn on" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "More actions for dana-mbp" }),
      ).toBeDisabled(),
    );
    expect(
      screen.getByRole("button", { name: "More actions for ada-mbp" }),
    ).toBeEnabled();
    expect(api.change).toHaveBeenCalledTimes(1);
  });

  it("Cancel in Remove gives the keyboard back to the computer's menu", async () => {
    lists(page<Identity>([]), page([aComputer()]));
    show();
    const menu = await screen.findByRole("button", {
      name: "More actions for dana-mbp",
    });
    await userEvent.click(menu);
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Remove" }),
    );
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(menu).toHaveFocus());
    expect(api.remove).not.toHaveBeenCalled();
  });

  it("a refused Turn on says why, in a toast: no dialog asked first", async () => {
    lists(page<Identity>([]), page([aComputer({ paused: true })]));
    api.change.mockRejectedValue(refusal(403));
    show();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "More actions for dana-mbp",
      }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Turn on" }),
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "You do not have permission to change this computer.",
      ),
    );
    expect(api.change.mock.calls).toEqual([["cmp1", { paused: false }]]);
  });
});
