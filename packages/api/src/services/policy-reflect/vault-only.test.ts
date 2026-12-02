import { describe, expect, it } from "vitest";
import type { SimRuleRow } from "../policy-simulate/load-rules";
import {
  credentialPoolWhere,
  NO_ACCESS_PROFILE,
  principalsForAgent,
  vaultOnly,
  type PrincipalSet,
} from "../policy-simulate/principal-set";
import { buildInjectionProbe } from "./injection";
import type { VaultPool } from "../policy-simulate/vault-pool";

/**
 * Never outside the vault: an agent on its vault's profile
 * draws from its vault's own secrets and connections only, whatever a rule
 * names, as the gateway's vault fence (`db::within_vault`). An agent with
 * no profile row draws nothing.
 */

const AGENT = "agent-1";
const NO_ROW = principalsForAgent(
  { userIds: ["u1"], groupIds: ["g1"] },
  new Map(),
  AGENT,
);
const ON_PROFILE = { userIds: [], groupIds: [], profileId: "profile-1" };

const allowRow = (
  target: Partial<SimRuleRow["targets"][number]> & { kind: string },
): SimRuleRow =>
  ({
    id: "r1",
    scope: "organization",
    workspaceId: null,
    organizationId: "o1",
    status: "published",
    generation: 1,
    priority: 1,
    enabled: true,
    isDefault: false,
    logicalId: "l1",
    source: "custom",
    name: "Allow",
    description: null,
    action: "allow",
    rateLimit: null,
    rateLimitWindow: null,
    requireApproval: false,
    conditions: null,
    createdByUserId: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    // Both paths: the profile for its agents, the agent itself for the
    // no-row one (an injection rule with no identity matches no one).
    identities: [
      {
        id: "i1",
        ruleId: "r1",
        agentId: null,
        userId: null,
        groupId: null,
        profileId: "profile-1",
      },
      {
        id: "i2",
        ruleId: "r1",
        agentId: null,
        userId: null,
        groupId: null,
        profileId: "profile-1",
      },
    ],
    targets: [
      {
        id: "t1",
        ruleId: "r1",
        appProvider: null,
        appTools: [],
        appConnectionScope: null,
        appConnectionId: null,
        secretId: null,
        secretScope: null,
        hostPattern: null,
        pathPattern: null,
        method: null,
        ...target,
      },
    ],
  }) as SimRuleRow;

const HOSTS = {
  byId: new Map([
    ["s-own", "own.example.com"],
    ["s-org", "org.example.com"],
    ["s-shared", "shared.example.com"],
  ]),
  workspaceHosts: ["own.example.com"],
  orgHosts: ["org.example.com", "shared.example.com"],
};
const PROVIDERS = new Map([
  ["c-own", "github"],
  ["c-org", "resend"],
  ["c-shared", "gmail"],
]);
/** Nothing of the organization shared with the vault: a build without
 * the item link hook. */
const VAULT: VaultPool = {
  secretIds: new Set(["s-own"]),
  connectionIds: new Set(["c-own"]),
  shared: { secretIds: [], connectionIds: [] },
};
/** `s-shared` and `c-shared` shared with the vault, as `loadVaultPool`
 * builds it from the hook's answer. */
const VAULT_WITH_SHARED: VaultPool = {
  secretIds: new Set(["s-own", "s-shared"]),
  connectionIds: new Set(["c-own", "c-shared"]),
  shared: { secretIds: ["s-shared"], connectionIds: ["c-shared"] },
};

const probe = (
  rows: SimRuleRow[],
  principals: PrincipalSet,
  vault?: VaultPool,
) =>
  buildInjectionProbe({
    agent: { id: AGENT },
    poolSecretHostPatterns: [],
    poolProviders: [],
    rules: rows,
    principals,
    secretHosts: HOSTS,
    connectionProviders: PROVIDERS,
    vault,
  });

describe("never outside the vault", () => {
  it("every agent's set is vault-only, a no-row agent's with no access", () => {
    expect(vaultOnly(ON_PROFILE)).toBe(true);
    expect(vaultOnly(NO_ROW)).toBe(true);
    expect(NO_ROW).toEqual({
      userIds: [],
      groupIds: [],
      profileId: NO_ACCESS_PROFILE,
    });
    // Only a view that names no agent is not.
    expect(vaultOnly({ userIds: [], groupIds: [] })).toBe(false);
    expect(credentialPoolWhere("v1", "o1", [])).toEqual({
      OR: [
        { workspaceId: "v1" },
        { organizationId: "o1", scope: "organization", id: { in: [] } },
      ],
    });
    expect(credentialPoolWhere("v1", "o1", ["s1"])).toEqual({
      OR: [
        { workspaceId: "v1" },
        { organizationId: "o1", scope: "organization", id: { in: ["s1"] } },
      ],
    });
  });

  it("a rule naming an organization secret or connection injects nothing", () => {
    const rows = [
      allowRow({ kind: "secret", secretId: "s-org" }),
      allowRow({ kind: "connection", appConnectionId: "c-org" }),
      allowRow({ kind: "secret", secretScope: "organization" }),
      allowRow({
        kind: "app",
        appProvider: "resend",
        appConnectionScope: "organization",
      }),
    ];
    const fenced = probe(rows, ON_PROFILE, VAULT);
    expect(fenced("org.example.com")).toBe(false);
    expect(fenced("api.resend.com")).toBe(false);
    // The no-row agent injects nothing at all.
    const none = probe(rows, NO_ROW, VAULT);
    expect(none("org.example.com")).toBe(false);
    expect(none("api.resend.com")).toBe(false);
  });

  it("the vault's own items still inject", () => {
    const rows = [
      allowRow({ kind: "secret", secretId: "s-own" }),
      allowRow({ kind: "connection", appConnectionId: "c-own" }),
    ];
    const fenced = probe(rows, ON_PROFILE, VAULT);
    expect(fenced("own.example.com")).toBe(true);
    expect(fenced("api.github.com")).toBe(true);
  });

  it("an organization item shared with the vault injects, as the gateway loads it", () => {
    const named = [
      allowRow({ kind: "secret", secretId: "s-shared" }),
      allowRow({ kind: "connection", appConnectionId: "c-shared" }),
    ];
    const byId = probe(named, ON_PROFILE, VAULT_WITH_SHARED);
    expect(byId("shared.example.com")).toBe(true);
    expect(byId("gmail.googleapis.com")).toBe(true);
    // By level: only the shared subset, never the rest of the
    // organization's (the gateway's `within_vault`).
    const byLevel = probe(
      [
        allowRow({ kind: "secret", secretScope: "organization" }),
        allowRow({
          kind: "app",
          appProvider: "gmail",
          appConnectionScope: "organization",
        }),
        allowRow({
          kind: "app",
          appProvider: "resend",
          appConnectionScope: "organization",
        }),
      ],
      ON_PROFILE,
      VAULT_WITH_SHARED,
    );
    expect(byLevel("shared.example.com")).toBe(true);
    expect(byLevel("gmail.googleapis.com")).toBe(true);
    expect(byLevel("org.example.com")).toBe(false);
    expect(byLevel("api.resend.com")).toBe(false);
  });

  it("an organization item not shared with the vault still injects nothing", () => {
    const rows = [
      allowRow({ kind: "secret", secretId: "s-org" }),
      allowRow({ kind: "connection", appConnectionId: "c-org" }),
    ];
    const fenced = probe(rows, ON_PROFILE, VAULT_WITH_SHARED);
    expect(fenced("org.example.com")).toBe(false);
    expect(fenced("api.resend.com")).toBe(false);
  });

  it("with no item link hook a shared item reads as not shared", () => {
    const rows = [
      allowRow({ kind: "secret", secretId: "s-shared" }),
      allowRow({ kind: "connection", appConnectionId: "c-shared" }),
      allowRow({ kind: "secret", secretScope: "organization" }),
    ];
    const fenced = probe(rows, ON_PROFILE, VAULT);
    expect(fenced("shared.example.com")).toBe(false);
    expect(fenced("gmail.googleapis.com")).toBe(false);
  });
});
