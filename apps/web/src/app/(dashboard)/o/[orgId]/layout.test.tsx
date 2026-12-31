// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The organization layout mounts the feature gate around every screen, and
 * its banners. Without it every `useFeatureGate()` answers "open", so a
 * control the plan lacks shows no lock and the server's refusal is the
 * first anyone hears of it (the regression this pins).
 */

vi.mock("@/hooks/use-live-changes", () => ({ useLiveChanges: vi.fn() }));
vi.mock("@private/plans", () => ({
  useOrgUsage: () => ({ plan: "free" }),
  isFeatureAbovePlan: (feature: string) => feature === "groups",
  lockWords: {},
  FeatureUpgradeDialog: () => null,
}));
vi.mock("@private/org-banners", () => ({
  OrgBanners: () => <GateProbe name="banners" />,
}));
vi.mock("./_components/org-gate", () => ({
  OrgGate: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/lib/dashboard/set-default-org-cookie", () => ({
  SetDefaultOrgCookie: () => null,
}));

import { useFeatureGate } from "@/lib/feature-gate";
import ScreensLayout from "./layout";

/** Says whether the gate it sees locks groups. */
const GateProbe = ({ name }: { name: string }) => {
  const gate = useFeatureGate();
  return <p data-testid={name}>{String(gate.isLocked("groups"))}</p>;
};

afterEach(cleanup);

describe("the organization layout", () => {
  it("gives every screen and the banners the plan's feature gate", async () => {
    render(
      await ScreensLayout({
        children: <GateProbe name="screen" />,
        params: Promise.resolve({ orgId: "org-1" }),
      }),
    );
    expect(screen.getByTestId("screen").textContent).toBe("true");
    expect(screen.getByTestId("banners").textContent).toBe("true");
  });
});
