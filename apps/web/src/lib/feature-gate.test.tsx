// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { BUILD_FEATURE_LABELS } from "@onecli/api/lib/build-feature-labels";

// ── THE client gate of a build without the private features ──────────────────
//
// feature-gate is the single choke point every such control leans on
// (sharing, identity pickers, access limits).
// Three contracts, each mutation-detectable:
//   1. entitled:false (the open-source build) locks EXACTLY the feature keys, and
//      guard() opens the "Available on OneCLI Cloud" dialog (delete
//      `!instance.entitled` → arm 1 fails);
//   2. instance null (in flight) locks NOTHING — the documented
//      never-falsely-gate contract (invert the null check → arm 2 fails);
//   3. entitled:true (every build that has them) locks nothing.
// The tier lock is disarmed here (useOrgUsage → null, the self-host state);
// its hosted behavior belongs to the private suites.

const state = vi.hoisted(() => ({
  instance: null as {
    edition: string;
    entitled: boolean;
    version: string;
  } | null,
  // What the build adds to the lock table (`@private/plans`).
  buildLabels: {} as Record<string, string>,
}));

vi.mock("@private/plans", () => ({
  get buildFeatureLabels() {
    return state.buildLabels;
  },
  useOrgUsage: () => null,
  isFeatureAbovePlan: () => false,
  FeatureUpgradeDialog: () => <div data-testid="upgrade-dialog" />,
}));
vi.mock("@/hooks/use-instance", () => ({
  useInstance: () => state.instance,
}));
vi.mock("@/lib/components/available-on-cloud-dialog", () => ({
  AvailableOnCloudDialog: ({
    title,
    open,
  }: {
    title: string;
    open: boolean;
  }) => (open ? <div data-testid="cloud-dialog">{title}</div> : null),
}));

import { FeatureGateProvider, useFeatureGate } from "./feature-gate";

const FEATURES = Object.keys(BUILD_FEATURE_LABELS);

const Probe = () => {
  const gate = useFeatureGate();
  return (
    <div>
      {FEATURES.map((f) => (
        <span key={f} data-testid={`lock-${f}`}>
          {String(gate.isLocked(f))}
        </span>
      ))}
      <span data-testid="lock-added">{String(gate.isLocked("added"))}</span>
      <button data-testid="guard-added" onClick={() => gate.guard("added")}>
        guard added
      </button>
      <span data-testid="lock-nonfeature">
        {String(gate.isLocked("agents"))}
      </span>
      <button data-testid="guard" onClick={() => gate.guard("groups")}>
        guard
      </button>
    </div>
  );
};

const renderGate = () =>
  render(
    <FeatureGateProvider>
      <Probe />
    </FeatureGateProvider>,
  );

describe("feature-gate build lock", () => {
  it("entitled:false locks exactly the feature keys, and guard opens the cloud dialog", async () => {
    state.instance = { edition: "onprem", entitled: false, version: "t" };
    renderGate();
    for (const f of FEATURES) {
      expect(screen.getByTestId(`lock-${f}`).textContent, f).toBe("true");
    }
    expect(screen.getByTestId("lock-nonfeature").textContent).toBe("false");

    screen.getByTestId("guard").click();
    expect((await screen.findByTestId("cloud-dialog")).textContent).toBe(
      BUILD_FEATURE_LABELS.groups,
    );
    cleanup();
  });

  it("instance still loading (null) locks NOTHING — never falsely gate", () => {
    state.instance = null;
    renderGate();
    for (const f of FEATURES) {
      expect(screen.getByTestId(`lock-${f}`).textContent, f).toBe("false");
    }
    screen.getByTestId("guard").click();
    expect(screen.queryByTestId("cloud-dialog")).toBeNull();
    cleanup();
  });

  it("locks a build-added key with its label", async () => {
    state.instance = { edition: "onprem", entitled: false, version: "t" };
    state.buildLabels = { added: "A feature of this build" };
    renderGate();
    expect(screen.getByTestId("lock-added").textContent).toBe("true");
    screen.getByTestId("guard-added").click();
    expect((await screen.findByTestId("cloud-dialog")).textContent).toBe(
      "A feature of this build",
    );
    cleanup();
    state.buildLabels = {};
  });

  it("ignores that key when the build lacks it", () => {
    state.instance = { edition: "onprem", entitled: false, version: "t" };
    renderGate();
    expect(screen.getByTestId("lock-added").textContent).toBe("false");
    cleanup();
  });

  it("entitled:true locks nothing", () => {
    state.instance = { edition: "onprem", entitled: true, version: "t" };
    renderGate();
    for (const f of FEATURES) {
      expect(screen.getByTestId(`lock-${f}`).textContent, f).toBe("false");
    }
    screen.getByTestId("guard").click();
    expect(screen.queryByTestId("cloud-dialog")).toBeNull();
    cleanup();
  });
});
