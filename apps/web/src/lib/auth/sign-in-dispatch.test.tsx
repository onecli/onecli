// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

// The two client dispatchers render the local sign-in arm only when the
// server said `localSignIn`, and the build's own arm otherwise.

vi.mock("@/lib/auth/auth-provider-onprem", () => ({
  OnpremAuthProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="local-provider">{children}</div>
  ),
}));
vi.mock("@/lib/auth/login-content-onprem", () => ({
  OnpremLoginContent: () => <div data-testid="local-login" />,
}));
vi.mock("next/dynamic", () => ({
  default: () => {
    const BuildArm = ({ children }: { children?: React.ReactNode }) => (
      <div data-testid="build-arm">{children}</div>
    );
    return BuildArm;
  },
}));

import { AuthProviderImpl } from "./auth-provider";
import { LoginContent } from "./login-content";

const loginProps = {
  googleConfigured: false,
  emailConfigured: false,
  authMdUrl: null,
};

afterEach(cleanup);

describe("sign-in dispatchers", () => {
  it("local sign-in on: the local provider and the local form", () => {
    render(
      <>
        <AuthProviderImpl localSignIn>child</AuthProviderImpl>
        <LoginContent localSignIn {...loginProps} />
      </>,
    );
    expect(screen.getByTestId("local-provider")).toBeTruthy();
    expect(screen.getByTestId("local-login")).toBeTruthy();
    expect(screen.queryByTestId("build-arm")).toBeNull();
  });

  it("local sign-in off: the build's own arm for both, no local form", () => {
    render(
      <>
        <AuthProviderImpl localSignIn={false}>child</AuthProviderImpl>
        <LoginContent localSignIn={false} {...loginProps} />
      </>,
    );
    expect(screen.getAllByTestId("build-arm")).toHaveLength(2);
    expect(screen.queryByTestId("local-provider")).toBeNull();
    expect(screen.queryByTestId("local-login")).toBeNull();
  });
});
