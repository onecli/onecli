// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const me = vi.hoisted(() => ({
  data: undefined as { user: { email: string } } | undefined,
}));
vi.mock("@/hooks/use-me", () => ({ useMe: () => me }));
const options = vi.hoisted(() => ({ isError: false }));
const auth = vi.hoisted(() => ({
  signOut: vi.fn(async () => {}),
  signInWithPassword: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => auth }));
// What the server said to "Confirm connection", and to a typed password.
const refusal = vi.hoisted(() => ({
  confirm: null as Error | null,
  identity: null as Error | null,
}));
vi.mock("./api", () => {
  class ReauthenticationRequiredError extends Error {}
  return { ReauthenticationRequiredError };
});
vi.mock("./hooks", () => ({
  useCliConnectOptions: () => ({
    data: options.isError
      ? undefined
      : { organizations: [{ id: "o1", name: "Acme", workspaces: [] }] },
    isPending: false,
    isError: options.isError,
  }),
  useConfirmCliSession: () => ({
    mutate: vi.fn(),
    reset: vi.fn(),
    isSuccess: false,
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
  auth.signOut.mockClear();
  auth.signInWithPassword = undefined;
  refusal.confirm = null;
  refusal.identity = null;
  localStorage.clear();
});

describe("the terminal approval page", () => {
  it("names who the key is for and shows the code the terminal printed", () => {
    render(<CliAuthConfirm code={CODE} />);
    expect(screen.getByText("Signed in as").nextSibling).toHaveTextContent(
      "dana@acme.test",
    );
    expect(
      screen.getByText("Code in your terminal").nextSibling,
    ).toHaveTextContent(/^4ab3b525$/);
    // Only the short part: the whole code is the secret half of the link.
    expect(document.body.textContent).not.toContain(CODE);
    expect(
      screen.getByRole("button", { name: "Confirm connection" }),
    ).toBeEnabled();
  });

  it("still lets the person approve when their email cannot be read", () => {
    me.data = undefined;
    render(<CliAuthConfirm code={CODE} />);
    expect(screen.queryByText("Signed in as")).toBeNull();
    expect(screen.getByText("Code in your terminal")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Confirm connection" }),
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
