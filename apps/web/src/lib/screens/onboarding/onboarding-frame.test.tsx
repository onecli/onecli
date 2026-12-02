// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/image", () => ({
  default: ({ alt, className }: { alt: string; className?: string }) => (
    <span role="img" aria-label={alt} className={className} />
  ),
}));

import { OnboardingFrame } from "./onboarding-frame";

afterEach(cleanup);

describe("the onboarding frame", () => {
  it("is the page's main landmark, with the title as its one h1", () => {
    render(
      <OnboardingFrame title="Create your account" subtitle="One line.">
        <p>body</p>
      </OnboardingFrame>,
    );
    expect(screen.getAllByRole("main")).toHaveLength(1);
    const headings = screen.getAllByRole("heading");
    expect(headings).toHaveLength(1);
    expect(headings[0]?.tagName).toBe("H1");
    expect(headings[0]?.textContent).toBe("Create your account");
    expect(screen.getByText("One line.")).toBeTruthy();
    expect(screen.getByText("body")).toBeTruthy();
  });

  it("puts the word mark in the card before an account exists, and in the bar after", () => {
    const { container } = render(
      <OnboardingFrame title="t">
        <p>body</p>
      </OnboardingFrame>,
    );
    const card = () => container.querySelector(".bg-card");
    const bar = () => container.querySelector("main > div.h-\\[76px\\]");
    expect(card()?.querySelectorAll('[aria-label="OneCLI"]')).toHaveLength(2);
    expect(bar()?.querySelectorAll('[aria-label="OneCLI"]')).toHaveLength(0);

    cleanup();
    const second = render(
      <OnboardingFrame title="t" brand="bar">
        <p>body</p>
      </OnboardingFrame>,
    );
    expect(
      second.container
        .querySelector(".bg-card")
        ?.querySelectorAll('[aria-label="OneCLI"]'),
    ).toHaveLength(0);
    expect(
      second.container
        .querySelector("main > div.h-\\[76px\\]")
        ?.querySelectorAll('[aria-label="OneCLI"]'),
    ).toHaveLength(2);
  });

  it("draws an icon in place of the card's mark", () => {
    const { container } = render(
      <OnboardingFrame title="Done" icon={<svg data-testid="tick" />}>
        <p>body</p>
      </OnboardingFrame>,
    );
    expect(screen.getByTestId("tick")).toBeTruthy();
    expect(
      container
        .querySelector(".bg-card")
        ?.querySelectorAll('[aria-label="OneCLI"]'),
    ).toHaveLength(0);
  });

  it("is narrow unless asked to be wide", () => {
    const column = (wide?: boolean) => {
      const { container } = render(
        <OnboardingFrame title="t" wide={wide}>
          <p>body</p>
        </OnboardingFrame>,
      );
      const name =
        container.querySelector("[data-onboarding-column]")?.className ?? "";
      cleanup();
      return name;
    };
    expect(column()).toContain("max-w-[432px]");
    expect(column()).not.toContain("max-w-[556px]");
    expect(column(true)).toContain("max-w-[556px]");
    expect(column(true)).not.toContain("max-w-[432px]");
  });

  it("puts the way out at the right end of the bar", () => {
    const { container } = render(
      <OnboardingFrame
        title="t"
        barAction={<button type="button">Skip</button>}
      >
        <p>body</p>
      </OnboardingFrame>,
    );
    const bar = container.querySelector("main > div.h-\\[76px\\]");
    expect(bar?.lastElementChild?.textContent).toBe("Skip");
  });

  it("hides its backdrop from assistive tech and from clicks", () => {
    const { container } = render(
      <OnboardingFrame title="t">
        <p>body</p>
      </OnboardingFrame>,
    );
    const backdrop = container.querySelector("main > div");
    expect(backdrop?.getAttribute("aria-hidden")).toBe("true");
    expect(backdrop?.className).toContain("pointer-events-none");
    expect(backdrop?.querySelectorAll("svg")).toHaveLength(2);
  });
});

describe("which screens draw in the onboarding frame", () => {
  const AUTH = join(import.meta.dirname, "..", "..", "auth");
  const source = (file: string) => readFileSync(join(AUTH, file), "utf8");

  it("signing in, forgetting a password and resetting one keep their own screen", () => {
    for (const file of [
      "login-content-onprem.tsx",
      "forgot-password-content.tsx",
      "reset-password-content.tsx",
    ]) {
      const text = source(file);
      expect(text, file).toContain("<AuthScreen");
      expect(text, file).not.toContain("OnboardingFrame");
    }
  });

  it("creating an account draws in the frame, and not in the sign-in screen", () => {
    const text = source("signup-content-onprem.tsx");
    expect(text).toContain("<OnboardingFrame");
    expect(text).not.toContain("AuthScreen");
  });
});
