import { randomUUID } from "node:crypto";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  deferred,
  proofDatabaseUrl,
  waitForLockWaiters,
} from "../testing/pg-proof.js";

/**
 * Deleting an AGENT or a VAULT on REAL PostgreSQL, when a rule of the
 * ORGANIZATION names it. The user and group half is
 * policy-principal-delete.pg.test.ts, an agent's own workspace rules are
 * agent-connect-grant-service.pg.test.ts.
 *
 * The identity row of a rule goes with the agent, or with the vault's
 * access record, by cascade. A rule left with no identity is for everyone.
 * So an organization "only this agent may reach X" allow, with a block for
 * everyone behind it, would open X to every agent of the organization the
 * day that agent, or that vault, is deleted.
 *
 * Laws, each driven through the product's own delete:
 *  - a rule naming ONLY the deleted one goes, in the draft and in every
 *    published generation, and an agent it never named stays refused;
 *  - a rule naming another one too keeps it, and matches only it;
 *  - a rule for everyone, and another organization's rules, are untouched;
 *  - every vault of the organization is flushed from the gateway's cache
 *    when a rule of the organization went, and only then;
 *  - a rule write naming the deleted one, still open when the delete
 *    runs, never leaves a rule for everyone.
 *
 * The write path refuses an organization rule that names an agent, and no
 * route writes one naming a vault, so the rules here are written straight
 * into the tables, as older rows hold them.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;

const P = "ord-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const V1 = `${P}vault-1`;
const V2 = `${P}vault-2`;
const V3 = `${P}vault-3`;
const FOREIGN_VAULT = `${P}foreign-vault`;
// The gateway's door for the api: an address and a secret of 32 characters
// or more. Built here so no key-shaped literal sits in the file.
const GATEWAY = "http://gateway.ord.test";
const DOOR_SECRET = `${P}door-secret-`.repeat(3);
const HOST = "ord.example.test";

type Identity = { agentId: string } | { profileId: string };
type Scope =
  | { scope: "organization"; organizationId: string }
  | { scope: "workspace"; workspaceId: string };

const ORG_SCOPE: Scope = { scope: "organization", organizationId: ORG };
/** The draft and two published generations: the newer one is live. */
const COPIES = [
  { status: "draft", generation: 0 },
  { status: "published", generation: 1 },
  { status: "published", generation: 2 },
];

const reset = async () => {
  const orgs = { in: [ORG, OTHER_ORG] };
  await db.policyRuleV2.deleteMany({
    where: {
      OR: [{ organizationId: orgs }, { workspace: { organizationId: orgs } }],
    },
  });
  await db.agent.deleteMany({ where: { workspace: { organizationId: orgs } } });
  await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
  await db.workspace.deleteMany({ where: { organizationId: orgs } });
  await db.organization.deleteMany({ where: { id: orgs } });
};

/** A vault with its access record, as every vault create writes it. */
const makeVault = async (id: string, organizationId = ORG) => {
  const { vaultAccessProfileCreate } = await import("./access-profile-service");
  await db.workspace.create({
    data: {
      id,
      name: id,
      slug: id,
      organizationId,
      accessProfile: vaultAccessProfileCreate(organizationId),
    },
  });
};

const recordOf = async (vaultId: string, organizationId = ORG) => {
  const link = await db.accessProfileVault.findFirst({
    where: { vaultId, organizationId },
    select: { profileId: true },
  });
  if (!link) throw new Error(`no access record for ${vaultId}`);
  return link.profileId;
};

/** An agent of a vault. `onRecord` attaches it to the vault's access
 * record, so a rule naming the record matches it. */
const makeAgent = async (
  id: string,
  vaultId: string,
  onRecord = false,
  organizationId = ORG,
) => {
  await db.agent.create({
    data: {
      id,
      workspaceId: vaultId,
      name: id,
      identifier: id,
    },
  });
  if (onRecord) {
    await db.agentProfile.create({
      data: {
        agentId: id,
        profileId: await recordOf(vaultId, organizationId),
        organizationId,
      },
    });
  }
};

/** One rule in the draft and in every published generation. */
const seedRule = async (
  scope: Scope,
  name: string,
  action: "allow" | "block",
  priority: number,
  identities: Identity[],
) => {
  const logicalId = randomUUID();
  for (const copy of COPIES) {
    await db.policyRuleV2.create({
      data: {
        ...scope,
        ...copy,
        logicalId,
        priority,
        source: "custom",
        name,
        action,
        identities: { create: identities },
        targets: { create: [{ kind: "network", hostPattern: HOST }] },
      },
    });
  }
};

/** Only `identities` may reach the host, then no one may. */
const seedOnlyThese = async (identities: Identity[]) => {
  await seedRule(ORG_SCOPE, "only-these", "allow", 0, identities);
  await seedRule(ORG_SCOPE, "no-one", "block", 1, []);
};

/** How many copies of a rule are left, in any organization. */
const copiesOf = (name: string) => db.policyRuleV2.count({ where: { name } });

/** The identity sets of a rule's copies, each distinct set once. */
const identitiesOf = async (name: string) => {
  const sets = (
    await db.policyRuleV2.findMany({
      where: { name },
      select: {
        identities: { select: { agentId: true, profileId: true } },
      },
    })
  ).map((r) =>
    r.identities
      .map((i) => i.agentId ?? i.profileId ?? "")
      .sort()
      .join(","),
  );
  return [...new Set(sets)];
};

/** Rules of the organization left with no identity, the planted block for
 * everyone aside: what the bug leaves behind. */
const leftForEveryone = async () =>
  (
    await db.policyRuleV2.findMany({
      where: {
        OR: [{ organizationId: ORG }, { workspace: { organizationId: ORG } }],
        identities: { none: {} },
        name: { not: "no-one" },
      },
      select: { name: true },
    })
  ).map((r) => r.name);

/** What an agent gets for the host, as the readers decide it: the live
 * rules of its organization and of its vault. */
const decide = async (vaultId: string, agentId: string) => {
  const loaders = await import("./policy-simulate/load-rules");
  const { toSimRule } = await import("./policy-simulate/sim-rule");
  const { loadSecretHosts } = await import("./policy-simulate/secret-hosts");
  const { loadConnectionProviders } =
    await import("./policy-simulate/connection-providers");
  const principals = await import("./policy-simulate/principal-set");
  const { evaluateNew } = await import("./policy-translation/evaluator");
  const [orgRows, vaultRows, hosts, providers, set, profiles] =
    await Promise.all([
      loaders.loadRulesForSimulation(ORG_SCOPE, "published"),
      loaders.loadRulesForSimulation(
        { scope: "workspace", workspaceId: vaultId },
        "published",
      ),
      loadSecretHosts(ORG, vaultId),
      loadConnectionProviders(ORG, vaultId),
      principals.resolvePrincipalSet(vaultId, ORG),
      principals.agentProfilesOf(vaultId, ORG, [agentId]),
    ]);
  const matched = principals.principalsForAgent(set, profiles, agentId);
  const decision = await evaluateNew(
    [...orgRows, ...vaultRows].map((r) => toSimRule(r, hosts, providers).rule),
    {
      host: HOST,
      path: "/x",
      method: "GET",
      agentId,
      userIds: matched.userIds,
      groupIds: matched.groupIds,
      profileId: matched.profileId,
      hasInjections: true,
      isLlmHost: false,
    },
  );
  return decision.action;
};

/** A gateway that answers every flush. */
const gatewaySpy = () =>
  vi.fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>(
    async () => new Response(null, { status: 204 }),
  );

/**
 * What the gateway was asked to flush through its door for the api, in
 * the order asked: a vault, or everything of an organization.
 */
const flushes = (fetchSpy: ReturnType<typeof gatewaySpy>): unknown[] =>
  fetchSpy.mock.calls.flatMap(([url, init]): unknown[] =>
    String(url) === `${GATEWAY}/internal/cache/invalidate`
      ? [JSON.parse(String(init?.body))]
      : [],
  );

const deleteAgent = async (vaultId: string, agentId: string) =>
  (await import("./agent-service")).deleteAgent(vaultId, agentId);

const deleteVault = async (vaultId: string) =>
  (await import("./workspace-service")).deleteOrgWorkspace(ORG, vaultId);

/**
 * A rule write in flight: a new organization rule gets its one identity in
 * a transaction that stays open until `release` runs. The delete cannot
 * see that row yet. Only the lock on the row the identity points at makes
 * the delete wait for it.
 */
const holdIdentityWrite = async (identity: Identity) => {
  const row = await db.policyRuleV2.create({
    data: {
      ...ORG_SCOPE,
      status: "draft",
      generation: 0,
      logicalId: randomUUID(),
      priority: 0,
      source: "custom",
      name: "in-flight",
      action: "allow",
      targets: { create: [{ kind: "network", hostPattern: HOST }] },
    },
  });
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let inserted = () => {};
  const insertedSignal = new Promise<void>((resolve) => (inserted = resolve));
  const writer = db.$transaction(
    async (tx) => {
      await tx.policyRuleIdentity.create({
        data: { ruleId: row.id, ...identity },
      });
      inserted();
      await released;
    },
    { timeout: 20_000 },
  );
  await insertedSignal;
  return { writer, release };
};

/**
 * Someone else holds the organization's policy scope lock, as a rule
 * write of the organization does, until `release` runs.
 */
const holdOrganizationScope = async () => {
  const { lockScope } = await import("./policy-service");
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked = () => {};
  const lockedSignal = new Promise<void>((resolve) => (locked = resolve));
  const holder = db.$transaction(
    async (tx) => {
      await lockScope(tx, ORG_SCOPE);
      locked();
      await released;
    },
    { timeout: 20_000 },
  );
  await lockedSignal;
  return { holder, release };
};

/** Whether a delete waits for the organization's scope lock. Never
 * leaves the holder open, whatever the answer. */
const waitsForOrganizationScope = async (run: () => Promise<unknown>) => {
  const { holder, release } = await holdOrganizationScope();
  const deleting = run();
  const waited = await waitForLockWaiters(db, {
    queryLike: "%pg_advisory_xact_lock%",
    timeoutMs: 1_500,
  }).then(
    () => true,
    () => false,
  );
  release();
  await holder;
  await deleting;
  return waited;
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  process.env.GATEWAY_INTERNAL_URL = GATEWAY;
  process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
  ({ db } = await import("@onecli/db"));
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await reset();
});

beforeEach(async () => {
  if (!PROOF_URL) return;
  await reset();
  await db.organization.createMany({
    data: [
      { id: ORG, name: ORG, slug: ORG },
      { id: OTHER_ORG, name: OTHER_ORG, slug: OTHER_ORG },
    ],
  });
  await makeVault(V1);
  await makeVault(V2);
  await makeVault(FOREIGN_VAULT, OTHER_ORG);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.skipIf(!PROOF_URL)(
  "deleting an agent that an organization rule names",
  () => {
    const NAMED = `${P}named`;
    const SECOND = `${P}second`;
    const BYSTANDER = `${P}bystander`;

    beforeEach(async () => {
      await makeAgent(NAMED, V1);
      await makeAgent(SECOND, V1);
      await makeAgent(BYSTANDER, V2);
    });

    it("an agent the rule did not name stays refused, and the rule goes in every generation", async () => {
      await seedOnlyThese([{ agentId: NAMED }]);
      // A rule naming one agent matches nobody since 3.0: even the agent it
      // names is refused. What the delete must keep is that it never widens.
      expect(await decide(V1, NAMED)).toBe("block");
      expect(await decide(V1, SECOND)).toBe("block");
      expect(await decide(V2, BYSTANDER)).toBe("block");

      await deleteAgent(V1, NAMED);

      // Before the fix: the allow lost its identity and matched everyone.
      expect(await decide(V1, SECOND)).toBe("block");
      expect(await decide(V2, BYSTANDER)).toBe("block");
      expect(await copiesOf("only-these")).toBe(0);
      expect(await leftForEveryone()).toEqual([]);
      // The block for everyone was written for everyone: it stays.
      expect(await copiesOf("no-one")).toBe(COPIES.length);
    });

    it("a rule naming a second agent keeps it, and still matches nobody", async () => {
      await seedOnlyThese([{ agentId: NAMED }, { agentId: SECOND }]);
      expect(await decide(V2, BYSTANDER)).toBe("block");

      await deleteAgent(V1, NAMED);

      expect(await copiesOf("only-these")).toBe(COPIES.length);
      expect(await identitiesOf("only-these")).toEqual([SECOND]);
      expect(await decide(V1, SECOND)).toBe("block");
      expect(await decide(V2, BYSTANDER)).toBe("block");
    });

    it("never deletes a rule of another organization: planted control", async () => {
      // No write path makes a rule naming another organization's agent,
      // but the tables allow one, so it is planted. The delete must write
      // only inside the agent's own organization.
      await seedRule(
        { scope: "organization", organizationId: OTHER_ORG },
        "planted",
        "block",
        0,
        [{ agentId: NAMED }],
      );
      await seedOnlyThese([{ agentId: NAMED }]);

      await deleteAgent(V1, NAMED);

      expect(await copiesOf("only-these")).toBe(0);
      expect(await copiesOf("planted")).toBe(COPIES.length);
    });

    it("flushes every vault of the organization when a rule of the organization went, and none otherwise", async () => {
      const fetchSpy = gatewaySpy();
      vi.stubGlobal("fetch", fetchSpy);

      // No organization rule names this agent: the service flushes nothing
      // (the agent's own vault is the caller's to flush).
      await deleteAgent(V1, SECOND);
      expect(flushes(fetchSpy)).toEqual([]);

      await seedOnlyThese([{ agentId: NAMED }]);
      await deleteAgent(V1, NAMED);
      // One flush of this organization, which covers both its vaults.
      // Never the other organization.
      expect(flushes(fetchSpy)).toEqual([{ organizationId: ORG }]);
    });

    it("a rule write naming the agent, still open when the delete runs, leaves no rule for everyone", async () => {
      const { writer, release } = await holdIdentityWrite({ agentId: NAMED });
      const deleting = deleteAgent(V1, NAMED);
      // The writer commits only once the delete waits on the agent's row.
      await waitForLockWaiters(db);
      release();
      await writer;
      await deleting;

      expect(await leftForEveryone()).toEqual([]);
      expect(await copiesOf("in-flight")).toBe(0);
    });

    it("waits for the organization's scope lock when a rule of the organization names the agent, and takes none otherwise", async () => {
      // No organization rule names it: a rule write of the organization
      // in flight does not hold up the delete.
      expect(
        await waitsForOrganizationScope(() => deleteAgent(V1, SECOND)),
      ).toBe(false);
      await seedOnlyThese([{ agentId: NAMED }]);
      expect(
        await waitsForOrganizationScope(() => deleteAgent(V1, NAMED)),
      ).toBe(true);
      expect(await copiesOf("only-these")).toBe(0);
    });
  },
);

describe.skipIf(!PROOF_URL)(
  "deleting a vault that a rule names through its access record",
  () => {
    const IN_V1 = `${P}in-v1`;
    const IN_V2 = `${P}in-v2`;
    const IN_V3 = `${P}in-v3`;

    beforeEach(async () => {
      await makeVault(V3);
      await makeAgent(IN_V1, V1, true);
      await makeAgent(IN_V2, V2, true);
      await makeAgent(IN_V3, V3, true);
    });

    it("an agent of another vault stays refused, and the rule goes in every generation", async () => {
      await seedOnlyThese([{ profileId: await recordOf(V1) }]);
      expect(await decide(V1, IN_V1)).toBe("allow");
      expect(await decide(V2, IN_V2)).toBe("block");

      await deleteVault(V1);

      // Before the fix: the allow lost its identity and matched everyone.
      expect(await decide(V2, IN_V2)).toBe("block");
      expect(await decide(V3, IN_V3)).toBe("block");
      expect(await copiesOf("only-these")).toBe(0);
      expect(await leftForEveryone()).toEqual([]);
      expect(await copiesOf("no-one")).toBe(COPIES.length);
    });

    it("a rule naming a second vault keeps it, and matches only it", async () => {
      const second = await recordOf(V2);
      await seedOnlyThese([
        { profileId: await recordOf(V1) },
        { profileId: second },
      ]);
      expect(await decide(V3, IN_V3)).toBe("block");

      await deleteVault(V1);

      expect(await copiesOf("only-these")).toBe(COPIES.length);
      expect(await identitiesOf("only-these")).toEqual([second]);
      expect(await decide(V2, IN_V2)).toBe("allow");
      expect(await decide(V3, IN_V3)).toBe("block");
    });

    it("a rule in another vault naming only the deleted vault's record goes too", async () => {
      // No route writes one today. Left alone it would be a rule for
      // every agent of the vault that holds it.
      await seedRule(
        { scope: "workspace", workspaceId: V2 },
        "in-another-vault",
        "allow",
        0,
        [{ profileId: await recordOf(V1) }],
      );
      await seedRule(
        { scope: "workspace", workspaceId: V2 },
        "no-one",
        "block",
        1,
        [],
      );
      expect(await decide(V2, IN_V2)).toBe("block");

      await deleteVault(V1);

      expect(await copiesOf("in-another-vault")).toBe(0);
      expect(await decide(V2, IN_V2)).toBe("block");
      expect(await leftForEveryone()).toEqual([]);
    });

    it("never deletes a rule of another organization: planted control", async () => {
      // No write path makes a rule naming another organization's vault,
      // but the tables allow one, so both are planted: at the other
      // organization, and in one of its vaults.
      const record = await recordOf(V1);
      await seedRule(
        { scope: "organization", organizationId: OTHER_ORG },
        "planted",
        "block",
        0,
        [{ profileId: record }],
      );
      await seedRule(
        { scope: "workspace", workspaceId: FOREIGN_VAULT },
        "planted-in-vault",
        "block",
        0,
        [{ profileId: record }],
      );
      await seedOnlyThese([{ profileId: record }]);

      await deleteVault(V1);

      expect(await copiesOf("only-these")).toBe(0);
      expect([
        await copiesOf("planted"),
        await copiesOf("planted-in-vault"),
      ]).toEqual([COPIES.length, COPIES.length]);
    });

    it("flushes every vault left in the organization when a rule of the organization went, and only the deleted vault otherwise", async () => {
      const fetchSpy = gatewaySpy();
      vi.stubGlobal("fetch", fetchSpy);

      // No organization rule names this vault: only the vault itself.
      await deleteVault(V3);
      expect(flushes(fetchSpy)).toEqual([{ workspaceIds: [V3] }]);

      fetchSpy.mockClear();
      await seedOnlyThese([{ profileId: await recordOf(V1) }]);
      await deleteVault(V1);
      // The vault itself first, while its row is still there, then this
      // organization, which covers the vault left in it. Never the other
      // organization.
      expect(flushes(fetchSpy)).toEqual([
        { workspaceIds: [V1] },
        { organizationId: ORG },
      ]);
    });

    it("a rule write naming the vault's record, still open when the delete runs, leaves no rule for everyone", async () => {
      const { writer, release } = await holdIdentityWrite({
        profileId: await recordOf(V1),
      });
      const deleting = deleteVault(V1);
      // The writer commits only once the delete waits on the record's row.
      await waitForLockWaiters(db);
      release();
      await writer;
      await deleting;

      expect(await leftForEveryone()).toEqual([]);
      expect(await copiesOf("in-flight")).toBe(0);
    });

    it("waits for the organization's scope lock when a rule of the organization names the vault, and takes none otherwise", async () => {
      expect(await waitsForOrganizationScope(() => deleteVault(V3))).toBe(
        false,
      );
      await seedOnlyThese([{ profileId: await recordOf(V1) }]);
      expect(await waitsForOrganizationScope(() => deleteVault(V1))).toBe(true);
      expect(await copiesOf("only-these")).toBe(0);
    });

    it("reads the vault's record inside the caller's organization: a vault of another organization changes nothing", async () => {
      // The product never asks this. Asked directly, the cleanup must not
      // use a record that is not the caller's organization's.
      const { dropPrincipalFromPolicyInTx } = await import("./policy-service");
      await seedOnlyThese([
        { profileId: await recordOf(FOREIGN_VAULT, OTHER_ORG) },
      ]);

      const changed = await db.$transaction((tx) =>
        dropPrincipalFromPolicyInTx(tx, {
          kind: "vault",
          id: FOREIGN_VAULT,
          organizationId: ORG,
        }),
      );

      expect(changed).toEqual([]);
      expect(await copiesOf("only-these")).toBe(COPIES.length);
    });

    it("a delete of a vault the data move holds waits for the move, and neither ends as a deadlock", async () => {
      // The move's own lock taking, then the write its attach makes: a
      // profile row for an agent of the vault that has none. That write
      // takes a share lock on the vault's access record (the foreign
      // key). Run by hand in the move's order, because the move cannot be
      // stopped between the two. No rule of the organization names the
      // vault, so the delete takes no organization lock.
      const { lockOrganization } = await import("./vault-move/apply");
      const ROWLESS = `${P}rowless`;
      await makeAgent(ROWLESS, V1);
      const profileId = await recordOf(V1);
      const gate = deferred();
      const locked = deferred();
      const move = db.$transaction(
        async (tx) => {
          await lockOrganization(tx, ORG, [V1]);
          locked.release();
          await gate.promise;
          await tx.agentProfile.createMany({
            data: [{ agentId: ROWLESS, profileId, organizationId: ORG }],
          });
        },
        { timeout: 20_000 },
      );
      await locked.promise;
      const deleting = deleteVault(V1);
      // The delete must stop at the vault's scope lock, which the move
      // holds, before it locks any row.
      const parkedOnScope = await waitForLockWaiters(db, {
        queryLike: "%pg_advisory_xact_lock%",
        timeoutMs: 1_500,
      }).then(
        () => true,
        () => false,
      );
      gate.release();
      const ended = await Promise.allSettled([move, deleting]);

      expect(
        ended.map((r) => (r.status === "rejected" ? String(r.reason) : "ok")),
      ).toEqual(["ok", "ok"]);
      expect(parkedOnScope).toBe(true);
      expect(await db.workspace.count({ where: { id: V1 } })).toBe(0);
    });
  },
);
