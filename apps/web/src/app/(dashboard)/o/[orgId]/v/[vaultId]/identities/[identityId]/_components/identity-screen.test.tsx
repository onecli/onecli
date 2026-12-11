// @vitest-environment jsdom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type {
  AuthKey,
  CreatedAuthKey,
  Identity,
  IdentityChange,
  NewAuthKey,
} from "@/lib/api/v2-identities";
import type {
  AgentSessionListQuery,
  AgentSessionSummary,
} from "@/lib/api/v2-agent-sessions";
import { held } from "@/test/held";
import { stubMatchMedia } from "@/test/match-media";

// The address the screen reads and moves. Its two ways to move are kept
// apart: the router loads a page, the shallow pair moves in place.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(
    nav,
    "/o/o1/v/v1/identities/idn1",
  ),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/api-fetch", async (original) => ({
  ...(await original<typeof import("@/lib/api-fetch")>()),
  API_ORIGIN: "https://api.example.test",
}));

const api = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Identity>>(),
  change: vi.fn<(id: string, change: IdentityChange) => Promise<Identity>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  listAuthKeys:
    vi.fn<(id: string, cursor?: string | null) => Promise<V2Page<AuthKey>>>(),
  createAuthKey:
    vi.fn<(id: string, authKey: NewAuthKey) => Promise<CreatedAuthKey>>(),
  revokeAuthKey:
    vi.fn<
      (
        id: string,
        keyId: string,
        options: { endSessions: boolean },
      ) => Promise<void>
    >(),
}));
vi.mock("@/lib/api/v2-identities", () => api);

// The page starts its sessions read itself, beside the identity's.
const sessionsApi = vi.hoisted(() => ({
  list: vi.fn<
    (query: AgentSessionListQuery) => Promise<V2Page<AgentSessionSummary>>
  >(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));

// The list of sessions has its own tests: here, only whose it shows, and
// that this page cannot start one.
vi.mock("@/lib/screens/sessions/session-list", () => ({
  SessionList: (props: {
    vaultId: string;
    identityId?: string;
    start?: unknown;
    place: { state: string };
    hrefOf: (place: {
      state: "live" | "ended";
      q: string;
      cursor: string | null;
    }) => string;
  }) => (
    <p>
      {props.place.state} sessions of {props.identityId} on {props.vaultId}
      {props.start ? ", with a start button" : ""}
      <a href={props.hrefOf({ state: "ended", q: "a b", cursor: "c2" })}>
        a later place
      </a>
    </p>
  ),
}));

const { IdentityScreen } = await import("./identity-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aComputer, anAuthKey, anIdentity } =
  await import("@/lib/screens/identities/identity-fixtures");
const { toast } = await import("sonner");

// Built from parts: a scanner reads the shape, not the word "planted".
const PLANTED = ["oc", "auth", "planted0123", "planted0123456789"].join("_");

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

/** The client of the page last shown. */
let client: QueryClient;

const show = (search = "", vaultId = "v1") => {
  nav.start(search);
  client = new QueryClient({
    // Fresh for 30 s, as the app's own client: a read two components
    // share is asked for once.
    defaultOptions: {
      queries: { retry: false, retryDelay: 0, staleTime: 30_000 },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <IdentityScreen orgId="o1" vaultId={vaultId} identityId="idn1" />
    </QueryClientProvider>,
  );
};

const never = <T,>() => new Promise<T>(() => {});

const authKeys = async () =>
  within(await screen.findByRole("region", { name: "Auth keys" }));

/** A write's answer, and what the page reads when it asks again after. */
const changesTo = (changed: Identity) => {
  api.change.mockImplementation(async () => {
    api.get.mockResolvedValue(changed);
    return changed;
  });
};

beforeEach(() => {
  stubMatchMedia();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  for (const fn of Object.values(api)) fn.mockReset();
  api.get.mockResolvedValue(anIdentity());
  api.listAuthKeys.mockResolvedValue(page([anAuthKey()]));
  sessionsApi.list.mockReset().mockResolvedValue(page([]));
  nav.reset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

describe("an identity's page", () => {
  it("shows its name, state, description, who made it, its auth keys and its sessions", async () => {
    show();
    expect(
      await screen.findByRole("heading", { name: "ci-runner", level: 1 }),
    ).toBeVisible();
    expect(screen.getByText("On")).toBeVisible();
    expect(screen.getByText("Runs the nightly build")).toBeVisible();
    expect(screen.getByText(/Made by Dana Levi on/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Identities" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/identities",
    );
    expect(await (await authKeys()).findByText("First key")).toBeVisible();
    expect(screen.getByText("live sessions of idn1 on v1")).toBeVisible();
    expect(api.get.mock.calls).toEqual([["idn1"]]);
  });

  // Opened cold (a reload, a pasted address, a "Started by" link), the
  // sections' reads start beside the identity's, not after it.
  it("asks for its auth keys and its sessions before the identity has answered, once each", async () => {
    let answer: (identity: Identity) => void = () => {};
    api.get.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    show("?status=ended&q=nightly");
    await screen.findByText("Loading identity");
    expect(api.listAuthKeys.mock.calls).toEqual([["idn1", null]]);
    expect(sessionsApi.list.mock.calls).toEqual([
      [
        {
          vaultId: "v1",
          identityId: "idn1",
          status: "ended",
          q: "nightly",
          cursor: null,
        },
      ],
    ]);

    answer(anIdentity());
    expect(await (await authKeys()).findByText("First key")).toBeVisible();
    expect(api.listAuthKeys).toHaveBeenCalledTimes(1);
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
  });

  it("reads its sessions' place from the address", async () => {
    show("?status=ended");
    expect(
      await screen.findByText("ended sessions of idn1 on v1"),
    ).toBeVisible();
  });

  it("links its sessions' other places to its own page", async () => {
    show();
    expect(
      await screen.findByRole("link", { name: "a later place" }),
    ).toHaveAttribute(
      "href",
      "/o/o1/v/v1/identities/idn1?status=ended&cursor=c2&q=a+b",
    );
  });

  // An identity never changes vault: the address was typed by hand.
  it("an identity of another vault is Not found", async () => {
    show("", "v2");
    expect(await screen.findByText(/not found/i)).toBeVisible();
    expect(screen.queryByText("ci-runner")).toBeNull();
    expect(screen.queryByText("First key")).toBeNull();
  });

  it("a person's computer has no page here", async () => {
    api.get.mockResolvedValue(aComputer({ id: "idn1" }));
    show();
    expect(await screen.findByText(/not found/i)).toBeVisible();
  });

  it("an identity the API will not answer for is Not found, another failure an error with Try again", async () => {
    api.get.mockRejectedValue(refusal(404));
    const first = show();
    expect(await screen.findByText(/not found/i)).toBeVisible();
    first.unmount();

    api.get.mockRejectedValue(refusal(500));
    show();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this identity");
    expect(alert).toHaveTextContent("req-7");

    api.get.mockResolvedValue(anIdentity());
    await userEvent.click(
      within(alert).getByRole("button", { name: "Try again" }),
    );
    expect(
      await screen.findByRole("heading", { name: "ci-runner", level: 1 }),
    ).toBeVisible();
  });

  it("says what a pause stops, and marks an identity nothing has used for 90 days", async () => {
    api.get.mockResolvedValue(
      anIdentity({ paused: true, lastUsedAt: "2020-01-01T00:00:00.000Z" }),
    );
    show();
    expect(await screen.findByText("Paused")).toBeVisible();
    expect(
      screen.getByText(
        "Its auth keys are refused and its agent sessions are paused until it is turned on.",
      ),
    ).toBeVisible();
    expect(screen.getByText("Unused for 90 days")).toBeVisible();
  });

  it("an identity that is on and in use has neither", async () => {
    api.get.mockResolvedValue(
      anIdentity({ lastUsedAt: new Date().toISOString() }),
    );
    show();
    await screen.findByRole("heading", { name: "ci-runner", level: 1 });
    expect(screen.queryByText(/until it is turned on\.$/)).toBeNull();
    expect(screen.queryByText("Unused for 90 days")).toBeNull();
  });

  it("has no button that writes for a person the API does not let change it", async () => {
    api.get.mockResolvedValue(anIdentity({ canChange: false }));
    show();
    await screen.findByRole("heading", { name: "ci-runner", level: 1 });
    expect(await (await authKeys()).findByText("First key")).toBeVisible();
    for (const name of [
      "Pause",
      "Delete",
      "New auth key",
      "Rename ci-runner",
      "Change description",
      /^Revoke/,
    ])
      expect(screen.queryByRole("button", { name })).toBeNull();
  });
});

describe("an identity's page: pause, turn on, delete", () => {
  it("pauses after asking, saying what stops", async () => {
    changesTo(anIdentity({ paused: true }));
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Pause" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByRole("heading", { name: "Pause ci-runner?" }),
    ).toBeVisible();
    expect(
      dialog.getByText(
        "Its auth keys are refused, and its 2 live sessions are paused until it is turned on again.",
      ),
    ).toBeInTheDocument();
    expect(api.change).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.change.mock.calls).toEqual([["idn1", { paused: true }]]);
    expect(toast.success).toHaveBeenCalledWith("Identity paused");
    expect(await screen.findByText("Paused")).toBeVisible();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeVisible();
  });

  // The write's own answer is drawn: no read has come back to say it.
  it("the page holds a pause's answer before any read has come back", async () => {
    api.change.mockImplementation(async () => {
      api.get.mockReturnValue(never());
      return anIdentity({ paused: true });
    });
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Pause" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Pause",
      }),
    );
    expect(await screen.findByText("Paused")).toBeInTheDocument();
    expect(screen.queryByText("On")).toBeNull();
  });

  it("Cancel in Pause gives the keyboard back to the Pause button", async () => {
    show();
    const pause = await screen.findByRole("button", { name: "Pause" });
    await userEvent.click(pause);
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(pause).toHaveFocus());
    expect(api.change).not.toHaveBeenCalled();
  });

  it("a refused Turn on says why, in a toast: no dialog asked first", async () => {
    api.get.mockResolvedValue(anIdentity({ paused: true }));
    api.change.mockRejectedValue(refusal(403));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Turn on" }),
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "You do not have permission to change this identity.",
      ),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeEnabled();
  });

  it("turns on at once, with no question", async () => {
    api.get.mockResolvedValue(anIdentity({ paused: true }));
    changesTo(anIdentity({ paused: false }));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Turn on" }),
    );
    await waitFor(() =>
      expect(api.change.mock.calls).toEqual([["idn1", { paused: false }]]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(toast.success).toHaveBeenCalledWith("Identity turned on");
    expect(await screen.findByRole("button", { name: "Pause" })).toBeVisible();
  });

  it("a refused pause stays open and says why", async () => {
    api.change.mockRejectedValue(refusal(403));
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Pause" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    await userEvent.click(dialog.getByRole("button", { name: "Pause" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "You do not have permission to change this identity.",
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("deletes after asking, then goes back to the list with no way Back", async () => {
    api.remove.mockResolvedValue(undefined);
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Delete" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByRole("heading", { name: "Delete ci-runner?" }),
    ).toBeVisible();
    expect(
      dialog.getByText(
        "Its 2 live sessions end, and its auth keys stop working. This cannot be undone.",
      ),
    ).toBeInTheDocument();
    expect(api.remove).not.toHaveBeenCalled();
    await userEvent.click(
      dialog.getByRole("button", { name: "Delete identity" }),
    );
    await waitFor(() =>
      expect(nav.router.replace).toHaveBeenCalledWith("/o/o1/v/v1/identities"),
    );
    expect(api.remove.mock.calls).toEqual([["idn1"]]);
    expect(toast.success).toHaveBeenCalledWith("Identity deleted");
  });

  // From the delete on, each of its reads would answer 404. The page
  // leaves for the list without asking one of them again, so it never
  // says the identity was not found.
  it("asks nothing more of a deleted identity on the way out, and never shows Not found", async () => {
    api.remove.mockImplementation(async () => {
      api.get.mockRejectedValue(refusal(404));
      api.listAuthKeys.mockRejectedValue(refusal(404));
      sessionsApi.list.mockRejectedValue(refusal(404));
    });
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Delete" }),
    );
    const said: boolean[] = [];
    const watch = new MutationObserver(() =>
      said.push(screen.queryByText("Not found") !== null),
    );
    watch.observe(document.body, { childList: true, subtree: true });
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete identity",
      }),
    );
    await waitFor(() => expect(nav.router.replace).toHaveBeenCalled());
    await screen.findByText("Loading identity");
    watch.disconnect();
    expect(said).not.toContain(true);
    expect(screen.queryByText("Not found")).toBeNull();
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.listAuthKeys).toHaveBeenCalledTimes(1);
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
  });

  it("a refused delete stays on the page", async () => {
    api.remove.mockRejectedValue(refusal(500));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Delete" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    await userEvent.click(
      dialog.getByRole("button", { name: "Delete identity" }),
    );
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "Could not remove the identity. It still works. Try again.",
    );
    expect(nav.router.replace).not.toHaveBeenCalled();
  });
});

describe("an identity's page: its name and description", () => {
  it("renames in place, and sends nothing for a name left as it was", async () => {
    changesTo(anIdentity({ name: "ci-runner-2" }));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Rename ci-runner" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(api.change).not.toHaveBeenCalled();

    await userEvent.click(
      await screen.findByRole("button", { name: "Rename ci-runner" }),
    );
    await userEvent.type(
      screen.getByRole("textbox", { name: "Identity name" }),
      "-2{Enter}",
    );
    await waitFor(() =>
      expect(api.change.mock.calls).toEqual([
        ["idn1", { name: "ci-runner-2" }],
      ]),
    );
    // The field closes after the save.
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Identity name" }),
      ).toBeNull(),
    );
    expect(
      await screen.findByRole("heading", { name: "ci-runner-2", level: 1 }),
    ).toBeVisible();
  });

  it("a name another identity has is said under the field, which stays open", async () => {
    api.change.mockRejectedValue(refusal(409));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Rename ci-runner" }),
    );
    await userEvent.type(
      screen.getByRole("textbox", { name: "Identity name" }),
      "x{Enter}",
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Another identity already has this name.",
    );
    expect(
      screen.getByRole("textbox", { name: "Identity name" }),
    ).toBeVisible();
  });

  it("an emptied description is saved as none", async () => {
    changesTo(anIdentity({ description: null }));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Change description" }),
    );
    await userEvent.clear(screen.getByRole("textbox", { name: "Description" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Save description" }),
    );
    await waitFor(() =>
      expect(api.change.mock.calls).toEqual([["idn1", { description: null }]]),
    );
    expect(
      await screen.findByRole("button", { name: "Add a description" }),
    ).toBeVisible();
  });
});

describe("an identity's page: its auth keys", () => {
  const openRevoke = async (name = "First key") => {
    await userEvent.click(
      await screen.findByRole("button", { name: `Revoke ${name}` }),
    );
    return within(await screen.findByRole("alertdialog"));
  };

  it("revokes without the box: the sessions the key started keep running", async () => {
    api.revokeAuthKey.mockResolvedValue(undefined);
    show();
    const dialog = await openRevoke();
    expect(
      dialog.getByRole("heading", { name: "Revoke “First key”?" }),
    ).toBeVisible();
    expect(
      dialog.getByRole("checkbox", {
        name: "Also end the sessions started with this key",
      }),
    ).not.toBeChecked();
    // What happens to its sessions is said once, by the box as it stands.
    expect(
      dialog.getByText(
        "They keep running until they end or someone ends them.",
      ),
    ).toBeVisible();
    expect(dialog.queryByText(/keep running\. This cannot/)).toBeNull();
    expect(dialog.queryByText("Their tokens stop working at once.")).toBeNull();
    expect(api.revokeAuthKey).not.toHaveBeenCalled();
    await userEvent.click(
      dialog.getByRole("button", { name: "Revoke auth key" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.revokeAuthKey.mock.calls).toEqual([
      ["idn1", "ak1", { endSessions: false }],
    ]);
    expect(toast.success).toHaveBeenCalledWith("Auth key revoked");
  });

  it("revokes with the box: asks for its sessions to end too, and the next key starts unticked", async () => {
    const second = anAuthKey({ id: "ak2", name: "Second key" });
    // The revoked key is gone from the next read.
    api.revokeAuthKey.mockImplementation(async () => {
      api.listAuthKeys.mockResolvedValue(page([second]));
    });
    api.listAuthKeys.mockResolvedValue(page([anAuthKey(), second]));
    show();
    const dialog = await openRevoke();
    await userEvent.click(
      dialog.getByRole("checkbox", {
        name: "Also end the sessions started with this key",
      }),
    );
    expect(
      dialog.getByText("Their tokens stop working at once."),
    ).toBeVisible();
    expect(dialog.queryByText(/keep running/)).toBeNull();
    await userEvent.click(
      dialog.getByRole("button", { name: "Revoke auth key" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.revokeAuthKey.mock.calls).toEqual([
      ["idn1", "ak1", { endSessions: true }],
    ]);
    // Its row is gone, so the keyboard goes to New auth key, not nowhere.
    expect(
      screen.queryByRole("button", { name: "Revoke First key" }),
    ).toBeNull();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "New auth key" }),
      ).toHaveFocus(),
    );

    const next = await openRevoke("Second key");
    expect(next.getByRole("checkbox")).not.toBeChecked();
  });

  it("a refused revoke stays open and says the key is already gone", async () => {
    api.revokeAuthKey.mockRejectedValue(refusal(404));
    show();
    const dialog = await openRevoke();
    await userEvent.click(
      dialog.getByRole("button", { name: "Revoke auth key" }),
    );
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "This auth key is already revoked. Close this and it will go.",
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a failed read of the auth keys says so with its request id, and Try again reads them", async () => {
    api.listAuthKeys.mockRejectedValue(refusal(500));
    show();
    const alert = await (await authKeys()).findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this identity's auth keys");
    expect(alert).toHaveTextContent("req-7");
    // The identity itself is still on the page.
    expect(
      screen.getByRole("heading", { name: "ci-runner", level: 1 }),
    ).toBeVisible();

    api.listAuthKeys.mockResolvedValue(page([anAuthKey()]));
    await userEvent.click(
      within(alert).getByRole("button", { name: "Try again" }),
    );
    expect(await (await authKeys()).findByText("First key")).toBeVisible();
  });

  it("marks an expired key with the word, and still offers Revoke", async () => {
    api.listAuthKeys.mockResolvedValue(
      page([
        anAuthKey({ name: "Old key", expiresAt: "2020-01-01T00:00:00.000Z" }),
      ]),
    );
    show();
    const row = within(
      (await (await authKeys()).findByText("Old key")).closest("tr") ??
        document.body,
    );
    expect(row.getByText("Expired")).toBeVisible();
    expect(row.getByRole("button", { name: "Revoke Old key" })).toBeVisible();
  });

  it("says nothing can start an agent session, for an identity with no auth key", async () => {
    api.listAuthKeys.mockResolvedValue(page<AuthKey>([]));
    show();
    expect(
      await (
        await authKeys()
      ).findByText(
        "This identity has no working auth key, so nothing can start an agent session with it. Make one with New auth key.",
      ),
    ).toBeVisible();
  });

  // Replacing a key with no gap: a second key beside the first.
  it("makes one more auth key, shown once, and drops it when the dialog closes", async () => {
    api.createAuthKey.mockResolvedValue({
      ...anAuthKey({ id: "ak2", name: "GitHub Actions" }),
      key: PLANTED,
    });
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "New auth key" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.type(
      dialog.getByRole("textbox", { name: "Name" }),
      "GitHub Actions",
    );
    await userEvent.click(
      dialog.getByRole("button", { name: "Create auth key" }),
    );
    expect(
      await dialog.findByRole("textbox", { name: "The auth key" }),
    ).toHaveValue(PLANTED);
    expect(api.createAuthKey.mock.calls).toEqual([
      ["idn1", { name: "GitHub Actions", expiresInDays: 90 }],
    ]);
    // The first key was not touched.
    expect(api.revokeAuthKey).not.toHaveBeenCalled();
    expect(held(client)).not.toContain(PLANTED);
    await userEvent.click(dialog.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.innerHTML).not.toContain(PLANTED);
    // The keyboard is back on the button that opened the dialog.
    expect(screen.getByRole("button", { name: "New auth key" })).toHaveFocus();

    // The dialog stays mounted under the section: opened again, it must
    // be the empty form, and the key must be nowhere.
    await userEvent.click(screen.getByRole("button", { name: "New auth key" }));
    const again = within(await screen.findByRole("dialog"));
    expect(again.getByRole("heading", { name: "New auth key" })).toBeVisible();
    expect(again.getByRole("textbox", { name: "Name" })).toHaveValue("");
    expect(again.queryByRole("textbox", { name: "The auth key" })).toBeNull();
    expect(document.body.innerHTML).not.toContain(PLANTED);
    expect(held(client)).not.toContain(PLANTED);
  });

  const makeKey = async () => {
    api.createAuthKey.mockResolvedValue({
      ...anAuthKey({ id: "ak2", name: "GitHub Actions" }),
      key: PLANTED,
    });
    await userEvent.click(
      await screen.findByRole("button", { name: "New auth key" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.type(dialog.getByRole("textbox", { name: "Name" }), "x");
    return dialog;
  };

  // The control for the case after it: this event does close a dialog.
  it("New auth key closes on a click outside while the form is shown", async () => {
    show();
    await makeKey();
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("New auth key does not close on a click outside while the key is shown", async () => {
    show();
    const dialog = await makeKey();
    await userEvent.click(
      dialog.getByRole("button", { name: "Create auth key" }),
    );
    await dialog.findByRole("textbox", { name: "The auth key" });
    fireEvent.pointerDown(document.body);
    // Long enough for a dialog that was told to close to have gone.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dialog.getByRole("textbox", { name: "The auth key" })).toHaveValue(
      PLANTED,
    );
  });

  // The key is on screen: Done must answer, whatever the reads behind do.
  it("Done closes while the reads after the write have not come back", async () => {
    show();
    const dialog = await makeKey();
    api.createAuthKey.mockImplementation(async () => {
      api.listAuthKeys.mockReturnValue(never());
      api.get.mockReturnValue(never());
      return { ...anAuthKey({ id: "ak2", name: "x" }), key: PLANTED };
    });
    await userEvent.click(
      dialog.getByRole("button", { name: "Create auth key" }),
    );
    await dialog.findByRole("textbox", { name: "The auth key" });
    await userEvent.click(dialog.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Show more adds the next page of keys under the first", async () => {
    api.listAuthKeys.mockImplementation(async (_, cursor) =>
      cursor === "c2"
        ? page([anAuthKey({ id: "ak2", name: "Second key" })])
        : page([anAuthKey()], "c2"),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Show more" }),
    );
    expect(await (await authKeys()).findByText("Second key")).toBeVisible();
    expect((await authKeys()).getByText("First key")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("a next page that fails says so, keeps the rows, and Show more tries again", async () => {
    api.listAuthKeys.mockImplementation(async (_, cursor) => {
      if (cursor === "c2") throw refusal(500);
      return page([anAuthKey()], "c2");
    });
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Show more" }),
    );
    expect(await (await authKeys()).findByRole("alert")).toHaveTextContent(
      "Could not load more auth keys. Try again.",
    );
    expect((await authKeys()).getByText("First key")).toBeVisible();

    api.listAuthKeys.mockImplementation(async (_, cursor) =>
      cursor === "c2"
        ? page([anAuthKey({ id: "ak2", name: "Second key" })])
        : page([anAuthKey()], "c2"),
    );
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(await (await authKeys()).findByText("Second key")).toBeVisible();
    expect((await authKeys()).queryByRole("alert")).toBeNull();
  });
});
