// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { Me } from "@/lib/api/me";

/** The profile's "Your details" card: its title and the email's line. */

const me = vi.hoisted(() => ({ data: undefined as Me | undefined }));
vi.mock("@/hooks/use-me", () => ({
  useMe: () => ({ data: me.data, isPending: false }),
  useUpdateMe: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { ProfileForm } = await import("./profile-form");

const show = (signsInWithEmail: boolean) => {
  me.data = {
    user: { id: "u1", email: "s@x", name: "S", signsInWithEmail },
    organizations: [],
    activeOrganizationId: null,
  };
  render(<ProfileForm />);
};

afterEach(cleanup);

describe("ProfileForm", () => {
  it("titles the card in sentence case", () => {
    show(true);
    expect(screen.getByText("Your details")).toBeInTheDocument();
    expect(screen.queryByText("Personal Info")).toBeNull();
  });

  it("says the email is the sign-in email for an email-and-password user", () => {
    show(true);
    expect(
      screen.getByText("This is the email you sign in with."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Google/)).toBeNull();
  });

  it("names no provider for a user who signs in through one", () => {
    show(false);
    expect(
      screen.getByText("Your sign-in provider manages this email."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Google/)).toBeNull();
  });
});
