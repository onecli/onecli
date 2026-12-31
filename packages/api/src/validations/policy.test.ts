import { describe, expect, it } from "vitest";

import {
  createPolicyRuleSchema,
  isAccessLimit,
  policyTargetSchema,
  accessLimitSchema,
  updatePolicyRuleSchema,
} from "./policy";

describe("policyTargetSchema — connection targets", () => {
  it("accepts `tools` on a connection target (narrows which endpoints match)", () => {
    // A connection target's tools narrow which endpoints the rule matches
    // (empty = the connection's whole app); injection is unaffected.
    const parsed = policyTargetSchema.parse({
      kind: "connection",
      connectionId: "c1",
      tools: ["read_emails", "search_messages"],
    });
    expect(parsed).toEqual({
      kind: "connection",
      connectionId: "c1",
      tools: ["read_emails", "search_messages"],
    });
  });

  it("still accepts a connection target with no tools (the whole app)", () => {
    expect(
      policyTargetSchema.parse({ kind: "connection", connectionId: "c1" }),
    ).toEqual({ kind: "connection", connectionId: "c1" });
  });

  it("still accepts optional tools + connectionScope on app targets", () => {
    expect(
      policyTargetSchema.parse({
        kind: "app",
        provider: "gmail",
        connectionScope: "workspace",
      }),
    ).toEqual({ kind: "app", provider: "gmail", connectionScope: "workspace" });
  });

  it("accepts tools AND connectionScope together (the tools-picker shape)", () => {
    // The rule dialog's tools picker narrows an "all connections" app target to
    // specific tools — both fields present on the same target.
    expect(
      policyTargetSchema.parse({
        kind: "app",
        provider: "gmail",
        tools: ["search_messages", "read_message"],
        connectionScope: "workspace",
      }),
    ).toEqual({
      kind: "app",
      provider: "gmail",
      tools: ["search_messages", "read_message"],
      connectionScope: "workspace",
    });
  });
});

describe("accessLimitSchema — per-resource limits", () => {
  it("accepts a GitHub repositories policy", () => {
    expect(
      accessLimitSchema.parse({ repositories: ["owner/repo", "owner/two"] }),
    ).toEqual({ repositories: ["owner/repo", "owner/two"] });
  });

  it("accepts a Dropbox folders policy", () => {
    expect(accessLimitSchema.parse({ folders: ["/Team/Design"] })).toEqual({
      folders: ["/Team/Design"],
    });
  });

  it("accepts a Google Drive folder-chain policy", () => {
    expect(
      accessLimitSchema.parse({ driveFolders: ["0AbcSD/1xyz", "1solo"] }),
    ).toEqual({ driveFolders: ["0AbcSD/1xyz", "1solo"] });
    expect(accessLimitSchema.safeParse({ driveFolders: [] }).success).toBe(
      false,
    );
    expect(
      accessLimitSchema.safeParse({ driveFolders: ["a"], folders: ["/x"] })
        .success,
    ).toBe(false);
  });

  it("accepts a Google Calendar calendars policy, one axis at a time", () => {
    const calendars = [
      "me@acme.com",
      "en.usa#holiday@group.v.calendar.google.com",
    ];
    expect(accessLimitSchema.parse({ calendars })).toEqual({ calendars });
    expect(accessLimitSchema.safeParse({ calendars: [] }).success).toBe(false);
    expect(
      accessLimitSchema.safeParse({
        calendars: Array.from({ length: 251 }, (_, i) => `c${i}@acme.com`),
      }).success,
    ).toBe(false);
    expect(
      accessLimitSchema.safeParse({ calendars: ["a@b.c"], folders: ["/x"] })
        .success,
    ).toBe(false);
  });

  it("rejects an empty list — an unauthorable scope that used to mean the opposite", () => {
    // "Reach nothing" is expressed by clearing the policy (null), never by an
    // empty list, and an empty list was historically mis-read as "no scoping
    // requested" — which for GitHub mints a token for EVERY repository. The
    // gateway now denies all access for a stored empty list; refusing it here
    // stops new ones from ever being written.
    expect(accessLimitSchema.safeParse({ repositories: [] }).success).toBe(
      false,
    );
    expect(accessLimitSchema.safeParse({ folders: [] }).success).toBe(false);
  });

  it("rejects a mixed shape (repos AND folders on one object)", () => {
    // `.strict()` on each arm keeps the two provider axes mutually exclusive.
    expect(
      accessLimitSchema.safeParse({ repositories: ["a/b"], folders: ["/x"] })
        .success,
    ).toBe(false);
  });

  it("rejects unknown keys and non-string items", () => {
    expect(accessLimitSchema.safeParse({ buckets: ["a"] }).success).toBe(false);
    expect(accessLimitSchema.safeParse({ repositories: [1] }).success).toBe(
      false,
    );
    expect(accessLimitSchema.safeParse({ repositories: [""] }).success).toBe(
      false,
    );
  });
});

describe("isAccessLimit — object vs behavioral conditions", () => {
  it("treats an object as a session policy and an array as behavioral", () => {
    expect(isAccessLimit({ repositories: ["a/b"] })).toBe(true);
    expect(isAccessLimit({ folders: [] })).toBe(true);
    expect(
      isAccessLimit([{ target: "body", operator: "contains", value: "x" }]),
    ).toBe(false);
    expect(isAccessLimit(null)).toBe(false);
    expect(isAccessLimit(undefined)).toBe(false);
  });
});

describe("createPolicyRuleSchema — conditions dual-use (behavioral | session policy)", () => {
  const base = { name: "r", action: "allow" as const };

  it("accepts a session policy alongside a connection target", () => {
    const parsed = createPolicyRuleSchema.parse({
      ...base,
      targets: [{ kind: "connection", connectionId: "c1" }],
      conditions: { repositories: ["owner/repo"] },
    });
    expect(parsed.conditions).toEqual({ repositories: ["owner/repo"] });
  });

  it("rejects a session policy without any connection target", () => {
    // A session policy scopes a connection's injected credential — meaningless
    // (and rejected) without a connection target (the `accessLimitNeedsConnection`
    // refine).
    const res = createPolicyRuleSchema.safeParse({
      ...base,
      targets: [
        { kind: "app", provider: "github", connectionScope: "workspace" },
      ],
      conditions: { repositories: ["owner/repo"] },
    });
    expect(res.success).toBe(false);
  });

  it("still accepts behavioral (body-contains) conditions with any target", () => {
    // An array is behavioral — it needs no connection target.
    const parsed = createPolicyRuleSchema.parse({
      ...base,
      targets: [{ kind: "network", hostPattern: "api.example.com" }],
      conditions: [{ target: "body", operator: "contains", value: "secret" }],
    });
    expect(Array.isArray(parsed.conditions)).toBe(true);
  });

  it("rejects garbage conditions (neither a behavioral array nor a session policy)", () => {
    expect(
      createPolicyRuleSchema.safeParse({
        ...base,
        targets: [{ kind: "connection", connectionId: "c1" }],
        conditions: "nonsense",
      }).success,
    ).toBe(false);
    expect(
      createPolicyRuleSchema.safeParse({
        ...base,
        targets: [{ kind: "connection", connectionId: "c1" }],
        conditions: { repositories: [123] },
      }).success,
    ).toBe(false);
  });

  it("still enforces the behavioral .max(10) through the dual-use union", () => {
    // The union must not let the behavioral-array bound leak — 11 conditions is
    // rejected (it's not a valid session-policy object either).
    const many = Array.from({ length: 11 }, () => ({
      target: "body" as const,
      operator: "contains" as const,
      value: "x",
    }));
    expect(
      createPolicyRuleSchema.safeParse({
        ...base,
        targets: [{ kind: "network", hostPattern: "h" }],
        conditions: many,
      }).success,
    ).toBe(false);
  });

  it("accepts a session policy alongside MIXED targets (connection + network)", () => {
    const parsed = createPolicyRuleSchema.parse({
      ...base,
      targets: [
        { kind: "connection", connectionId: "c1" },
        { kind: "network", hostPattern: "api.example.com" },
      ],
      conditions: { repositories: ["owner/repo"] },
    });
    expect(parsed.conditions).toEqual({ repositories: ["owner/repo"] });
  });
});

describe("updatePolicyRuleSchema — conditions", () => {
  it("accepts an object session policy", () => {
    expect(
      updatePolicyRuleSchema.parse({ conditions: { folders: ["/x"] } })
        .conditions,
    ).toEqual({ folders: ["/x"] });
  });

  it("accepts null to clear conditions", () => {
    // A partial update may clear a rule's conditions entirely.
    expect(updatePolicyRuleSchema.parse({ conditions: null }).conditions).toBe(
      null,
    );
  });
});
