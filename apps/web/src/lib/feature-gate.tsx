"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import dynamic from "next/dynamic";
import {
  BUILD_FEATURE_LABELS,
  isBuildFeature,
} from "@onecli/api/lib/build-feature-labels";
import {
  buildFeatureLabels,
  isFeatureAbovePlan,
  useOrgUsage,
} from "@private/plans";
import { useInstance } from "@/hooks/use-instance";

// Loaded lazily and only rendered once a locked feature was actually hit, so
// the checkout UI (Stripe graph) stays out of every dashboard page's chunk.
const UpgradeDialog = dynamic(
  () => import("@private/plans").then((m) => m.FeatureUpgradeDialog),
  { ssr: false },
);

// Same lazy treatment for the dialog of a build that lacks the feature.
const AvailableOnCloudDialog = dynamic(
  () =>
    import("@/lib/components/available-on-cloud-dialog").then(
      (m) => m.AvailableOnCloudDialog,
    ),
  { ssr: false },
);

export interface FeatureGate {
  /** Whether `feature` is locked for this org/instance (drives the upfront lock UI). */
  isLocked: (feature: string) => boolean;
  /**
   * Call when the user selects a gated feature. If locked, opens the matching
   * dialog (the hosted upgrade where it applies, the "Available on OneCLI
   * Cloud" dialog in a build without the feature) and returns `true`, so the
   * caller aborts the selection. Returns `false` when the caller should proceed.
   */
  guard: (feature: string) => boolean;
}

/** The build's own labels first, then the shared table. */
const lockLabel = (feature: string): string | undefined => {
  if (Object.hasOwn(buildFeatureLabels, feature))
    return buildFeatureLabels[feature];
  if (isBuildFeature(feature)) return BUILD_FEATURE_LABELS[feature];
  return undefined;
};

const NOOP_GATE: FeatureGate = { isLocked: () => false, guard: () => false };

const FeatureGateContext = createContext<FeatureGate>(NOOP_GATE);

/**
 * Provides the feature gate to the dashboard and renders the single shared
 * lock dialog. Mounted once (see the dashboard layout) so consumers call
 * `useFeatureGate()` and never wire their own dialog.
 *
 * Two locks compose, and each disarms itself off its own turf:
 * - TIER lock (hosted): the usage read never fetches where no tiers run,
 *   so `plan` stays null on self-host and nothing plan-locks.
 * - BUILD lock (a build without the private features, which is the
 *   open-source build): `/v1/instance` reports `entitled: false` there, and
 *   `true` in every build that has them, so nothing locks there. The
 *   open-source build does reach this lock: its shared screens (a
 *   workspace's Share action, the rule editor's people picker) ask it
 *   before opening a control whose routes that build does not have.
 *
 * While either source is still loading (null) its lock is OFF, so nobody
 * is falsely gated; the server stays the source of
 * truth.
 */
export const FeatureGateProvider = ({ children }: { children: ReactNode }) => {
  const usage = useOrgUsage();
  const plan = usage?.plan ?? null;
  const instance = useInstance();

  const [open, setOpen] = useState(false);
  const [feature, setFeature] = useState<
    | { kind: "plan"; feature: string }
    | { kind: "build"; feature: string; label: string }
    | null
  >(null);

  const planLocked = useCallback(
    (f: string) => isFeatureAbovePlan(f, plan),
    [plan],
  );

  const buildLocked = useCallback(
    (f: string) =>
      lockLabel(f) !== undefined && instance !== null && !instance.entitled,
    [instance],
  );

  const isLocked = useCallback(
    (f: string) => planLocked(f) || buildLocked(f),
    [planLocked, buildLocked],
  );

  const guard = useCallback(
    (f: string) => {
      // planLocked() implies a feature the plan refuses; buildLocked() a
      // key of the build feature table.
      if (planLocked(f)) {
        setFeature({ kind: "plan", feature: f });
        setOpen(true);
        return true;
      }
      const label = lockLabel(f);
      if (label !== undefined && buildLocked(f)) {
        setFeature({ kind: "build", feature: f, label });
        setOpen(true);
        return true;
      }
      return false;
    },
    [planLocked, buildLocked],
  );

  const gate = useMemo<FeatureGate>(
    () => ({ isLocked, guard }),
    [isLocked, guard],
  );

  return (
    <FeatureGateContext.Provider value={gate}>
      {children}
      {feature?.kind === "plan" && (
        <UpgradeDialog
          open={open}
          onOpenChange={setOpen}
          feature={feature.feature}
        />
      )}
      {feature?.kind === "build" && (
        <AvailableOnCloudDialog
          open={open}
          onOpenChange={setOpen}
          title={feature.label}
        />
      )}
    </FeatureGateContext.Provider>
  );
};

export const useFeatureGate = (): FeatureGate => useContext(FeatureGateContext);
