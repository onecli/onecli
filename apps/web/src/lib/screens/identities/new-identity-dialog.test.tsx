// @vitest-environment jsdom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CreatedAuthKey,
  Identity,
  NewAuthKey,
  NewIdentity,
} from "@/lib/api/v2-identities";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { held } from "@/test/held";
import { stubMatchMedia } from "@/test/match-media";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/api-fetch", async (original) => ({
  ...(await original<typeof import("@/lib/api-fetch")>()),
  API_ORIGIN: "https://api.example.test",
}));

const api = vi.hoisted(() => ({
  create:
    vi.fn<
      (vaultId: string, identity: NewIdentity, key: string) => Promise<Identity>
    >(),
  createAuthKey:
    vi.fn<(id: string, authKey: NewAuthKey) => Promise<CreatedAuthKey>>(),
}));
vi.mock("@/lib/api/v2-identities", () => api);

const { NewIdentityDialog } = await import("./new-identity-dialog");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { anAuthKey, anIdentity } = await import("./identity-fixtures");

// Built from parts: a scanner reads the shape, not the word "planted".
const PLANTED = ["oc", "auth", "planted0123", "planted0123456789"].join("_");

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "the API's own words",
    details: [],
    requestId: "req-7",
  });

/** The page around the dialog: its button, and whether it is open. */
const Page = () => {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open it
      </button>
      <NewIdentityDialog
        orgId="o1"
        vaultId="v1"
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
};

/** The list behind the dialog, on a connection that never answers. */
const ListThatNeverAnswers = () => {
  const queryKeys = useQueryKeys();
  useQuery({
    queryKey: queryKeys.v2.identities.list("v1", "vault", null),
    queryFn: () => new Promise<never>(() => {}),
  });
  return null;
};

const show = ({ behind = null }: { behind?: React.ReactNode } = {}) => {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      {behind}
      <Page />
    </QueryClientProvider>,
  );
  return client;
};

const fill = async (name = "ci-runner") => {
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), name);
};
const submit = () =>
  userEvent.click(screen.getByRole("button", { name: "Create identity" }));

beforeEach(() => {
  stubMatchMedia();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  for (const fn of Object.values(api)) fn.mockReset();
  api.create.mockResolvedValue(anIdentity());
  api.createAuthKey.mockResolvedValue({ ...anAuthKey(), key: PLANTED });
});

describe("New identity", () => {
  it("makes the identity, then its first auth key, and shows the key once", async () => {
    const client = show();
    await fill();
    await userEvent.type(
      screen.getByRole("textbox", { name: /Description/ }),
      "  Runs the nightly build ",
    );
    await submit();

    expect(
      await screen.findByRole("heading", { name: "Copy the auth key now" }),
    ).toBeVisible();
    expect(api.create).toHaveBeenCalledTimes(1);
    const [vaultId, body, idempotencyKey] = api.create.mock.calls[0] ?? [];
    expect(vaultId).toBe("v1");
    expect(body).toEqual({
      name: "ci-runner",
      description: "Runs the nightly build",
    });
    expect(idempotencyKey).toMatch(/\S/);
    // The key is made for the identity the first call answered with, with
    // the default 90 days.
    expect(api.createAuthKey.mock.calls).toEqual([
      ["idn1", { name: "First key", expiresInDays: 90 }],
    ]);
    expect(api.create.mock.invocationCallOrder[0]).toBeLessThan(
      api.createAuthKey.mock.invocationCallOrder[0] ?? 0,
    );

    expect(screen.getByRole("textbox", { name: "The auth key" })).toHaveValue(
      PLANTED,
    );
    expect(
      screen.getByRole("textbox", { name: "The variables to set" }),
    ).toHaveValue(
      `export ONECLI_API_HOST=https://api.example.test ONECLI_AUTH_KEY=${PLANTED}`,
    );
    // On screen, and nowhere the client keeps.
    expect(held(client)).not.toContain(PLANTED);
    expect(window.location.href).not.toContain(PLANTED);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(PLANTED);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(PLANTED);
  });

  it("drops the key when the dialog closes: opening it again shows the empty form", async () => {
    const client = show();
    await fill();
    await submit();
    await screen.findByRole("textbox", { name: "The auth key" });
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await userEvent.click(screen.getByRole("button", { name: "open it" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("heading", { name: "New identity" })).toBeVisible();
    expect(dialog.getByRole("textbox", { name: "Name" })).toHaveValue("");
    expect(dialog.queryByRole("textbox", { name: "The auth key" })).toBeNull();
    expect(document.body.innerHTML).not.toContain(PLANTED);
    expect(held(client)).not.toContain(PLANTED);
  });

  // The control for the case after it: this event does close a dialog.
  it("closes on a click outside while the form is shown", async () => {
    show();
    await fill();
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("does not close on a click outside while the key is shown", async () => {
    show();
    await fill();
    await submit();
    await screen.findByRole("textbox", { name: "The auth key" });
    fireEvent.pointerDown(document.body);
    // Long enough for a dialog that was told to close to have gone.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole("textbox", { name: "The auth key" })).toHaveValue(
      PLANTED,
    );
  });

  // The refresh after each write is not waited on: neither the second
  // call nor Done hangs on a list that is slow to come back.
  it("asks for the auth key, and Done closes, while the list behind never answers", async () => {
    show({ behind: <ListThatNeverAnswers /> });
    await fill();
    await submit();
    expect(
      await screen.findByRole("textbox", { name: "The auth key" }),
    ).toHaveValue(PLANTED);
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("sends the chosen expiry, and no description when the field is left empty", async () => {
    show();
    await fill();
    await userEvent.click(
      screen.getByRole("combobox", { name: "Its first auth key expires" }),
    );
    await userEvent.click(
      await screen.findByRole("option", { name: "30 days" }),
    );
    await submit();
    await screen.findByRole("textbox", { name: "The auth key" });
    expect(api.create.mock.calls[0]?.[1]).toEqual({ name: "ci-runner" });
    expect(api.createAuthKey.mock.calls).toEqual([
      ["idn1", { name: "First key", expiresInDays: 30 }],
    ]);
  });

  it("stays open on Escape while the identity is being made", async () => {
    api.create.mockReturnValue(new Promise(() => {}));
    show();
    await fill();
    await submit();
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    await userEvent.keyboard("{Escape}");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(
      "ci-runner",
    );
  });

  describe("when the second call is refused", () => {
    it("keeps the identity, says so, and Try again repeats only the auth key", async () => {
      api.createAuthKey.mockRejectedValueOnce(refusal(500));
      show();
      await fill();
      await submit();

      expect(
        await screen.findByRole("heading", {
          name: "The auth key was not made",
        }),
      ).toBeVisible();
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(
        "ci-runner was made, but its auth key was not.",
      );
      expect(alert).toHaveTextContent(
        "Could not make the auth key. Nothing changed. Try again.",
      );
      expect(alert).toHaveTextContent("req-7");
      // The link goes to the identity that was made.
      expect(
        screen.getByRole("link", { name: "Open its page" }),
      ).toHaveAttribute("href", "/o/o1/v/v1/identities/idn1");

      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(
        await screen.findByRole("textbox", { name: "The auth key" }),
      ).toHaveValue(PLANTED);
      // One identity, two tries at its key.
      expect(api.create).toHaveBeenCalledTimes(1);
      expect(api.createAuthKey.mock.calls).toEqual([
        ["idn1", { name: "First key", expiresInDays: 90 }],
        ["idn1", { name: "First key", expiresInDays: 90 }],
      ]);
    });

    // Leaving for the page while the call runs would make a key that
    // nobody is shown.
    it("turns the link to the page off while Try again runs", async () => {
      api.createAuthKey
        .mockRejectedValueOnce(refusal(500))
        .mockReturnValue(new Promise(() => {}));
      show();
      await fill();
      await submit();
      await userEvent.click(
        await screen.findByRole("button", { name: "Try again" }),
      );
      expect(
        await screen.findByRole("button", { name: "Open its page" }),
      ).toBeDisabled();
      expect(screen.queryByRole("link", { name: "Open its page" })).toBeNull();
    });

    // The first try reached the API and its answer was lost: the name is
    // taken by a key nobody saw, and every further try would say so.
    it("a key made unseen is said, with no Try again", async () => {
      api.createAuthKey
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockRejectedValue(refusal(409));
      show();
      await fill();
      await submit();
      await userEvent.click(
        await screen.findByRole("button", { name: "Try again" }),
      );
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          "An auth key named First key was made, but its answer was lost, so it cannot be shown. Open the identity's page, revoke it and make a new one.",
        ),
      );
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(
        screen.getByRole("link", { name: "Open its page" }),
      ).toHaveAttribute("href", "/o/o1/v/v1/identities/idn1");
      expect(api.createAuthKey).toHaveBeenCalledTimes(2);
    });

    it("stays on that step when the next try is refused too", async () => {
      api.createAuthKey.mockRejectedValue(refusal(503));
      show();
      await fill();
      await submit();
      await screen.findByRole("heading", { name: "The auth key was not made" });
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(api.createAuthKey).toHaveBeenCalledTimes(2));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "This server is not set up to make keys.",
      );
      expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
      expect(api.create).toHaveBeenCalledTimes(1);
    });
  });

  it("a name that is taken lands under the Name field, and no auth key is asked for", async () => {
    api.create.mockRejectedValue(refusal(409));
    show();
    await fill();
    await submit();
    const name = screen.getByRole("textbox", { name: "Name" });
    await waitFor(() => expect(name).toHaveAttribute("aria-invalid", "true"));
    expect(name).toHaveAccessibleDescription(
      "This vault already has an identity with this name.",
    );
    expect(screen.queryByText("the API's own words")).toBeNull();
    expect(api.createAuthKey).not.toHaveBeenCalled();

    // Typing again clears the refusal.
    await userEvent.type(name, "2");
    expect(name).not.toHaveAttribute("aria-invalid", "true");
  });

  it("a double click makes one identity", async () => {
    let answer: (identity: Identity) => void = () => {};
    api.create.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    show();
    await fill();
    await userEvent.dblClick(
      screen.getByRole("button", { name: "Create identity" }),
    );
    await userEvent.keyboard("{Enter}");
    expect(api.create).toHaveBeenCalledTimes(1);
    answer(anIdentity());
    await screen.findByRole("textbox", { name: "The auth key" });
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.createAuthKey).toHaveBeenCalledTimes(1);
  });

  // A lost answer: the person presses the button again with the same
  // fields, and the API replays the first answer for the same key.
  it("sends the same Idempotency-Key again after a failed try, and a new one for a new name", async () => {
    api.create
      .mockRejectedValueOnce(refusal(500))
      .mockRejectedValueOnce(refusal(500))
      .mockResolvedValue(anIdentity());
    show();
    await fill();
    await submit();
    await screen.findByText(
      "Could not make the identity. Nothing changed. Try again.",
    );
    await submit();
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "-2");
    await submit();
    await screen.findByRole("textbox", { name: "The auth key" });
    const keys = api.create.mock.calls.map(([, , key]) => key);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});
