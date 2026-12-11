// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const me = vi.hoisted(() => ({
  data: undefined as { user: { email: string } } | undefined,
}));
vi.mock("@/hooks/use-me", () => ({ useMe: () => me }));
const options = vi.hoisted(() => ({
  isError: false,
  useOnly: false,
  deviceName: null as string | null,
}));
const auth = vi.hoisted(() => ({
  signOut: vi.fn(async () => {}),
  signInWithPassword: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => auth }));
// What the server said to "Sign in this device", and to a typed password.
const refusal = vi.hoisted(() => ({
  confirm: null as Error | null,
  identity: null as Error | null,
}));
// The approval went through, and the first-run vault the server named for
// a brand-new account (none for everyone else).
const approved = vi.hoisted(() => ({
  done: false,
  firstRunVaultId: null as string | null,
}));
/** What "Sign in this device" sends, and the callbacks it passes. */
interface ConfirmVars {
  code: string;
  organizationId: string;
}
interface ConfirmCallbacks {
  onSuccess?: (
    answer: { firstRunVaultId: string | null },
    vars: ConfirmVars,
  ) => void;
}
const mutate = vi.hoisted(() =>
  vi.fn<(vars: ConfirmVars, on?: ConfirmCallbacks) => void>(),
);
const nav = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));
vi.mock("./api", () => {
  class ReauthenticationRequiredError extends Error {}
  return { ReauthenticationRequiredError };
});
vi.mock("./hooks", () => ({
  useCliConnectOptions: () => ({
    data: options.isError
      ? undefined
      : {
          organizations: [{ id: "o1", name: "Acme" }],
          useOnly: options.useOnly,
          deviceName: options.deviceName,
        },
    isPending: false,
    isError: options.isError,
  }),
  useConfirmCliSession: () => ({
    mutate,
    reset: vi.fn(),
    isSuccess: approved.done,
    data: approved.done
      ? { firstRunVaultId: approved.firstRunVaultId }
      : undefined,
    variables: approved.done ? { code: CODE, organizationId: "o1" } : undefined,
    isError: refusal.confirm !== null,
    isPending: false,
    error: refusal.confirm,
  }),
  useConfirmIdentity: () => ({
    mutate: (_input: unknown, on: { onError?: (error: Error) => void }) => {
      if (refusal.identity) on.onError?.(refusal.identity);
    },
    isPending: false,
    isError: refusal.identity !== null,
    error: refusal.identity,
  }),
}));

const { CliAuthConfirm } = await import("./cli-auth-confirm");
const { ReauthenticationRequiredError } = await import("./api");
const { V2ApiError } = await import("@/lib/api/v2-client");
const CODE = "4ab3b525909d0f626d0ddc0c8d254c41";

/** The `/v2/session/confirmation` refusal, as the `/v2` client throws it. */
const confirmRefused = (issue: string) =>
  new V2ApiError({
    status: 403,
    code: "forbidden",
    message: "Refused.",
    details: [{ field: "", issue, message: "Refused." }],
    requestId: null,
  });

beforeEach(() => {
  me.data = { user: { email: "dana@acme.test" } };
  options.isError = false;
  options.useOnly = false;
  options.deviceName = null;
  auth.signOut.mockClear();
  auth.signInWithPassword = undefined;
  refusal.confirm = null;
  refusal.identity = null;
  approved.done = false;
  approved.firstRunVaultId = null;
  mutate.mockReset();
  nav.replace.mockClear();
  localStorage.clear();
});

describe("the terminal approval page", () => {
  it("names who the key is for and shows the code the terminal printed", () => {
    render(<CliAuthConfirm code={CODE} />);
    expect(screen.getByText("Signed in as").nextSibling).toHaveTextContent(
      "dana@acme.test",
    );
    const ask = screen.getByText(
      "Check that this code matches the one in your terminal",
    );
    expect(ask.nextSibling).toHaveTextContent(/^4ab3-b525$/);
    // What to do when it is someone else's request.
    expect(
      screen.getByText("No match, or you did not start this? Close this page."),
    ).toBeVisible();
    // Only the short part: the whole code is the secret half of the link.
    expect(document.body.textContent).not.toContain(CODE);
    expect(
      screen.getByRole("button", { name: "Sign in this device" }),
    ).toBeEnabled();
    expect(
      screen.getByText(
        "This device acts as you, in the vaults you can use, and starts agent sessions. Its key lasts 90 days. You can sign it out on your Account page.",
      ),
    ).toBeVisible();
  });

  it("says the device only starts sessions, before the person confirms, when the terminal asked", () => {
    options.useOnly = true;
    render(<CliAuthConfirm code={CODE} />);
    expect(
      screen.getByText(
        "This device will only start agent sessions, on the vaults you can use. You can sign it out on your Account page.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/acts as you/)).toBeNull();
  });

  // The terminal's own label: plain text, and only when it sent one.
  it("names the terminal by what it calls itself", () => {
    options.deviceName = "<b>ada-mbp</b>";
    const { unmount } = render(<CliAuthConfirm code={CODE} />);
    expect(screen.getByText("Terminal")).toBeVisible();
    expect(screen.getByText("<b>ada-mbp</b>")).toBeVisible();
    unmount();
    options.deviceName = null;
    render(<CliAuthConfirm code={CODE} />);
    expect(screen.queryByText("Terminal")).toBeNull();
  });

  it("still lets the person approve when their email cannot be read", () => {
    me.data = undefined;
    render(<CliAuthConfirm code={CODE} />);
    expect(screen.queryByText("Signed in as")).toBeNull();
    expect(
      screen.getByText("Check that this code matches the one in your terminal"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Sign in this device" }),
    ).toBeEnabled();
  });

  it("sends a signed-out person to sign in and back to this same link", () => {
    options.isError = true;
    render(<CliAuthConfirm code={CODE} />);
    const signIn = screen.getByRole("link", { name: "Sign in" });
    expect(signIn).toHaveAttribute("href", "/auth/login");
    expect(localStorage.getItem("postAuthCallbackUrl")).toBeNull();
    // jsdom does not navigate: only the parking is under test.
    signIn.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(signIn);
    expect(localStorage.getItem("postAuthCallbackUrl")).toBe(
      `/auth/cli?code=${CODE}`,
    );
  });

  describe("once the terminal is approved", () => {
    /** Clicks Confirm, and the server answers it with this first-run vault. */
    const confirmWith = (firstRunVaultId: string | null) => {
      mutate.mockImplementationOnce((vars, on) =>
        on?.onSuccess?.({ firstRunVaultId }, vars),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Sign in this device" }),
      );
    };

    it("takes a brand-new account on to the first-run steps of its vault", () => {
      render(<CliAuthConfirm code={CODE} />);
      confirmWith("v1");
      expect(mutate).toHaveBeenCalledWith(
        { code: CODE, organizationId: "o1" },
        expect.anything(),
      );
      expect(nav.replace).toHaveBeenCalledWith(
        "/o/o1/onboarding?vault=v1&from=terminal",
      );
    });

    it("leaves everyone else on the page", () => {
      render(<CliAuthConfirm code={CODE} />);
      confirmWith(null);
      expect(nav.replace).not.toHaveBeenCalled();
    });

    it("says where it goes next while the first-run steps open", () => {
      approved.done = true;
      approved.firstRunVaultId = "v1";
      render(<CliAuthConfirm code={CODE} />);
      expect(
        screen.getByRole("heading", { name: "Device signed in" }),
      ).toBeVisible();
      expect(screen.getByText("Taking you to the next step…")).toBeVisible();
      // It shows at once: a fade-in would flash a blank page first.
      expect(
        screen
          .getByRole("heading", { name: "Device signed in" })
          .closest(".animate-in"),
      ).toBeNull();
      // Nothing to click: the page moves on by itself.
      expect(screen.queryByRole("link", { name: "Open dashboard" })).toBeNull();
    });

    it("sends everyone else back to the terminal, with a way into the dashboard", () => {
      approved.done = true;
      render(<CliAuthConfirm code={CODE} />);
      expect(
        screen.getByText("You can close this tab and return to your terminal."),
      ).toBeVisible();
      expect(
        screen.getByRole("link", { name: "Open dashboard" }),
      ).toHaveAttribute("href", "/o/o1");
    });
  });

  describe("when the server wants a sign-in from the last 10 minutes", () => {
    beforeEach(() => {
      refusal.confirm = new ReauthenticationRequiredError("Confirm it's you");
    });

    it("gives a person with no password one button and no password box", () => {
      render(<CliAuthConfirm code={CODE} />);
      expect(document.querySelector('input[type="password"]')).toBeNull();
      expect(
        screen.getByRole("button", { name: "Sign in again to confirm" }),
      ).toBeEnabled();
      // The refusal is the next step here, not an error to read.
      expect(screen.queryByText("Confirm it's you")).toBeNull();
    });

    it("parks this same link, then signs out so the next sign-in is new", async () => {
      auth.signOut.mockImplementation(async () => {
        // Parked before the sign-out leaves the page.
        expect(localStorage.getItem("postAuthCallbackUrl")).toBe(
          `/auth/cli?code=${CODE}`,
        );
      });
      render(<CliAuthConfirm code={CODE} />);
      fireEvent.click(
        screen.getByRole("button", { name: "Sign in again to confirm" }),
      );
      await waitFor(() => expect(auth.signOut).toHaveBeenCalledTimes(1));
      expect(localStorage.getItem("postAuthCallbackUrl")).toBe(
        `/auth/cli?code=${CODE}`,
      );
      // Busy until the sign-out navigates away: no second click.
      expect(
        screen.getByRole("button", { name: /Signing out/ }),
      ).toBeDisabled();
    });

    it("says so and lets the person retry when the sign-out fails", async () => {
      auth.signOut.mockRejectedValueOnce(new Error("offline"));
      render(<CliAuthConfirm code={CODE} />);
      fireEvent.click(
        screen.getByRole("button", { name: "Sign in again to confirm" }),
      );
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not sign you out. Try again.",
      );
      expect(
        screen.getByRole("button", { name: "Sign in again to confirm" }),
      ).toBeEnabled();
    });

    it("keeps the password box where the sign-in has passwords", () => {
      auth.signInWithPassword = async () => {};
      render(<CliAuthConfirm code={CODE} />);
      expect(screen.getByLabelText("Confirm it's you")).toHaveAttribute(
        "type",
        "password",
      );
      expect(
        screen.queryByRole("button", { name: "Sign in again to confirm" }),
      ).toBeNull();
    });

    it("moves to the button when this person turns out to have no password", () => {
      auth.signInWithPassword = async () => {};
      refusal.identity = confirmRefused("reauthentication_required");
      render(<CliAuthConfirm code={CODE} />);
      fireEvent.change(screen.getByLabelText("Confirm it's you"), {
        target: { value: "hunter2" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Confirm and connect" }),
      );
      expect(document.querySelector('input[type="password"]')).toBeNull();
      expect(
        screen.getByRole("button", { name: "Sign in again to confirm" }),
      ).toBeEnabled();
    });

    it("keeps the box and says so when the password is wrong", () => {
      auth.signInWithPassword = async () => {};
      refusal.identity = confirmRefused("wrong_password");
      render(<CliAuthConfirm code={CODE} />);
      expect(screen.getByRole("alert")).toHaveTextContent(
        "That password is not right.",
      );
      expect(screen.getByLabelText("Confirm it's you")).toHaveAttribute(
        "type",
        "password",
      );
    });

    it("lets a person who knows they have no password skip the box", () => {
      auth.signInWithPassword = async () => {};
      render(<CliAuthConfirm code={CODE} />);
      fireEvent.click(
        screen.getByRole("button", { name: "Sign in again instead" }),
      );
      expect(document.querySelector('input[type="password"]')).toBeNull();
      expect(
        screen.getByRole("button", { name: "Sign in again to confirm" }),
      ).toBeEnabled();
    });
  });
});
