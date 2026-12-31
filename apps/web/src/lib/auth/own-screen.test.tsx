// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Signing in, asking for a reset link and setting a new password keep the
 * sign-in screen of their own. Only creating an account draws in the
 * onboarding frame (`signup-content-onprem.test.tsx` holds that one, by
 * rendering it). Each screen is rendered here and the page it drew is
 * looked at: the one `main` it has, and whose it is.
 */

vi.mock("@/providers/auth-provider", () => ({
  useAuth: () => ({
    isAuthenticated: false,
    isLoading: false,
    user: null,
    signIn: vi.fn(),
    signOut: vi.fn(),
    signInWithPassword: vi.fn(),
  }),
}));
vi.mock("@/lib/auth/use-post-auth-redirect", () => ({
  usePostAuthRedirect: () => null,
}));
vi.mock("@/lib/auth/auth-client", () => ({
  createOnpremAuthClient: () => ({}),
}));
const searchParams = vi.hoisted(() => new URLSearchParams());
vi.mock("next/navigation", () => ({ useSearchParams: () => searchParams }));
vi.mock("next/image", () => ({ default: () => null }));

const { ForgotPasswordContent } = await import("./forgot-password-content");
const { OnpremLoginContent } = await import("./login-content-onprem");
const { ResetPasswordContent } = await import("./reset-password-content");

afterEach(() => {
  cleanup();
  searchParams.delete("token");
});

const screens: [name: string, draw: () => ReactElement][] = [
  [
    "signing in",
    () => (
      <OnpremLoginContent
        googleConfigured={false}
        emailConfigured
        authMdUrl="https://onecli.example.test/auth.md"
      />
    ),
  ],
  ["asking for a reset link", () => <ForgotPasswordContent />],
  [
    "setting a new password",
    () => {
      searchParams.set("token", "a-token");
      return <ResetPasswordContent />;
    },
  ],
  ["a reset link with no token", () => <ResetPasswordContent />],
];

describe("the sign-in screens keep their own screen", () => {
  it.each(screens)(
    "%s draws one main with one heading, and it is not the onboarding frame",
    (_name, draw) => {
      const { container } = render(draw());
      const mains = screen.getAllByRole("main");
      expect(mains).toHaveLength(1);
      expect(mains[0]?.hasAttribute("data-onboarding-frame")).toBe(false);
      expect(container.querySelector("[data-onboarding-frame]")).toBeNull();
      expect(container.querySelector("[data-onboarding-column]")).toBeNull();
      expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
      // The sign-in screen's own foot, which the frame does not have.
      expect(
        screen.getByRole("link", { name: "Privacy Policy" }),
      ).toBeInTheDocument();
    },
  );
});
