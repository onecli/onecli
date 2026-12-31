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
import { isFeatureAbovePlan, lockWords, useOrgUsage } from "@private/plans";

// Loaded lazily and only rendered once a locked feature was actually hit, so
// the checkout UI stays out of every dashboard page's chunk.
const UpgradeDialog = dynamic(
  () => import("@private/plans").then((m) => m.FeatureUpgradeDialog),
  { ssr: false },
);

/**
 * What a lock says, in the words of the build that locks. Shared screens
 * draw these and never word a lock themselves: a build without plans
 * never locks, so its words never show.
 */
export interface LockWords {
  /** After the name of what is locked: a Settings tab, a choice. */
  locked: string;
  /** Under a rule's limit switch, when no limit can be set. */
  limitLocked: string;
  /** Under a rule's limit switch, when the rule keeps a limit it cannot change. */
  limitKept: string;
  /** By a choice of approval, when none can be added. */
  approvalLocked: string;
  /** The same, when what is saved holds an approval, which stays. */
  approvalKept: string;
  /** The control that opens the upgrade dialog. */
  seeOptions: string;
}

export interface FeatureGate {
  /** Whether the organization's plan lacks `feature` (drives the upfront lock). */
  isLocked: (feature: string) => boolean;
  /**
   * Call when the user picks a gated control. If it is locked, opens the
   * upgrade dialog for it and returns `true`, so the caller stops there.
   * Returns `false` when the caller should go on.
   */
  guard: (feature: string) => boolean;
  /** What a lock says. */
  words: LockWords;
}

const OPEN_GATE: FeatureGate = {
  isLocked: () => false,
  guard: () => false,
  words: lockWords,
};

const FeatureGateContext = createContext<FeatureGate>(OPEN_GATE);

/**
 * Gives the screens of one organization its feature gate and renders the
 * one upgrade dialog they share. Mounted once, by the organization layout
 * (`o/[orgId]/layout.tsx`), so a control calls `useFeatureGate()` and never
 * wires a dialog of its own.
 *
 * The lock follows the organization's plan, the same answer the server
 * enforces. Where there are no plans (a self-hosted build) the usage read
 * never runs, so nothing locks. While the plan is still loading nothing
 * locks either, so nobody is gated on a guess: the server stays the source
 * of truth.
 */
export const FeatureGateProvider = ({ children }: { children: ReactNode }) => {
  const plan = useOrgUsage()?.plan ?? null;
  const [open, setOpen] = useState(false);
  const [feature, setFeature] = useState<string | null>(null);

  const isLocked = useCallback(
    (f: string) => isFeatureAbovePlan(f, plan),
    [plan],
  );

  const guard = useCallback(
    (f: string) => {
      if (!isLocked(f)) return false;
      setFeature(f);
      setOpen(true);
      return true;
    },
    [isLocked],
  );

  const gate = useMemo<FeatureGate>(
    () => ({ isLocked, guard, words: lockWords }),
    [isLocked, guard],
  );

  return (
    <FeatureGateContext.Provider value={gate}>
      {children}
      {feature !== null && (
        <UpgradeDialog open={open} onOpenChange={setOpen} feature={feature} />
      )}
    </FeatureGateContext.Provider>
  );
};

export const useFeatureGate = (): FeatureGate => useContext(FeatureGateContext);
