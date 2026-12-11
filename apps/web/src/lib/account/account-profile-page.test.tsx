// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/api/me";

/** `/account`: a plain header, no banner or mascot, and
 *  every fact from `GET /v2/me`. */

const header = vi.hoisted(() => ({ props: [] as Record<string, unknown>[] }));
vi.mock("@dashboard/page-header", () => ({
  PageHeader: (props: Record<string, unknown>) => {
    header.props.push(props);
    return <h1>{String(props.title)}</h1>;
  },
}));
vi.mock("@private/password-sign-in", () => ({
  showsPasswordSignIn: () => true,
}));
vi.mock(
  "@/app/(dashboard)/account/preferences/_components/profile-form",
  () => ({
    ProfileForm: () => <p>profile form</p>,
  }),
);
vi.mock("@/lib/account/_components/change-password-card", () => ({
  ChangePasswordCard: ({ hasPassword }: { hasPassword: boolean }) => (
    <p>password card {String(hasPassword)}</p>
  ),
}));
vi.mock("@/lib/account/_components/delete-account-card", () => ({
  DeleteAccountCard: ({ email }: { email: string }) => (
    <p>delete card {email}</p>
  ),
}));
vi.mock("@/lib/account/devices/devices-card", () => ({
  DevicesCard: () => <p>devices card</p>,
}));

const org = (id: string, role: Me["organizations"][number]["role"]) => ({
  id,
  name: `${id}-name`,
  slug: `${id}-slug`,
  role,
  logoUrl: null,
});

const me = vi.hoisted(() => ({
  state: {
    data: undefined as Me | undefined,
    isError: false,
    isPending: false,
    isFetching: false,
  },
}));
vi.mock("@/hooks/use-me", () => ({
  useMe: () => ({ ...me.state, refetch: async () => undefined }),
}));

const withMe = (
  organizations: Me["organizations"],
  signsInWithEmail = true,
) => {
  me.state.data = {
    user: { id: "u1", email: "s@x", name: "S", signsInWithEmail },
    organizations,
    activeOrganizationId: null,
  };
};

const { AccountProfilePage } = await import("./account-profile-page");

const sections = () =>
  screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

afterEach(() => {
  cleanup();
  me.state.isError = false;
  document.cookie = "onecli-default-org=;path=/;max-age=0";
});

describe("the account page", () => {
  it("has a plain header, with no character (no banner, no mascot)", () => {
    withMe([org("o1", "member")]);
    render(<AccountProfilePage />);
    expect(header.props.at(-1)?.title).toBe("Account");
    expect(header.props.at(-1)?.character).toBeUndefined();
  });

  it("groups the cards under titled sections, danger zone last, from /v2/me", () => {
    withMe([org("o1", "member")], false);
    render(<AccountProfilePage />);
    expect(sections()).toEqual(["You", "Sign-in", "Devices", "Danger zone"]);
    expect(screen.getByText("password card false")).toBeTruthy();
    expect(screen.getByText("delete card s@x")).toBeTruthy();
  });

  it("with no organization, shows the same cards: no audit log here", () => {
    withMe([]);
    render(<AccountProfilePage />);
    expect(sections()).toEqual(["You", "Sign-in", "Devices", "Danger zone"]);
  });

  it("a failed read shows the error with a retry, not empty cards", () => {
    me.state.data = undefined;
    me.state.isError = true;
    render(<AccountProfilePage />);
    expect(screen.getByText("Could not load your profile")).toBeTruthy();
    expect(screen.queryByText(/delete card/)).toBeNull();
  });
});
