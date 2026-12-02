// `@private/plans` resolves here when this build has no `src/private` folder
// (tsconfig `paths`). No plan, no limits: the hooks report nothing, every
// quota is open, and the dialogs and banners render nothing.
interface ResourceQuota {
  current: number;
  limit: number;
  plan: string;
  atLimit: boolean;
  organizationId: string;
}

const nothing = <P extends object>(props: P): null => {
  void props;
  return null;
};

/** No usage to report: the plan locks stay off. */
export const useOrgUsage = (): { plan: never } | null => null;

export const useResourceQuota = (
  resourceName: string,
): ResourceQuota | null => {
  void resourceName;
  return null;
};

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const LimitReachedDialog = (
  props: DialogProps & {
    resourceName: string;
    current: number;
    limit: number;
    plan: string;
  },
): null => nothing(props);
export const UpgradeButton = nothing;
export const OverLimitBanner = nothing;
export const PaymentIssueBanner = nothing;
export const FeatureUpgradeDialog = (
  props: DialogProps & { feature: string | null },
): null => nothing(props);

/** No plans: sharing is not held back by one. */
export const planIncludesSharing = (plan: string): boolean => {
  void plan;
  return true;
};

/** No plans: nothing to upgrade. */
export const useOrgUpgradeOffered = (): boolean => false;

/** No features of its own: nothing for the build lock to add. */
export const buildFeatureLabels: Readonly<Record<string, string>> = {};

/** No plans: no feature is above one. */
export const isFeatureAbovePlan = (
  feature: string,
  plan: string | null,
): boolean => {
  void feature;
  void plan;
  return false;
};
