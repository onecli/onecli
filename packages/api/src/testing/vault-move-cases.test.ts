import { describe, expect, it } from "vitest";

import type {
  Decision,
  NewRule,
  PolicyRequest,
} from "../services/policy-translation/types";
import { evaluateNew } from "../services/policy-translation/evaluator";
import {
  createMoveCaseRecorder,
  moveCaseContents,
  storedCase,
} from "./vault-move-cases";

// The stored form of a move case must not hang on anything the database
// makes up: a generated id, or the priority numbers the move hands out in
// the order of those ids.

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";

const rule = (
  name: string,
  priority: number,
  profile: string,
  host: string,
  action: "allow" | "block" = "allow",
): NewRule => ({
  scope: "workspace",
  priority,
  isDefault: false,
  source: "custom",
  name,
  identities: [{ type: "profile", id: profile }],
  targets: [
    { kind: "network", hostPattern: host, pathPattern: null, method: null },
  ],
  action,
  requireApproval: false,
  rateLimit: null,
  rateLimitWindow: null,
  conditions: null,
});

const request = (profileId: string, host = "a.example"): PolicyRequest => ({
  host,
  path: "/x",
  method: "GET",
  agentId: "agent-1",
  profileId,
  hasInjections: true,
  isLlmHost: false,
});

describe("the stored form of a move case", () => {
  it("is the same whatever the generated ids are", () => {
    const withA = storedCase(
      [rule("one", 1, ID_A, "a.example"), rule("two", 2, ID_A, "b.example")],
      request(ID_A),
    );
    const withB = storedCase(
      [rule("one", 1, ID_B, "a.example"), rule("two", 2, ID_B, "b.example")],
      request(ID_B),
    );
    expect(withA).toEqual(withB);
    expect(withA.request.profileId).toBe("id-1");
    expect(JSON.stringify(withA)).not.toContain(ID_A);
  });

  it("orders rules by content, not by the order or numbers they came with", () => {
    const one = storedCase(
      [rule("one", 1, ID_A, "a.example"), rule("two", 2, ID_A, "b.example")],
      request(ID_A),
    );
    const other = storedCase(
      [rule("two", 1, ID_A, "b.example"), rule("one", 2, ID_A, "a.example")],
      request(ID_A),
    );
    expect(other.rules.map((r) => r.name)).toEqual(
      one.rules.map((r) => r.name),
    );
  });

  it("keeps two ids apart", () => {
    const stored = storedCase(
      [rule("other", 1, ID_B, "a.example")],
      request(ID_A),
    );
    expect(stored.request.profileId).toBe("id-1");
    expect(stored.rules[0]?.identities).toEqual([
      { type: "profile", id: "id-2" },
    ]);
  });
});

describe("the move case recorder", () => {
  it("keeps one case for two runs that differ in priority numbers only", () => {
    const recorder = createMoveCaseRecorder(evaluateNew);
    const allow: Decision = { action: "allow" };
    recorder.record(
      "first",
      [rule("one", 1, ID_A, "a.example"), rule("two", 2, ID_A, "b.example")],
      request(ID_A),
      allow,
    );
    recorder.record(
      "second",
      [rule("one", 5, ID_B, "a.example"), rule("two", 9, ID_B, "b.example")],
      request(ID_B),
      allow,
    );
    const file = recorder.file();
    expect(file.cases).toHaveLength(1);
    expect(file.cases[0]?.name).toBe("first");
    expect(moveCaseContents(file)).toHaveLength(1);
  });

  it("refuses a case whose stored form decides otherwise", () => {
    // Two rules on one host that share a priority and decide differently:
    // which one wins hangs on their order, so the stored form (sorted by
    // content, allow before block) can decide what the test did not.
    const recorder = createMoveCaseRecorder(evaluateNew);
    const rules = [
      rule("blocks", 1, ID_A, "a.example", "block"),
      rule("allows", 1, ID_A, "a.example", "allow"),
    ];
    const decided = evaluateNew(rules, request(ID_A));
    expect(decided).toEqual({ action: "block" });
    expect(() =>
      recorder.record("tied", rules, request(ID_A), decided),
    ).toThrow(/hangs on the order of rules that share a priority/);
  });
});
