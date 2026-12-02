/**
 * The onprem edition's default policy validator: the edition DEFAULT for the
 * `policyValidator` provider hook when nothing is injected (cloud's default is
 * the build's `policyCheck` hook; tests still inject their own through the
 * `policyValidator` option or `initPolicyValidator`).
 *
 * Shape-only, no plan gating: onprem's single enforcing gateway executes
 * resource limits and conditions exactly like cloud's, so writes validate the
 * provider shape (`github-app` repositories / `dropbox` folders) and store
 * what passes. The shape check is the build's `policyShapeCheck` hook,
 * installed by `ensureEditionDefaults`. A build without one refuses resource
 * limits, since it cannot check them.
 *
 * No `validateTargets` either (absent = permissive, matching cloud): the
 * one-catalog gateway enforces every provider, so app targets need no
 * per-edition fence.
 *
 * CLIENT-BUNDLE: the `policyValidator` provider statically imports this
 * module, and that provider is client-reachable via the providers barrel —
 * import ONLY client-safe modules here (`ServiceError`-class things; never
 * the quota/plan graph, the DB client, or Node builtins).
 */
import type { PolicyShapeCheck } from "../hooks";
import type { PolicyValidator } from "../providers/hooks/policy-validator";
import { ServiceError } from "./errors";

let shapeCheck: PolicyShapeCheck | null = null;

/**
 * The build's shape check (`ApiHooks.policyShapeCheck`), installed by
 * `ensureEditionDefaults`. `null` (the default): resource limits are refused.
 */
export const initPolicyShapeCheck = (check: PolicyShapeCheck | null): void => {
  shapeCheck = check;
};

export const onpremPolicyValidator: PolicyValidator = {
  validate: async (_organizationId, provider, metadata, policy) => {
    if (!shapeCheck) {
      throw new ServiceError(
        "UNPROCESSABLE",
        "This build cannot check resource limits, so it does not store them.",
      );
    }
    return shapeCheck(provider, metadata, policy);
  },
};
