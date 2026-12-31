// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

// ── The plan lock every gated control leans on ───────────────────────────────
//
// Four contracts, each mutation-detectable:
//   1. outside the provider, nothing locks and guard() lets every click on;
//   2. inside it, a feature the plan lacks locks, and guard() opens the one
//      upgrade dialog for that feature and tells the caller to stop;
//   3. with no plan known (still loading, or a build without plans) nothing
//      locks: nobody is gated on a guess, and the server stays the judge;
//   4. a lock says what the build's words say, inside the provider and out.

const state = vi.hoisted(() => ({
  plan: null as string | null,
  /** The features the plan in `state.plan` lacks. */
  above: [] as string[],
}));
// Made-up words: this also runs in the open-source build.
const WORDS = vi.hoisted(() => ({
  locked: "locked-word",
  limitLocked: "limit-locked-word",
  limitKept: "limit-kept-word",
  approvalLocked: "approval-locked-word",
  approvalKept: "approval-kept-word",
  seeOptions: "options-word",
}));

vi.mock("@private/plans", () => ({
  useOrgUsage: () => (state.plan === null ? null : { plan: state.plan }),
  isFeatureAbovePlan: (feature: string, plan: string | null) =>
    plan !== null && state.above.includes(feature),
  lockWords: WORDS,
  FeatureUpgradeDialog: ({
    open,
    feature,
  }: {
    open: boolean;
    feature: string | null;
  }) => (open ? <div data-testid="upgrade-dialog">{feature}</div> : null),
}));
// The dialog is loaded lazily in the app; a test renders the stand-in at once.
vi.mock("next/dynamic", async () => {
  const plans = await import("@private/plans");
  return { default: () => plans.FeatureUpgradeDialog };
});

import { FeatureGateProvider, useFeatureGate } from "./feature-gate";

/** What a gated control sees, and what its click is told. */
const answers: boolean[] = [];

const Probe = () => {
  const gate = useFeatureGate();
  return (
    <div>
      <span data-testid="lock-groups">{String(gate.isLocked("groups"))}</span>
      <span data-testid="lock-limit">
        {String(gate.isLocked("policy.rate_limit"))}
      </span>
      <button onClick={() => answers.push(gate.guard("groups"))}>groups</button>
      <button onClick={() => answers.push(gate.guard("policy.rate_limit"))}>
        limit
      </button>
      <span data-testid="words">{gate.words.limitLocked}</span>
    </div>
  );
};

const lock = (feature: string) =>
  screen.getByTestId(`lock-${feature}`).textContent;
const click = (name: string) =>
  act(() => screen.getByRole("button", { name }).click());

afterEach(() => {
  cleanup();
  state.plan = null;
  state.above = [];
  answers.length = 0;
});

describe("the feature gate", () => {
  it("outside the provider: nothing locks and every click goes on", () => {
    state.plan = "free";
    state.above = ["groups"];
    render(<Probe />);
    expect(lock("groups")).toBe("false");
    click("groups");
    expect(answers).toEqual([false]);
    expect(screen.queryByTestId("upgrade-dialog")).toBeNull();
  });

  it("locks what the plan lacks, and only that", () => {
    state.plan = "free";
    state.above = ["groups"];
    render(
      <FeatureGateProvider>
        <Probe />
      </FeatureGateProvider>,
    );
    expect(lock("groups")).toBe("true");
    expect(lock("limit")).toBe("false");
  });

  it("guard() on a locked feature opens its upgrade dialog and stops the click", () => {
    state.plan = "free";
    state.above = ["groups"];
    render(
      <FeatureGateProvider>
        <Probe />
      </FeatureGateProvider>,
    );
    expect(screen.queryByTestId("upgrade-dialog")).toBeNull();
    click("limit");
    expect(answers).toEqual([false]);
    expect(screen.queryByTestId("upgrade-dialog")).toBeNull();
    click("groups");
    expect(answers).toEqual([false, true]);
    expect(screen.getByTestId("upgrade-dialog").textContent).toBe("groups");
  });

  it("locks nothing while no plan is known", () => {
    state.above = ["groups", "policy.rate_limit"];
    render(
      <FeatureGateProvider>
        <Probe />
      </FeatureGateProvider>,
    );
    expect(lock("groups")).toBe("false");
    expect(lock("limit")).toBe("false");
    click("groups");
    expect(answers).toEqual([false]);
    expect(screen.queryByTestId("upgrade-dialog")).toBeNull();
  });

  it("says the build's lock words, inside the provider and out", () => {
    render(<Probe />);
    expect(screen.getByTestId("words").textContent).toBe(WORDS.limitLocked);
    cleanup();
    render(
      <FeatureGateProvider>
        <Probe />
      </FeatureGateProvider>,
    );
    expect(screen.getByTestId("words").textContent).toBe(WORDS.limitLocked);
  });
});
