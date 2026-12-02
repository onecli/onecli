import { describe, expect, it } from "vitest";
import {
  evaluatePolicyOutcome,
  evaluateNew,
  outcomeToDecision,
} from "./evaluator";
import type { NewRule, PolicyRequest } from "./types";

// The ATTRIBUTED evaluation (step 9 visibility): `evaluatePolicyOutcome` names
// the deciding rule / Default Rule; `evaluateNew` is its collapsing wrapper, so
// the golden corpus remains the behavior proof — these tests pin only the
// attribution facets the corpus can't see (which rule/level/managed decided).

const rule = (over: Partial<NewRule>): NewRule => ({
  scope: "workspace",
  priority: 0,
  isDefault: false,
  source: "custom",
  name: "rule",
  identities: [],
  targets: [
    {
      kind: "network",
      hostPattern: "api.example.com",
      pathPattern: null,
      method: null,
    },
  ],
  action: "allow",
  requireApproval: false,
  rateLimit: null,
  rateLimitWindow: null,
  conditions: null,
  ...over,
});

const request = (over: Partial<PolicyRequest> = {}): PolicyRequest => ({
  host: "api.example.com",
  path: "/v1/thing",
  method: "GET",
  agentId: "agent-1",
  hasInjections: true,
  isLlmHost: false,
  ...over,
});

const orgDefault = (action: "allow" | "block"): NewRule =>
  rule({
    scope: "organization",
    isDefault: true,
    name: `org default ${action}`,
    action,
    targets: [],
  });
const workspaceDefault = (action: "allow" | "block"): NewRule =>
  rule({
    scope: "workspace",
    isDefault: true,
    name: `workspace default ${action}`,
    action,
    targets: [],
  });

describe("evaluatePolicyOutcome attribution", () => {
  it("names the explicit rule that decided", () => {
    const block = rule({ name: "block-example", action: "block" });
    const outcome = evaluatePolicyOutcome(
      [block, orgDefault("allow"), workspaceDefault("allow")],
      request(),
    );

    expect(outcome).toEqual({ kind: "rule", rule: block });
    expect(outcomeToDecision(outcome)).toEqual({ action: "block" });
  });

  it("attributes a deny-default to the ORG default first when both block", () => {
    const od = orgDefault("block");
    const pd = workspaceDefault("block");
    const outcome = evaluatePolicyOutcome([od, pd], request());

    expect(outcome).toEqual({
      kind: "denyDefault",
      level: "organization",
      rule: od,
    });
    expect(outcomeToDecision(outcome)).toEqual({
      action: "block",
      byDefault: true,
    });
  });

  it("attributes a lone workspace default Block (allowlist mode) to the workspace", () => {
    const pd = workspaceDefault("block");
    const outcome = evaluatePolicyOutcome([orgDefault("allow"), pd], request());

    expect(outcome).toEqual({
      kind: "denyDefault",
      level: "workspace",
      rule: pd,
    });
  });

  it("reports an unmanaged allow (deny-defaults disarmed by the carve)", () => {
    const outcome = evaluatePolicyOutcome(
      [orgDefault("block"), workspaceDefault("block")],
      request({ hasInjections: false }),
    );

    expect(outcome).toEqual({ kind: "allow", managed: false });
    expect(outcomeToDecision(outcome)).toEqual({ action: "allow" });
  });

  it("reports a managed allow when every default allows", () => {
    const outcome = evaluatePolicyOutcome(
      [orgDefault("allow"), workspaceDefault("allow")],
      request({ host: "other.example.com" }),
    );

    expect(outcome).toEqual({ kind: "allow", managed: true });
  });

  it("collapses every arm to the exact corpus-contract decision", () => {
    // Concrete expected decisions (not just wrapper equality — evaluateNew IS
    // the composition, so a pure f(x)===f(x) loop could never fail): each arm
    // incl. the rate modifier collapses to the decision the corpus contract
    // demands.
    const cases: [NewRule[], PolicyRequest, ReturnType<typeof evaluateNew>][] =
      [
        [[rule({ action: "block" })], request(), { action: "block" }],
        [
          [orgDefault("block")],
          request(),
          { action: "block", byDefault: true },
        ],
        [
          [orgDefault("allow")],
          request({ isLlmHost: true }),
          { action: "allow" },
        ],
        [
          [rule({ requireApproval: true })],
          request(),
          { action: "allow", requireApproval: true },
        ],
        [
          [rule({ rateLimit: 5, rateLimitWindow: "minute" })],
          request(),
          { action: "allow", rateLimit: 5, rateLimitWindow: "minute" },
        ],
      ];
    for (const [rules, req, expected] of cases) {
      expect(evaluateNew(rules, req)).toEqual(expected);
      expect(outcomeToDecision(evaluatePolicyOutcome(rules, req))).toEqual(
        expected,
      );
    }
  });
});

// Item permission rules govern their item: a request is decided by the
// strictest of the items it carries, whatever order they were written in,
// and a custom rule may tighten an item but never loosen it. The corpus
// carries the same pairs for both ports (`item permission:` cases).
describe("item permission rules", () => {
  const HOST = "httpbin.org";
  const key = (
    secretId: string,
    priority: number,
    level: "allow" | "ask" | "never",
    host = HOST,
  ): NewRule =>
    rule({
      source: "permission",
      name: `key ${secretId}`,
      priority,
      action: level === "never" ? "block" : "allow",
      requireApproval: level === "ask",
      targets: [{ kind: "secret", hostPatterns: [host], secretId }],
    });
  const net = (
    name: string,
    priority: number,
    level: "allow" | "ask" | "never",
  ): NewRule =>
    rule({
      name,
      priority,
      action: level === "never" ? "block" : "allow",
      requireApproval: level === "ask",
      targets: [
        { kind: "network", hostPattern: HOST, pathPattern: null, method: null },
      ],
    });
  const carrying = (ids: string[]): PolicyRequest =>
    request({ host: HOST, injectedSecretIds: ids, hasInjections: true });
  const winner = (rules: NewRule[], req: PolicyRequest) => {
    const o = evaluatePolicyOutcome(rules, req);
    return o.kind === "rule" ? o.rule.name : null;
  };

  it.each([
    [10, 11],
    [11, 10],
  ])(
    "an ask key beside an allow key is held, named by itself (%i/%i)",
    (a, b) => {
      const rules = [key("a", a, "allow"), key("b", b, "ask")];
      expect(evaluateNew(rules, carrying(["a", "b"]))).toEqual({
        action: "allow",
        requireApproval: true,
      });
      expect(winner(rules, carrying(["a", "b"]))).toBe("key b");
      expect(evaluateNew(rules, carrying(["a"]))).toEqual({ action: "allow" });
    },
  );

  it.each([
    [10, 11],
    [11, 10],
  ])(
    "a never key not carried does not refuse its allow sibling (%i/%i)",
    (a, n) => {
      const rules = [key("a", a, "allow"), key("n", n, "never")];
      expect(evaluateNew(rules, carrying(["a"]))).toEqual({ action: "allow" });
    },
  );

  it("a custom allow first never releases an ask key", () => {
    const rules = [net("open", 1, "allow"), key("k", 10, "ask")];
    expect(evaluateNew(rules, carrying(["k"]))).toEqual({
      action: "allow",
      requireApproval: true,
    });
  });

  it("a custom block after an allow key refuses (tightening)", () => {
    const rules = [key("a", 1, "allow"), net("shut", 10, "never")];
    expect(evaluateNew(rules, carrying(["a"]))).toEqual({ action: "block" });
  });

  it("an approval tie is named by the custom rule", () => {
    const rules = [key("k", 1, "ask"), net("hold", 10, "ask")];
    expect(winner(rules, carrying(["k"]))).toBe("hold");
  });

  it("a request that carries no key is not decided by a key", () => {
    const rules = [key("k", 1, "ask"), key("n", 2, "never")];
    expect(winner(rules, carrying([]))).toBeNull();
  });

  // The reflectors pass every granted key on a host, while the gateway
  // carries one per slot. Over-including errs stricter, never looser.
  it("two keys filling one slot: the superset is held, the carried one is not", () => {
    const rules = [key("x", 10, "ask"), key("y", 11, "allow")];
    expect(evaluateNew(rules, carrying(["x", "y"]))).toEqual({
      action: "allow",
      requireApproval: true,
    });
    expect(evaluateNew(rules, carrying(["y"]))).toEqual({ action: "allow" });
  });

  it("a permission row with a level-scope secret target fails closed", () => {
    const scoped = rule({
      source: "permission",
      action: "block",
      targets: [{ kind: "secret", hostPatterns: [HOST] }],
    });
    expect(evaluateNew([scoped], carrying([]))).toEqual({ action: "block" });
  });

  it("a custom secret target still gates by host", () => {
    const custom = { ...key("k", 1, "never"), source: "custom" as const };
    expect(evaluateNew([custom], carrying([]))).toEqual({ action: "block" });
  });
});
