import { createEditionSlot } from "../edition-state";
import { buildFeaturesOn } from "../../lib/build-features";
import { ServiceError } from "../../services/errors";
import type { TenantScope } from "../../services/tenant-scope";

/** Scope of a policy-rule write, the same shape as `TenantScope`. */
export type RuleWriteScope = TenantScope;

/**
 * Authorizes which policy-rule actions an org may write. The self-host default
 * refuses rules that name a group of people unless the build installed its
 * access checker (`lib/build-features.ts`), the build that has group support
 * (#51: approvals, rate limits and deny stay free on self-host); the cloud
 * default is the plan-based gate, injected by
 * `ensureEditionDefaults()`, keeping the quota/plan service (and its Redis
 * client) out of client bundles. The `ruleActionGate` option and
 * `initRuleActionGate` remain as overrides for tests (null resets to the
 * edition default).
 *
 * Called by the policy-rule service itself, so every write path — HTTP routes,
 * server actions, workspace scope and org scope — is gated in one place and no
 * caller can bypass it.
 */
export interface RuleActionGate {
  assertAllowed(scope: RuleWriteScope, actions: string[]): Promise<void>;
}

const onpremRuleActionGate: RuleActionGate = {
  assertAllowed: async (_scope, actions) => {
    // Only the GROUP arm of identity targeting needs the build's support.
    // Rules naming individual users stay free ("identity_directory" alone,
    // which cloud gates by plan, deliberately passes here).
    if (actions.includes("identity_directory_group") && !buildFeaturesOn()) {
      throw new ServiceError("FORBIDDEN", "Not available on this deployment.");
    }
  },
};

const slot = createEditionSlot<RuleActionGate>(
  "ruleActionGate",
  onpremRuleActionGate,
);

export const initRuleActionGate = (a: RuleActionGate | null) => slot.init(a);

/** Package-internal: the edition-defaults injector. Not exported from the barrel. */
export const setDefaultRuleActionGate = (a: RuleActionGate) =>
  slot.setCloudDefault(a);

export const getRuleActionGate = (): RuleActionGate => slot.get();
