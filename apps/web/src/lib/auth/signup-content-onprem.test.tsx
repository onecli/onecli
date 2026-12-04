// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContextValue } from "@/lib/auth/types";

/**
 * The self-hosted sign-up screen — the first thing an operator ever sees on a
 * fresh install, and the front door for every account after it.
 *
 * What is worth pinning here is the things that make it safe rather than the
 * markup: it refuses a password the server would refuse anyway (so the failure
 * is inline instead of a round trip), it tells an upgrading operator their data
 * is coming with them, it frames first-account vs ordinary signups honestly,
 * and it shows the server's refusal verbatim rather than a generic "something
 * went wrong".
 */

const auth: Partial<AuthContextValue> = {};
// What the post-auth sync reports: null while it runs, a sentence when it
// cannot finish.
const sync = vi.hoisted((): { error: string | null } => ({ error: null }));

vi.mock("@/providers/auth-provider", () => ({
  useAuth: () => auth,
}));

// The post-auth redirect drives the router and the API; neither is under test
// here, and both need a Next runtime this environment does not have.
const postAuth = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("@/lib/auth/use-post-auth-redirect", () => ({
  usePostAuthRedirect: (step?: unknown) => {
    postAuth.calls.push(step);
    return sync.error;
  },
}));

const searchParams = new URLSearchParams();
vi.mock("next/navigation", () => ({
  useSearchParams: () => searchParams,
}));
vi.mock("next/image", () => ({ default: () => null }));

import { OnpremSignupContent } from "./signup-content-onprem";

const signUp = vi.fn();

beforeEach(() => {
  signUp.mockReset().mockResolvedValue(undefined);
  Object.assign(auth, {
    isAuthenticated: false,
    isLoading: false,
    user: null,
    signIn: vi.fn(),
    signOut: vi.fn(),
    signUpWithPassword: signUp,
  });
  searchParams.forEach((_v, k) => searchParams.delete(k));
  sync.error = null;
  postAuth.calls = [];
});

afterEach(cleanup);

const renderScreen = (
  props?: Partial<Parameters<typeof OnpremSignupContent>[0]>,
) =>
  render(
    <OnpremSignupContent
      googleConfigured={false}
      firstAccount={false}
      adoptsExistingInstall={false}
      {...props}
    />,
  );

const fill = async (
  user: ReturnType<typeof userEvent.setup>,
  password: string,
) => {
  await user.type(screen.getByLabelText("Name"), "Operator");
  await user.type(screen.getByLabelText("Email"), "op@example.test");
  await user.type(screen.getByLabelText("Password"), password);
};

describe("self-hosted sign-up screen", () => {
  it("tells the deployment's first account it is first", () => {
    renderScreen({ firstAccount: true });
    expect(screen.getByText(/You are the first here/i)).toBeTruthy();
  });

  it("submits name, email and password", async () => {
    const user = userEvent.setup({ delay: null });
    renderScreen();
    await fill(user, "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(signUp).toHaveBeenCalledWith({
      name: "Operator",
      email: "op@example.test",
      password: "correct horse battery",
    });
  });

  it("refuses a short password without asking the server", async () => {
    const user = userEvent.setup({ delay: null });
    renderScreen();
    await fill(user, "short");
    await user.tab();

    expect(screen.getByText(/at least 8 characters/i)).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Create account" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(signUp).not.toHaveBeenCalled();
  });

  it("shows the server's own refusal, not a generic failure", async () => {
    signUp.mockRejectedValue(
      new Error("An account already exists for that email."),
    );
    const user = userEvent.setup({ delay: null });
    renderScreen();
    await fill(user, "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    await waitFor(() => {
      expect(screen.getByText(/already exists/i)).toBeTruthy();
    });
  });

  it("tells an upgrading operator their data comes with them", () => {
    // Without this line the screen looks exactly like a fresh install, and
    // somebody who has been running OneCLI for months has every reason to
    // think they are about to start over.
    renderScreen({ adoptsExistingInstall: true });
    expect(
      screen.getByText(
        /existing organization, workspaces, agents and API keys/i,
      ),
    ).toBeTruthy();
  });

  it("offers Google only where it is configured", () => {
    renderScreen();
    expect(screen.queryByRole("button", { name: /Google/ })).toBeNull();

    cleanup();
    renderScreen({ googleConfigured: true });
    expect(screen.getByRole("button", { name: /Google/ })).toBeTruthy();
  });

  it("a purpose fixes the email, and draws its own heading and line", async () => {
    // An account under a different address could not serve the purpose,
    // so editing the field can only produce a dead end.
    renderScreen({
      purpose: {
        lockedEmail: "fixed@example.test",
        title: "Finish setting up",
        subtitle: "For the example workspace.",
      },
    });

    const emailField = screen.getByLabelText("Email") as HTMLInputElement;
    expect(emailField.value).toBe("fixed@example.test");
    expect(emailField.readOnly).toBe(true);
    expect(emailField.getAttribute("aria-readonly")).toBe("true");
    expect(
      screen.getByRole("heading", { name: "Finish setting up" }),
    ).toBeTruthy();
    expect(screen.getByText("For the example workspace.")).toBeTruthy();
    // Drawn in the onboarding frame like every other sign-up, as the
    // page's one main and one heading.
    const mains = screen.getAllByRole("main");
    expect(mains).toHaveLength(1);
    expect(mains[0]?.hasAttribute("data-onboarding-frame")).toBe(true);
    expect(screen.getAllByRole("heading")).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/credit|free to start|\$/i);
  });

  it("an ordinary sign-up leaves the email editable (the control)", () => {
    renderScreen();
    const emailField = screen.getByLabelText("Email") as HTMLInputElement;
    expect(emailField.readOnly).toBe(false);
    expect(emailField.getAttribute("aria-readonly")).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Create your account" }),
    ).toBeTruthy();
  });

  it("hands the post-auth sync the purpose's step, and none otherwise", () => {
    const step = {
      sessionUrl: "/v1/auth/session?step=1",
      afterSync: async () => null,
    };
    renderScreen({ purpose: { step } });
    expect(postAuth.calls.at(-1)).toBe(step);

    cleanup();
    renderScreen();
    expect(postAuth.calls.at(-1)).toBeUndefined();
  });

  it("renders the reason a redirected social sign-up was refused", async () => {
    // A refused Google sign-up comes back as a redirect, not a response, so
    // its reason arrives in the query string.
    searchParams.set("error", "SIGNUP_BLOCKED_BY_UPGRADE");
    renderScreen();
    expect(screen.getByText(/finishing an upgrade/i)).toBeTruthy();
  });

  it("offers the login screen, except to purposed and first-run visitors", () => {
    // A purposed screen stays single-purpose (a plain login link would lose
    // what it was for), and while the deployment awaits its first
    // account the login page redirects straight back here — the link would
    // be a silent dead end.
    renderScreen();
    expect(
      screen.getByRole("link", { name: "Log in" }).getAttribute("href"),
    ).toBe("/auth/login");

    cleanup();
    renderScreen({ purpose: { title: "Finish setting up" } });
    expect(screen.queryByRole("link", { name: "Log in" })).toBeNull();

    cleanup();
    renderScreen({ firstAccount: true });
    expect(screen.queryByRole("link", { name: "Log in" })).toBeNull();

    cleanup();
    renderScreen({ firstAccount: true, adoptsExistingInstall: true });
    expect(screen.queryByRole("link", { name: "Log in" })).toBeNull();
  });

  it("points an agent to this install's own auth.md, except on a purposed screen", () => {
    const authMdUrl = "https://onecli.example.test/auth.md";
    renderScreen({ authMdUrl });
    expect(
      screen.getByRole("link", { name: "auth.md" }).getAttribute("href"),
    ).toBe(authMdUrl);

    // The first account too: an agent setting an install up for its person
    // lands here first.
    cleanup();
    renderScreen({ authMdUrl, firstAccount: true });
    expect(screen.getByRole("link", { name: "auth.md" })).toBeTruthy();

    cleanup();
    renderScreen({ authMdUrl, purpose: { title: "Finish setting up" } });
    expect(screen.queryByText(/Are you an AI agent\?/)).toBeNull();

    cleanup();
    renderScreen();
    expect(screen.queryByText(/Are you an AI agent\?/)).toBeNull();
  });

  it("a purpose that asks for it sends a Google signup back to this URL", async () => {
    window.history.replaceState(null, "", "/auth/signup?x=1");
    try {
      const user = userEvent.setup({ delay: null });
      renderScreen({ googleConfigured: true, purpose: { returnHere: true } });
      await user.click(screen.getByRole("button", { name: /Google/ }));
      expect(auth.signIn).toHaveBeenCalledWith({
        callbackURL: expect.stringContaining("x=1"),
      });

      cleanup();
      vi.mocked(auth.signIn!).mockClear();
      renderScreen({ googleConfigured: true });
      await user.click(screen.getByRole("button", { name: /Google/ }));
      expect(auth.signIn).toHaveBeenCalledWith(undefined);
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("keeps the form up while the session is still being checked", () => {
    Object.assign(auth, { isLoading: true });
    const { container } = renderScreen();
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(container.querySelector(".animate-spin")).toBeNull();
  });

  it("gives way to the dashboard's skeleton once signed up", () => {
    Object.assign(auth, { isAuthenticated: true });
    const { container } = renderScreen();
    expect(container.querySelector("[data-pending-landing]")).not.toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(container.textContent).not.toMatch(
      /Setting things up|Loading\.\.\./,
    );
  });

  it("replaces the skeleton with the reason the account could not be set up", () => {
    Object.assign(auth, { isAuthenticated: true });
    const reason =
      "You are signed in, but setting up your account did not finish. Reload to try again.";
    sync.error = reason;
    const { container } = renderScreen();
    expect(screen.getByRole("alert").textContent).toBe(reason);
    expect(container.querySelector("[data-pending-landing]")).toBeNull();
  });
});

describe("self-hosted sign-up screen, in the onboarding frame", () => {
  const framings: [string, Parameters<typeof renderScreen>[0], string][] = [
    ["an ordinary sign-up", {}, "Create your account"],
    ["the first account", { firstAccount: true }, "Create your account"],
    [
      "a takeover of an old install",
      { firstAccount: true, adoptsExistingInstall: true },
      "Create your account",
    ],
  ];

  it.each(framings)(
    "draws %s in the frame, as the page's one main and one heading",
    (_name, props, title) => {
      const { container } = renderScreen(props);
      const mains = screen.getAllByRole("main");
      expect(mains).toHaveLength(1);
      expect(mains[0]?.hasAttribute("data-onboarding-frame")).toBe(true);
      const headings = screen.getAllByRole("heading");
      expect(headings.map((h) => [h.tagName, h.textContent])).toEqual([
        ["H1", title],
      ]);
      // The narrow column: only the step with a prompt to copy is wide.
      expect(
        container.querySelector("[data-onboarding-column]")?.className,
      ).toContain("max-w-[432px]");
    },
  );

  it("names every field with a label, so none depends on its placeholder", () => {
    renderScreen();
    for (const [label, type, autoComplete] of [
      ["Name", "text", "name"],
      ["Email", "email", "email"],
      ["Password", "password", "new-password"],
    ] as const) {
      const field = screen.getByLabelText(label) as HTMLInputElement;
      expect(field.tagName).toBe("INPUT");
      expect(field.type).toBe(type);
      expect(field.autocomplete).toBe(autoComplete);
    }
    expect(
      (screen.getByLabelText("Password") as HTMLInputElement).placeholder,
    ).toBe("At least 8 characters");
  });

  it("keeps the privacy line the old screen had", () => {
    renderScreen();
    expect(
      screen.getByRole("link", { name: "Privacy Policy" }).getAttribute("href"),
    ).toBe("https://onecli.sh/privacy");
  });

  it("promises no credits, no plan and no price", () => {
    // The hosted plans are not this screen's to describe, and a
    // self-hosted install has none.
    for (const [, props] of framings) {
      const { container } = renderScreen(props);
      expect(container.textContent).not.toMatch(/credit|free to start|\$/i);
      cleanup();
    }
  });

  it("asks for nothing the old form did not: three fields, and Google when configured", () => {
    const { container } = renderScreen({ googleConfigured: true });
    expect(container.querySelectorAll("input")).toHaveLength(3);
    expect(
      screen.getAllByRole("button").map((b) => b.textContent?.trim()),
    ).toEqual(["Sign up with Google", "", "Create account"]);
  });
});
