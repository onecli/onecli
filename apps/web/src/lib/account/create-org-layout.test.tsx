// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthUser } from "@/lib/auth/types";
import type { Me } from "@/lib/api/me";

vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} />
  ),
}));

interface Session {
  user: AuthUser | null;
}
const session = vi.hoisted((): Session => ({ user: null }));
const me = vi.hoisted((): { data: Me | undefined } => ({ data: undefined }));
const signOut = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/providers/auth-provider", () => ({
  useAuth: () => ({ user: session.user, signOut }),
}));
vi.mock("@/hooks/use-me", () => ({ useMe: () => me }));
const setTheme = vi.hoisted(() => vi.fn());
vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "system", resolvedTheme: "light", setTheme }),
}));

import CreateOrgLayout from "./create-org-layout";

const ALEX: AuthUser = {
  id: "u1",
  name: "Alex Kim",
  email: "alex@example.com",
};

/** The header's account button. Read it before the menu opens: an open
 * menu hides the rest of the page from the accessibility tree. */
const show = () => {
  render(
    <CreateOrgLayout>
      <p>Create an organization</p>
    </CreateOrgLayout>,
  );
  return screen.getByRole("button", { name: /account menu/ });
};

const openMenu = async (button: HTMLElement) => {
  await userEvent.click(button);
  return within(await screen.findByRole("menu"));
};

beforeEach(() => {
  session.user = ALEX;
  me.data = undefined;
  signOut.mockClear();
  setTheme.mockClear();
});
afterEach(cleanup);

describe("CreateOrgLayout: the account menu", () => {
  it("names the person on its button, from the sign-in while /v2/me loads", () => {
    const button = show();
    expect(button).toHaveTextContent("Alex Kim");
    expect(button).toHaveTextContent("alex@example.com");
    expect(within(button).getByText("AK")).toBeInTheDocument();
  });

  it("names the person by the name they saved, over the sign-in's", () => {
    me.data = {
      user: {
        id: "u1",
        email: "alex@example.com",
        name: "Sam Lee",
        signsInWithEmail: false,
      },
      organizations: [],
      activeOrganizationId: null,
    };
    const button = show();
    expect(button).toHaveTextContent("Sam Lee");
    expect(button).not.toHaveTextContent("Alex Kim");
    expect(within(button).getByText("SL")).toBeInTheDocument();
  });

  it("opens the account, as the dashboard's menu does, not a profile", async () => {
    const menu = await openMenu(show());
    expect(menu.getByText("alex@example.com")).toBeInTheDocument();
    expect(menu.getByRole("menuitem", { name: "Account" })).toHaveAttribute(
      "href",
      "/account",
    );
    expect(menu.queryByText("Profile")).toBeNull();
    // No organization yet, so no Settings.
    expect(menu.queryByRole("menuitem", { name: "Settings" })).toBeNull();
  });

  it("picks the theme in the menu, with no toggle of its own in the header", async () => {
    const button = show();
    expect(screen.getAllByRole("button")).toEqual([button]);
    const menu = await openMenu(button);
    expect(
      menu.getByRole("menuitemradio", { name: "System theme" }),
    ).toHaveAttribute("aria-checked", "true");
    await userEvent.click(
      menu.getByRole("menuitemradio", { name: "Dark theme" }),
    );
    expect(setTheme).toHaveBeenCalledWith("dark");
    // Picking a theme keeps the menu open, so Sign out is still there.
    await userEvent.click(
      within(await screen.findByRole("menu")).getByRole("menuitem", {
        name: "Sign out",
      }),
    );
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("falls back to the email when the person has no name", async () => {
    session.user = { id: "u2", email: "dana@example.com" };
    const button = show();
    expect(within(button).getByText("DA")).toBeInTheDocument();
    const menu = await openMenu(button);
    // The label's name line and its email line.
    expect(menu.getAllByText("dana@example.com")).toHaveLength(2);
  });
});
