import { beforeEach, describe, expect, it, vi } from "vitest";
import { installTestCapabilities } from "@onecli/api/testing/build-capabilities";

// The four local sign-in pages ask the installed `localSignIn` answer on the
// server. With it off (a build with its own sign-in, or private code that
// did not install), each sends the visitor to the login and offers no local
// form. With it on, each renders.

const state = vi.hoisted(() => ({
  redirects: [] as string[],
  email: true,
}));
const AUTH_MD_URL = vi.hoisted(() => "https://onecli.example.test/auth.md");

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    state.redirects.push(to);
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));
vi.mock("@onecli/api/services/email-service", () => ({
  isEmailConfigured: () => state.email,
}));
vi.mock("@onecli/api/lib/registration", () => ({
  registrationState: async () => ({
    firstAccount: false,
    adoptsExistingInstall: false,
  }),
}));
vi.mock("@onecli/api/lib/logger", () => {
  const logger = {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
  return { logger: { ...logger, child: () => logger } };
});
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/env")>()),
  GOOGLE_CLIENT_ID: "google-client",
}));
vi.mock("@onecli/api/lib/agent-auth-discovery", () => ({
  authMdUrl: () => AUTH_MD_URL,
}));
vi.mock("./login/_components/login-content", () => ({
  LoginContent: () => null,
}));
vi.mock("./signup/_components/signup-content", () => ({
  SignupContent: () => null,
}));
vi.mock("./forgot-password/_components/forgot-password-content", () => ({
  ForgotPasswordContent: () => null,
}));
vi.mock("./reset-password/_components/reset-password-content", () => ({
  ResetPasswordContent: () => null,
}));

import LoginPage from "./login/page";
import SignupPage from "./signup/page";
import ForgotPasswordPage from "./forgot-password/page";
import ResetPasswordPage from "./reset-password/page";

const props = (element: unknown) =>
  (element as { props: Record<string, unknown> }).props;

const noToken = { searchParams: Promise.resolve({}) };

beforeEach(() => {
  state.redirects = [];
  state.email = true;
});

describe("local sign-in pages, local sign-in off", () => {
  beforeEach(() => installTestCapabilities(true));

  it("sign-up, forgot and reset send the visitor to the login", async () => {
    await expect(SignupPage(noToken)).rejects.toThrow("NEXT_REDIRECT");
    expect(() => ForgotPasswordPage()).toThrow("NEXT_REDIRECT");
    expect(() => ResetPasswordPage()).toThrow("NEXT_REDIRECT");
    expect(state.redirects).toEqual([
      "/auth/login",
      "/auth/login",
      "/auth/login",
    ]);
  });

  it("login offers neither Google nor a reset link", async () => {
    expect(props(await LoginPage())).toEqual({
      localSignIn: false,
      googleConfigured: false,
      emailConfigured: false,
      // The build's own sign-in links its own auth.md.
      authMdUrl: null,
    });
  });
});

describe("local sign-in pages, local sign-in on", () => {
  beforeEach(() => installTestCapabilities(false));

  it("sign-up, forgot and reset render", async () => {
    await SignupPage(noToken);
    ForgotPasswordPage();
    ResetPasswordPage();
    expect(state.redirects).toEqual([]);
  });

  it("login offers Google and a reset link when both are configured", async () => {
    expect(props(await LoginPage())).toEqual({
      localSignIn: true,
      googleConfigured: true,
      emailConfigured: true,
      authMdUrl: AUTH_MD_URL,
    });
  });

  it("sign-up points an agent to this install's own auth.md", async () => {
    expect(props(await SignupPage(noToken))).toMatchObject({
      authMdUrl: AUTH_MD_URL,
    });
  });
});
