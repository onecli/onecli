import { describe, expect, it } from "vitest";
import type { SimRuleRow } from "../policy-simulate/load-rules";
import type { PrincipalSet } from "../policy-simulate/principal-set";
import { grantedSecretSelection, injectionIdentityMatches } from "./injection";

const AGENT = "agent-1";
const PROFILE = "profile-1";
const PRINCIPALS: PrincipalSet = {
  userIds: ["user-1"],
  groupIds: ["group-1"],
  profileId: PROFILE,
};

type Target = Partial<SimRuleRow["targets"][number]> & { kind: string };
type Identity = Partial<SimRuleRow["identities"][number]>;

const identity = (i: Identity): SimRuleRow["identities"][number] => ({
  agentId: null,
  userId: null,
  groupId: null,
  profileId: null,
  id: "identity-1",
  ruleId: "rule-1",
  ...i,
});

const rule = (over: {
  action?: string;
  isDefault?: boolean;
  identities?: Identity[];
  targets: Target[];
}): SimRuleRow =>
  ({
    action: over.action ?? "allow",
    isDefault: over.isDefault ?? false,
    identities: (over.identities ?? [{ profileId: PROFILE }]).map(identity),
    targets: over.targets.map((t) => ({
      appConnectionId: null,
      appProvider: null,
      appConnectionScope: null,
      secretId: null,
      secretScope: null,
      ...t,
    })),
  }) as unknown as SimRuleRow;

describe("injectionIdentityMatches", () => {
  it("matches the agent's profile, user and group", () => {
    for (const i of [
      { profileId: PROFILE },
      { userId: "user-1" },
      { groupId: "group-1" },
    ]) {
      expect(injectionIdentityMatches([identity(i)], PRINCIPALS)).toBe(true);
    }
  });

  it("never matches a row naming one agent, even that agent", () => {
    expect(
      injectionIdentityMatches([identity({ agentId: AGENT })], PRINCIPALS),
    ).toBe(false);
  });

  it("never matches an empty identity list, another profile, or no principal", () => {
    expect(injectionIdentityMatches([], PRINCIPALS)).toBe(false);
    expect(
      injectionIdentityMatches(
        [identity({ profileId: "profile-2" })],
        PRINCIPALS,
      ),
    ).toBe(false);
    expect(injectionIdentityMatches([identity({})], PRINCIPALS)).toBe(false);
  });

  it("never matches a profile row for an agent with no profile", () => {
    expect(
      injectionIdentityMatches([identity({ profileId: PROFILE })], {
        userIds: [],
        groupIds: [],
      }),
    ).toBe(false);
  });
});

describe("grantedSecretSelection", () => {
  it("collects named secrets and whole levels granted to the profile", () => {
    const { ids, levels } = grantedSecretSelection(
      [
        rule({ targets: [{ kind: "secret", secretId: "s1" }] }),
        rule({
          identities: [{ groupId: "group-1" }],
          targets: [{ kind: "secret", secretScope: "organization" }],
        }),
      ],
      PRINCIPALS,
    );
    expect(ids).toEqual(["s1"]);
    expect([...levels]).toEqual(["organization"]);
  });

  it("ignores default rules, non-allow rules, rows naming one agent, and empty identities", () => {
    const { ids, levels } = grantedSecretSelection(
      [
        rule({
          isDefault: true,
          targets: [{ kind: "secret", secretId: "default" }],
        }),
        rule({
          action: "block",
          targets: [{ kind: "secret", secretId: "blocked" }],
        }),
        rule({
          identities: [{ agentId: AGENT }],
          targets: [{ kind: "secret", secretId: "one-agent" }],
        }),
        rule({
          identities: [],
          targets: [{ kind: "secret", secretScope: "workspace" }],
        }),
      ],
      PRINCIPALS,
    );
    expect(ids).toEqual([]);
    expect(levels.size).toBe(0);
  });
});

// A reference walk, written out plainly, against the shared helper over
// random rule sets.
describe("grantedSecretSelection matches a plain walk", () => {
  const plainWalk = (rows: SimRuleRow[]) => {
    const secretIds = new Set<string>();
    const secretLevels = new Set<string>();
    for (const row of rows) {
      if (row.isDefault || row.action !== "allow") continue;
      const named = row.identities.some((i) =>
        i.agentId != null
          ? false
          : i.userId != null
            ? PRINCIPALS.userIds.includes(i.userId)
            : i.groupId != null
              ? PRINCIPALS.groupIds.includes(i.groupId)
              : i.profileId != null
                ? i.profileId === PRINCIPALS.profileId
                : false,
      );
      if (!named) continue;
      for (const t of row.targets) {
        if (t.kind !== "secret") continue;
        if (t.secretId) secretIds.add(t.secretId);
        else if (
          t.secretScope === "organization" ||
          t.secretScope === "workspace"
        )
          secretLevels.add(t.secretScope);
      }
    }
    return { secretIds, secretLevels };
  };

  // Deterministic PRNG so a failure is reproducible.
  let seed = 1158;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const maybe = <T>(x: T): T | null => (rand() < 0.3 ? null : x);

  const randomTarget = (): Target => ({
    kind: pick(["connection", "app", "secret", "other"]),
    appConnectionId: maybe(pick(["c1", "c2", "c3"])),
    secretId: maybe(pick(["s1", "s2"])),
    secretScope: maybe(pick(["organization", "workspace", "bogus"])),
  });
  const randomIdentity = (): Identity =>
    pick([
      { agentId: AGENT },
      { agentId: "other" },
      { userId: "user-1" },
      { userId: "user-2" },
      { groupId: "group-1" },
      { groupId: "group-2" },
      { profileId: PROFILE },
      { profileId: "profile-2" },
      {},
    ]);

  it("over 200 random rule sets", () => {
    for (let run = 0; run < 200; run++) {
      const rows = Array.from({ length: Math.floor(rand() * 6) }, () =>
        rule({
          action: pick(["allow", "allow", "block", "rate_limit"]),
          isDefault: rand() < 0.15,
          identities: Array.from(
            { length: Math.floor(rand() * 3) },
            randomIdentity,
          ),
          targets: Array.from(
            { length: 1 + Math.floor(rand() * 3) },
            randomTarget,
          ),
        }),
      );
      const plain = plainWalk(rows);
      const secrets = grantedSecretSelection(rows, PRINCIPALS);
      expect(new Set(secrets.ids)).toEqual(plain.secretIds);
      expect(secrets.levels).toEqual(plain.secretLevels);
    }
  });
});
