import { describe, expect, it } from "vitest";
import { comparePolicyRules } from "../../lib/policy-rule-order";
import { evaluatePolicyOutcome } from "./evaluator";
import type { NewRule, PolicyRequest } from "./types";

// A tie between two rules of one priority. The evaluator sorts by priority
// only and keeps the order its loader gave it for a tie, so this feeds it the
// rows the way the loaders now order them and checks the winner.
//
// The two rules are the ones the gateway's test uses
// (`equal_priority_first_match_is_deterministic_by_stable_id` in
// policy-engine/src/evaluate.rs): same priority, stable ids "stable-a" and
// "stable-b", row ids in the opposite order. Both languages must pick
// "stable-a", the allow rule.

interface Row {
  id: string;
  logicalId: string;
  rule: NewRule;
}

const rule = (name: string, action: "allow" | "block"): NewRule => ({
  scope: "workspace",
  priority: 5,
  isDefault: false,
  source: "custom",
  name,
  identities: [],
  targets: [
    {
      kind: "network",
      hostPattern: "api.example.com",
      pathPattern: null,
      method: null,
    },
  ],
  action,
  requireApproval: false,
  rateLimit: null,
  rateLimitWindow: null,
  conditions: null,
});

const ALLOW: Row = {
  id: "row-2",
  logicalId: "stable-a",
  rule: rule("stable-a", "allow"),
};
const BLOCK: Row = {
  id: "row-1",
  logicalId: "stable-b",
  rule: rule("stable-b", "block"),
};

const request: PolicyRequest = {
  host: "api.example.com",
  path: "/x",
  method: "GET",
  agentId: "agent-1",
  hasInjections: false,
  isLlmHost: false,
};

/** What a loader hands the evaluator: the rows in the one rule order. */
const asLoaded = (rows: Row[]): NewRule[] =>
  [...rows]
    .sort((a, b) =>
      comparePolicyRules(
        { ...a, priority: a.rule.priority },
        { ...b, priority: b.rule.priority },
      ),
    )
    .map((r) => r.rule);

describe("two rules of one priority", () => {
  it("the lower stable id decides, whatever order the rows were stored in", () => {
    for (const stored of [
      [ALLOW, BLOCK],
      [BLOCK, ALLOW],
    ]) {
      const outcome = evaluatePolicyOutcome(asLoaded(stored), request);
      expect(outcome).toMatchObject({
        kind: "rule",
        rule: { name: "stable-a", action: "allow" },
      });
    }
  });

  it("the row id does not decide: it is in the opposite order here", () => {
    expect(ALLOW.id > BLOCK.id).toBe(true);
    expect(asLoaded([BLOCK, ALLOW]).map((r) => r.name)).toEqual([
      "stable-a",
      "stable-b",
    ]);
  });

  it("rows that share a stable id fall back to the row id", () => {
    const first = { priority: 5, logicalId: "stable-a", id: "row-1" };
    const second = { priority: 5, logicalId: "stable-a", id: "row-2" };
    expect(comparePolicyRules(first, second)).toBeLessThan(0);
    expect(comparePolicyRules(second, first)).toBeGreaterThan(0);
    expect(comparePolicyRules(first, first)).toBe(0);
  });

  it("priority still comes first", () => {
    const early = { priority: 1, logicalId: "stable-z", id: "row-9" };
    const late = { priority: 2, logicalId: "stable-a", id: "row-1" };
    expect(comparePolicyRules(early, late)).toBeLessThan(0);
  });
});
