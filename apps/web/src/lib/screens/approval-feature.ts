/**
 * The plan feature that adding an approval needs: "Needs approval" on a
 * service or a tool, "Ask" on a rule. Only adding one: a plan without it
 * keeps the approvals already saved, so a control still offers the choice
 * where it is what is saved.
 */
export const APPROVAL_FEATURE = "policy.manual_approval";

/** A save refused because it adds an approval the plan does not have. */
export const APPROVAL_REFUSED =
  'Not saved. "Needs approval" is not part of this organization\'s plan.';
