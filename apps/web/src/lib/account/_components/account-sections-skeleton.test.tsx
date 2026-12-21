// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// Everything still on its way: the page's own reads never answer.
vi.mock("@/hooks/use-me", () => ({
  useMe: () => ({ data: undefined, isPending: true, isError: false }),
  useUpdateMe: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/use-devices", () => ({
  useDevices: () => ({ data: undefined, isError: false }),
}));
vi.mock("@/providers/auth-provider", () => ({
  useAuth: () => ({ signOut: vi.fn() }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
const build = vi.hoisted(() => ({ password: true }));
vi.mock("@private/password-sign-in", () => ({
  showsPasswordSignIn: () => build.password,
}));

const { AccountSectionsSkeleton } = await import("./account-sections-skeleton");
const { AccountProfileSections } = await import("./account-profile-sections");

afterEach(cleanup);

describe("the account's sections while they load", () => {
  it.each([true, false])(
    "are the page skeleton's picture (password sign-in: %s)",
    (showsPassword) => {
      const sections = render(
        <AccountProfileSections showsPassword={showsPassword} />,
      ).container.innerHTML;
      cleanup();
      const skeleton = render(
        <AccountSectionsSkeleton showsPassword={showsPassword} />,
      ).container.innerHTML;
      expect(sections).toBe(skeleton);
    },
  );

  it("draws each card at its own size: the password form, the details card's hint, and the buttons", () => {
    const { container } = render(<AccountSectionsSkeleton showsPassword />);
    expect(screen.getByText("Your details")).toBeInTheDocument();
    expect(screen.getByText("Current password")).toBeInTheDocument();
    expect(
      [...container.querySelectorAll("[data-button-skeleton]")].map(
        (button) => button.textContent,
      ),
    ).toEqual([
      "Save changes",
      "Change password",
      "Sign out of all devices",
      "Delete account",
    ]);
  });

  it("has no Sign-in section in a build without password sign-in", () => {
    render(<AccountSectionsSkeleton showsPassword={false} />);
    expect(screen.queryByText("Sign-in")).toBeNull();
    expect(screen.queryByText("Current password")).toBeNull();
  });
});
