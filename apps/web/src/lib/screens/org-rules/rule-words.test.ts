import { describe, expect, it } from "vitest";
import type { OrgRule } from "@/lib/api/v2-org-rules";
import {
  EMPTY_FORM,
  appliesEditable,
  appliesTo,
  createBody,
  doesOf,
  formOf,
  formProblems,
  keptLimit,
  limitChanged,
  limitText,
  targetEditable,
  targetsText,
  updateBody,
  vaultIdsOf,
} from "./rule-words";

const ALL = { target: true, applies: true };
const NONE = { target: false, applies: false };

const rule = (over: Partial<OrgRule> = {}): OrgRule => ({
  id: "r1",
  priority: 0,
  enabled: true,
  source: "custom",
  name: "No deletes",
  description: null,
  action: "block",
  rateLimit: null,
  rateLimitWindow: null,
  requireApproval: false,
  conditions: null,
  identities: [],
  targets: [
    {
      kind: "network",
      hostPattern: "api.example.com",
      pathPattern: "/v1/*",
      method: null,
    },
  ],
  createdAt: "2026-11-27T00:00:00.000Z",
  ...over,
});

describe("rule words", () => {
  it("reads Ask from allow with approval, and Never from block", () => {
    expect(doesOf({ action: "allow", requireApproval: false })).toBe("allow");
    expect(doesOf({ action: "allow", requireApproval: true })).toBe("ask");
    expect(doesOf({ action: "block", requireApproval: false })).toBe("never");
  });

  it("says a limit in words, or nothing without one", () => {
    expect(limitText({ rateLimit: 600, rateLimitWindow: "hour" })).toBe(
      "600 per hour",
    );
    expect(limitText({ rateLimit: 12000, rateLimitWindow: "day" })).toBe(
      "12,000 per day",
    );
    expect(limitText({ rateLimit: null, rateLimitWindow: null })).toBeNull();
  });

  it("says every vault, and owns up to an older rule that names people", () => {
    expect(appliesTo({ identities: [] })).toBe("Every vault");
    expect(appliesTo({ identities: [{ type: "user", id: "u1" }] })).toBe(
      "Every vault, for 1 named person or group",
    );
  });

  it("names chosen vaults, and counts the ones it cannot name", () => {
    const names = new Map([["v1", "Prod"]]);
    const chosen = {
      identities: [
        { type: "vault" as const, id: "v1" },
        { type: "vault" as const, id: "v2" },
      ],
    };
    expect(appliesTo(chosen, names)).toBe("Prod, 1 more vault");
    expect(vaultIdsOf(chosen)).toEqual(["v1", "v2"]);
    expect(appliesEditable(chosen)).toBe(true);
    expect(appliesEditable({ identities: [{ type: "user", id: "u1" }] })).toBe(
      false,
    );
  });

  it("asks for a vault when the rule is for chosen vaults", () => {
    const form = {
      ...EMPTY_FORM,
      name: "x",
      host: "h",
      appliesTo: "chosen" as const,
    };
    expect(formProblems(form, ALL)).toEqual({
      vaults: "Choose at least one vault.",
    });
    expect(formProblems({ ...form, vaultIds: ["v1"] }, ALL)).toEqual({});
    expect(createBody({ ...form, vaultIds: ["v1"] }).identities).toEqual([
      { type: "vault", id: "v1" },
    ]);
    // Every vault sends no identities on create, and clears them on edit.
    expect(
      createBody({ ...form, appliesTo: "every", vaultIds: ["v1"] }),
    ).not.toHaveProperty("identities");
    expect(
      updateBody({ ...form, appliesTo: "every", vaultIds: ["v1"] }, ALL, rule())
        .identities,
    ).toEqual([]);
  });

  it("limits only an Allow rule, at least 1, and keeps an Ask rule's limit", () => {
    const allow = {
      ...EMPTY_FORM,
      name: "x",
      host: "h",
      does: "allow" as const,
      limitOn: true,
    };
    expect(formProblems({ ...allow, limit: "" }, ALL)).toEqual({
      limit: "At least 1",
    });
    expect(formProblems({ ...allow, limit: "0" }, ALL)).toEqual({
      limit: "At least 1",
    });
    expect(formProblems({ ...allow, limit: "1.5" }, ALL)).toEqual({
      limit: "At least 1",
    });
    expect(formProblems({ ...allow, limit: "1000001" }, ALL)).toEqual({
      limit: "At most 1,000,000",
    });
    const sixty = { ...allow, limit: "60", window: "minute" as const };
    expect(createBody(sixty)).toMatchObject({
      rateLimit: 60,
      rateLimitWindow: "minute",
    });
    expect(updateBody(sixty, NONE, rule())).toMatchObject({
      rateLimit: 60,
      rateLimitWindow: "minute",
    });
    // Switched off, an edit clears it; a create sends none.
    const limited = rule({
      action: "allow",
      rateLimit: 60,
      rateLimitWindow: "minute",
    });
    expect(
      updateBody({ ...sixty, limitOn: false }, NONE, limited),
    ).toMatchObject({
      rateLimit: null,
      rateLimitWindow: null,
    });
    expect(createBody({ ...sixty, limitOn: false })).not.toHaveProperty(
      "rateLimit",
    );
    // Ask: no limit is asked for or sent, and the stored one is kept.
    const ask = { ...sixty, does: "ask" as const, limit: "0" };
    expect(formProblems(ask, ALL)).toEqual({});
    expect(createBody(ask)).not.toHaveProperty("rateLimit");
    expect(updateBody(ask, NONE, limited)).not.toHaveProperty("rateLimit");
    expect(keptLimit({ ...ask, limit: "1200" })).toBe("1,200 per minute");
  });

  it("sends an Allow rule's limit on edit only when it changes", () => {
    const limited = rule({
      action: "allow",
      rateLimit: 600,
      rateLimitWindow: "hour",
    });
    const form = formOf(limited);
    // A rename keeps the limit without sending it: a plan without limits
    // refuses any limit it is sent.
    expect(limitChanged({ ...form, name: "Renamed" }, limited)).toBe(false);
    const renamed = updateBody({ ...form, name: "Renamed" }, NONE, limited);
    expect(renamed).not.toHaveProperty("rateLimit");
    expect(renamed).not.toHaveProperty("rateLimitWindow");
    // A new number or a new window sends both.
    expect(updateBody({ ...form, limit: "700" }, NONE, limited)).toMatchObject({
      rateLimit: 700,
      rateLimitWindow: "hour",
    });
    expect(updateBody({ ...form, window: "day" }, NONE, limited)).toMatchObject(
      { rateLimit: 600, rateLimitWindow: "day" },
    );
    // A rule with no limit, edited without one, sends none.
    const open = rule({ action: "allow" });
    expect(updateBody(formOf(open), NONE, open)).not.toHaveProperty(
      "rateLimit",
    );
  });

  it("shows each target kind in short words", () => {
    expect(targetsText(rule())).toBe("api.example.com/v1/*");
    expect(
      targetsText(
        rule({
          targets: [
            {
              kind: "app",
              provider: "github",
              tools: [],
              connectionScope: null,
            },
            {
              kind: "network",
              hostPattern: "x.io",
              pathPattern: null,
              method: "POST",
            },
          ],
        }),
      ),
    ).toBe("github: every tool · POST x.io");
    expect(targetsText(rule({ targets: [] }))).toBe("every request");
  });

  it("draws one host or one app, and nothing it would rewrite", () => {
    expect(targetEditable(rule())).toBe(true);
    expect(
      targetEditable(
        rule({
          targets: [
            {
              kind: "network",
              hostPattern: "x.io",
              pathPattern: null,
              method: "POST",
            },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      targetEditable(
        rule({
          targets: [
            {
              kind: "app",
              provider: "github",
              tools: [],
              connectionScope: "organization",
            },
          ],
        }),
      ),
    ).toBe(false);
    expect(targetEditable(rule({ targets: [] }))).toBe(false);
  });

  it("asks for a name and a target before sending", () => {
    expect(formProblems(EMPTY_FORM, ALL)).toEqual({
      name: "Give the rule a name.",
      host: "Name the host the rule is about.",
    });
    expect(
      formProblems({ ...EMPTY_FORM, name: "x", requestsTo: "app" }, ALL),
    ).toEqual({ provider: "Pick the app the rule is about." });
    // A target the dialog does not draw is not asked for.
    expect(formProblems({ ...EMPTY_FORM, name: "x" }, NONE)).toEqual({});
  });

  it("creates Ask as allow with approval, on one trimmed host", () => {
    expect(
      createBody({
        ...EMPTY_FORM,
        name: "  Pay  ",
        host: " api.stripe.com ",
        path: "",
        does: "ask",
      }),
    ).toEqual({
      name: "Pay",
      action: "allow",
      requireApproval: true,
      targets: [{ kind: "network", hostPattern: "api.stripe.com" }],
    });
  });

  it("clears approval and limit when an edit makes the rule Never", () => {
    const limited = rule({
      action: "allow",
      rateLimit: 5,
      rateLimitWindow: "minute",
    });
    const form = formOf(limited);
    expect(updateBody({ ...form, does: "never" }, ALL, limited)).toEqual({
      name: "No deletes",
      action: "block",
      requireApproval: false,
      rateLimit: null,
      rateLimitWindow: null,
      identities: [],
      targets: [
        {
          kind: "network",
          hostPattern: "api.example.com",
          pathPattern: "/v1/*",
        },
      ],
    });
  });

  it("never sends who the rule names, nor a target it could not draw", () => {
    const body = updateBody(formOf(rule()), NONE, rule());
    expect(body).not.toHaveProperty("targets");
    expect(body).not.toHaveProperty("identities");
    expect(body).not.toHaveProperty("conditions");
  });
});
