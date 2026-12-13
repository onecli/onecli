// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthContextValue } from "@/lib/auth/types";
import type { KeysScreenProps } from "@/lib/screens/keys/keys-screen";

const auth = vi.hoisted(() => {
  const value: Pick<AuthContextValue, "signOut" | "signInWithPassword"> = {
    signOut: async () => undefined,
  };
  return { value };
});
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => auth.value }));

const seen = vi.hoisted(() => {
  const props: KeysScreenProps[] = [];
  return { props };
});
vi.mock("@/lib/screens/keys/keys-screen", () => ({
  KeysScreen: (props: KeysScreenProps) => {
    seen.props.push(props);
    return (
      <button type="button" onClick={props.onSignInAgain}>
        sign in again
      </button>
    );
  },
}));

const { ApiKeysPageBody } = await import("./api-keys-page-body");

const signOut = vi.fn<() => Promise<void>>();

afterEach(() => {
  seen.props.length = 0;
  signOut.mockReset();
});

describe("the API keys page", () => {
  // The Settings tabs name the page: no trail of its own.
  it("hands the screen the organization of the URL, with no trail", () => {
    auth.value = { signOut };
    render(<ApiKeysPageBody orgId="o1" />);
    expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
    expect(seen.props.at(-1)?.orgId).toBe("o1");
  });

  it("a sign-in with a password: the screen may ask for it", () => {
    auth.value = { signOut, signInWithPassword: async () => undefined };
    render(<ApiKeysPageBody orgId="o1" />);
    expect(seen.props.at(-1)?.canCheckPassword).toBe(true);
  });

  it("a sign-in with no password: the screen never asks for one", () => {
    auth.value = { signOut };
    render(<ApiKeysPageBody orgId="o1" />);
    expect(seen.props.at(-1)?.canCheckPassword).toBe(false);
  });

  it("signing in again signs the person out", async () => {
    signOut.mockResolvedValue(undefined);
    auth.value = { signOut };
    render(<ApiKeysPageBody orgId="o1" />);
    expect(signOut).not.toHaveBeenCalled();
    await userEvent.click(
      screen.getByRole("button", { name: "sign in again" }),
    );
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});
