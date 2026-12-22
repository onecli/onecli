import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

// ── Sign-up without the members piece ──────────────────────────────────────
//
// Pinned to the real stand-in: a build that has no join links treats a
// `token` in the address as if it were not there. The visitor gets the
// ordinary sign-up, nothing looks the token up, and nothing sends them to
// /join (which that build does not have).

const state = vi.hoisted(() => ({
  redirects: [] as string[],
  rendered: [] as Record<string, unknown>[],
}));

vi.mock("@private/sharing-server", async () => {
  const real = await import("@/private-fallback/sharing-server");
  return { ...real, tokenSignUpPage: vi.fn(real.tokenSignUpPage) };
});
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    state.redirects.push(to);
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  GOOGLE_CLIENT_ID: "",
}));
vi.mock("@onecli/api/lib/registration", () => ({
  registrationState: async () => ({
    firstAccount: false,
    adoptsExistingInstall: false,
  }),
}));
vi.mock("@onecli/api/lib/logger", () => ({
  logger: { error: vi.fn() },
}));
vi.mock("@onecli/api/lib/agent-auth-discovery", () => ({
  authMdUrl: () => "https://onecli.example.test/auth.md",
}));
vi.mock("./_components/signup-content", () => ({
  SignupContent: (props: Record<string, unknown>) => {
    state.rendered.push(props);
    return null;
  },
}));

import { tokenSignUpPage } from "@private/sharing-server";
import SignupPage from "./page";

/** The props the page hands the form, read off the element it returns. */
const propsOf = (element: unknown) =>
  (element as { props: Record<string, unknown> }).props;

beforeEach(() => {
  state.redirects = [];
  vi.mocked(tokenSignUpPage).mockClear();
});

describe("sign-up, open-source build", () => {
  it("ignores a token in the address: the ordinary sign-up, nothing sent to /join", async () => {
    const page = await SignupPage({
      searchParams: Promise.resolve({ token: "tok-1" }),
    });
    // Exactly the ordinary sign-up's props: nothing from the token rides in.
    expect(Object.keys(propsOf(page)).sort()).toEqual([
      "adoptsExistingInstall",
      "authMdUrl",
      "firstAccount",
      "googleConfigured",
    ]);
    expect(propsOf(page)).toEqual({
      googleConfigured: false,
      firstAccount: false,
      adoptsExistingInstall: false,
      authMdUrl: "https://onecli.example.test/auth.md",
    });
    expect(tokenSignUpPage).toHaveBeenCalledWith("tok-1", false);
    expect(state.redirects).toEqual([]);
  });

  it("renders the same without a token, and asks nothing (the control)", async () => {
    const page = await SignupPage({ searchParams: Promise.resolve({}) });
    expect(propsOf(page)).toEqual({
      googleConfigured: false,
      firstAccount: false,
      adoptsExistingInstall: false,
      authMdUrl: "https://onecli.example.test/auth.md",
    });
    expect(tokenSignUpPage).not.toHaveBeenCalled();
  });

  it("draws the screen a build answers a token with, in place of the ordinary one", async () => {
    const own = { type: "own-screen", props: { mark: 1 } };
    vi.mocked(tokenSignUpPage).mockResolvedValueOnce(
      own as unknown as ReactElement,
    );
    const page = await SignupPage({
      searchParams: Promise.resolve({ token: "tok-2" }),
    });
    expect(page).toBe(own);
    expect(state.rendered).toEqual([]);
  });
});
