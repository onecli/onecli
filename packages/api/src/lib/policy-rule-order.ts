import type { Prisma } from "@onecli/db";

/**
 * The one order of policy rules: priority, then the rule's stable id, then
 * its row id.
 *
 * Rules are first-match, so the order IS the policy. Two rules may hold the
 * same priority (nothing in the database forbids it), and the order between
 * them must not move. A publish copies every rule into a new row with a new
 * `id`, so the row id alone cannot hold a tie still. `logicalId` is copied
 * from a draft onto each of its published rows, so it can. The row id comes
 * last only to make the order total: nothing makes `logicalId` unique.
 *
 * The gateway sorts by the same three keys (`ORDER BY r.priority,
 * r.logical_id, r.id`, and `first_match` in the policy engine). Both ids are
 * lowercase UUID text, so PostgreSQL, Rust and JavaScript agree on them.
 */
export const POLICY_RULE_ORDER = [
  { priority: "asc" },
  { logicalId: "asc" },
  { id: "asc" },
] satisfies Prisma.PolicyRuleV2OrderByWithRelationInput[];

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** `POLICY_RULE_ORDER` for rows already in memory. */
export const comparePolicyRules = (
  a: { priority: number; logicalId: string; id: string },
  b: { priority: number; logicalId: string; id: string },
): number =>
  a.priority - b.priority ||
  byText(a.logicalId, b.logicalId) ||
  byText(a.id, b.id);
