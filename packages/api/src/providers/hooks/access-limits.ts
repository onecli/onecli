import type { SimRuleRow } from "../../services/policy-simulate/load-rules";
import type { PrincipalSet } from "../../services/policy-simulate/principal-set";
import { ServiceError } from "../../services/errors";
import type { AccessLimitInput } from "../../validations/policy";

/** The rule rows one reflection already loaded, for one agent's principals
 *  and one connection. */
export interface AccessLimitReflectArgs {
  orgRows: SimRuleRow[];
  workspaceRows: SimRuleRow[];
  principals: PrincipalSet;
  connectionId: string;
}

/**
 * What a build knows about the access limits stored on a connection rule.
 * Shared code only stores, clears and shows them. Reading what one means
 * is the build's.
 */
export interface AccessLimits {
  /** The form to store, or null when the limit restricts nothing. Throws a
   *  `ServiceError` when the build cannot read the limit. */
  canonical: (limit: unknown) => AccessLimitInput | null;
  /** The entries of `limit` outside `boundary`. Empty when it is inside. */
  outside: (limit: AccessLimitInput, boundary: AccessLimitInput) => string[];
  /** The organization's limit and the one that applies, for one agent and
   *  one connection. Shown only: the gateway enforces. */
  reflect: (args: AccessLimitReflectArgs) => {
    org: AccessLimitInput | null;
    effective: AccessLimitInput | null;
  };
}

const cannotRead = () =>
  new ServiceError(
    "UNPROCESSABLE",
    "This build cannot check access limits, so it does not store them.",
  );

/**
 * No build answer: a limit is never stored (refused, never dropped), and
 * none is shown. Clearing one still works.
 */
export const noAccessLimits: AccessLimits = {
  canonical: (limit) => {
    if (limit == null) return null;
    throw cannotRead();
  },
  outside: () => {
    throw cannotRead();
  },
  reflect: () => ({ org: null, effective: null }),
};

let current: AccessLimits = noAccessLimits;

/** Installed by `ensureEditionDefaults`, and by tests. `null` resets. */
export const initAccessLimits = (hook: AccessLimits | null): void => {
  current = hook ?? noAccessLimits;
};

export const getAccessLimits = (): AccessLimits => current;
