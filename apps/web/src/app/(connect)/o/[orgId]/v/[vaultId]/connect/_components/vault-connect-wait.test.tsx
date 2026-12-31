// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ConnectGroupLayout from "@/app/(connect)/layout";
import VaultConnectLoading from "../loading";

const nav = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/o/o1/v/v1/connect",
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock("@/providers/auth-provider", () => ({
  useAuth: () => ({ isAuthenticated: false, isLoading: true }),
}));

beforeEach(() => {
  nav.query = "";
});

const shape = () => ({
  title: screen.queryByRole("heading")?.textContent?.trim() ?? null,
  buttons: [...document.querySelectorAll("[data-button-skeleton]")].map(
    (button) => button.textContent,
  ),
});

// The sign-in check and the page's own load draw the same picture, one
// after the other.
describe.each([
  [
    "while the sign-in is checked",
    <ConnectGroupLayout key="l">x</ConnectGroupLayout>,
  ],
  ["while the page loads", <VaultConnectLoading key="p" />],
])("a connect link %s", (_when, wait) => {
  it("for a host is its form, under its real title", () => {
    nav.query = "add=api.example.com";
    render(wait);
    expect(shape()).toEqual({
      title: "Add a key for api.example.com",
      buttons: ["Cancel", "Add service"],
    });
  });

  it("for an app is the card it stays on when the vault has it", () => {
    nav.query = "add=gmail";
    render(wait);
    expect(shape()).toEqual({
      title: "Loading",
      buttons: ["Connect another account"],
    });
  });

  it("for one more account is only the wait for the app's sign-in", () => {
    nav.query = "add=gmail&another=1";
    render(wait);
    expect(screen.getByRole("status")).toHaveTextContent("Opening the connect");
    expect(shape()).toEqual({ title: null, buttons: [] });
  });
});

it("holds room for the offer when an agent session asked", () => {
  const bars = () => document.querySelectorAll('[data-slot="skeleton"]').length;
  nav.query = "add=gmail";
  const { unmount } = render(<VaultConnectLoading />);
  const without = bars();
  unmount();
  nav.query = "add=gmail&session=ag1";
  render(<VaultConnectLoading />);
  expect(bars()).toBeGreaterThan(without);
});
