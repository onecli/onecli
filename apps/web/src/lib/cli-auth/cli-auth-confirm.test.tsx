// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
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
// What the server said to "Sign in this device".
const refusal = vi.hoisted(() => ({ confirm: null as Error | null }));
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
}));

const { CliAuthConfirm } = await import("./cli-auth-confirm");
const CODE = "4ab3b525909d0f626d0ddc0c8d254c41";

beforeEach(() => {
  me.data = { user: { email: "dana@acme.test" } };
  options.isError = false;
  options.useOnly = false;
  options.deviceName = null;
  refusal.confirm = null;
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

  // A signed-in person is never sent to sign in again or asked for their
  // password: whatever the server refuses is said, and the button stays.
  it("says a refusal in the server's words and keeps the button, with no sign-in step", () => {
    refusal.confirm = new Error("This code has expired.");
    render(<CliAuthConfirm code={CODE} />);
    expect(screen.getByText("This code has expired.")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Sign in this device" }),
    ).toBeEnabled();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(screen.queryByRole("button", { name: /sign in again/i })).toBeNull();
    expect(screen.queryByText(/confirm it's you/i)).toBeNull();
  });
});
