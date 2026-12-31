// `@private/plans` resolves here when this build has no `src/private` folder
// (tsconfig `paths`). No plans: the usage read reports nothing, no feature
// is above a plan, the upgrade dialog renders nothing, no Settings page
// needs a plan feature, and the lock words never show.
import type { LockWords } from "@/lib/feature-gate";
import type { ScreenPage } from "@/lib/navigation";

/** No usage to report: the plan locks stay off. */
export const useOrgUsage = (): { plan: never } | null => null;

export const FeatureUpgradeDialog = (props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  feature: string | null;
}): null => {
  void props;
  return null;
};

/** No plans: no feature is above one. */
export const isFeatureAbovePlan = (
  feature: string,
  plan: string | null,
): boolean => {
  void feature;
  void plan;
  return false;
};

/** No plans: no Settings page needs a plan feature. */
export const settingsPageFeatures: Readonly<
  Partial<Record<ScreenPage, readonly string[]>>
> = {};

/** Nothing locks here, so these never show. Were one to, it says no more than this deployment. */
export const lockWords: LockWords = {
  locked: "not available on this deployment",
  limitLocked: "Limits are not available on this deployment.",
  limitKept: "This deployment keeps this limit, but cannot change it.",
  approvalLocked: "Approvals are not available on this deployment.",
  approvalKept:
    "This deployment keeps the approvals already set, but cannot add new ones.",
  seeOptions: "Learn more",
};
