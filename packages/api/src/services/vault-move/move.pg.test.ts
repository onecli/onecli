import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it as vitestIt,
  onTestFinished,
} from "vitest";

import { seedOldKey } from "../../testing/old-key.js";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import { POLICY_RULE_ORDER } from "../../lib/policy-rule-order";
import {
  createMoveCaseRecorder,
  moveCaseContents,
  moveCasesWriteRequested,
  readMoveCases,
  writeMoveCases,
} from "../../testing/vault-move-cases";
import type { Decision } from "../policy-translation/types";
import type { ConnectionGrantRequest } from "../../validations/grants";
import type { MoveAuditCounts } from "./audit";
import type { VaultSplit } from "./plan";

/**
 * The vault data move on REAL PostgreSQL, two
 * organizations throughout.
 *
 * Seeded through the product's own grant writes. For every agent a fixed
 * set of requests is decided before and after the move by the readers'
 * evaluator (load rules, `toSimRule`, `evaluateNew`, the agent matched with
 * its profile as the gateway matches it), and must be equal.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;

const P = "vmove-";
const ORG = `${P}org`;
const OTHER = `${P}org-2`;
const ORGS = [ORG, OTHER];
const WS = `${P}ws`;
const WS_SPLIT = `${P}ws-split`;
const WS_LINKED = `${P}ws-linked`;
const WS_OTHER = `${P}ws-other`;
const A1 = `${P}a1`;
const A2 = `${P}a2`;
const B1 = `${P}b1`;
const B2 = `${P}b2`;
const L1 = `${P}l1`;
const O1 = `${P}o1`;
const CONN = `${P}conn`;
const CONN_B = `${P}conn-b`;
const CONN_O = `${P}conn-o`;
const SECRET = `${P}secret`;
const OWNER = `${P}owner`;
const GMAIL = "gmail.googleapis.com";

const WORKSPACES = [WS, WS_SPLIT, WS_LINKED, WS_OTHER];

const reset = async () => {
  // By organization: a split makes vaults whose ids are not known here.
  const inOrgs = { workspace: { organizationId: { in: ORGS } } };
  // By the owner too: a move that commits after its organization was
  // removed leaves its audit row with no organization, and that row would
  // block the owner's delete below in every later test.
  await db.auditLog.deleteMany({
    where: { OR: [{ organizationId: { in: ORGS } }, { userId: OWNER }] },
  });
  await db.dataMoveOrigin.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.policyRuleV2.deleteMany({
    where: { OR: [inOrgs, { organizationId: { in: ORGS } }] },
  });
  await db.agentProfile.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.agent.deleteMany({ where: inOrgs });
  await db.managingKey.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.appConfig.deleteMany({
    where: { OR: [inOrgs, { organizationId: { in: ORGS } }] },
  });
  await db.workspace.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

/** Every row the move could touch, for the "writes nothing" checks. */
const snapshot = async () => {
  const where = { organizationId: { in: ORGS } };
  const ws = { workspace: { organizationId: { in: ORGS } } };
  return JSON.stringify({
    rules: await db.policyRuleV2.findMany({
      where: { OR: [ws, where] },
      include: { identities: true, targets: true },
      orderBy: { id: "asc" },
    }),
    profiles: await db.accessProfile.findMany({
      where,
      orderBy: { id: "asc" },
    }),
    links: await db.accessProfileVault.findMany({
      where,
      orderBy: { vaultId: "asc" },
    }),
    agentProfiles: await db.agentProfile.findMany({
      where,
      orderBy: { agentId: "asc" },
    }),
    agents: await db.agent.findMany({ where: ws, orderBy: { id: "asc" } }),
    secrets: await db.secret.findMany({ where: ws, orderBy: { id: "asc" } }),
    connections: await db.appConnection.findMany({
      where: ws,
      orderBy: { id: "asc" },
    }),
    workspaces: await db.workspace.findMany({
      where,
      orderBy: { id: "asc" },
    }),
    records: await db.dataMoveOrigin.findMany({
      where,
      orderBy: { id: "asc" },
    }),
    // The vault plan's own audit rows. The pass over old keys is apart
    // from the plan and writes its own row (service "api-key"), never for
    // an organization whose plan is refused: `keys.pg.test.ts` holds it.
    audit: await db.auditLog.findMany({
      where: { ...where, service: { not: "api-key" } },
      orderBy: { id: "asc" },
    }),
  });
};

describe.skipIf(!PROOF_URL)("the vault data move (real PostgreSQL)", () => {
  type Grants = typeof import("./old-grants.testing");
  type Run = typeof import("./run");
  let grants: Grants;
  let run: Run;

  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    // A fixed test key, set before env.ts is first read (the write-only
    // suite's pattern): the deleted-key test seals a real value.
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    // The seeded old key is stored as its hash.
    process.env.CREDENTIAL_PEPPER_SECRET = [
      "pg-proof-credential-pepper",
      "0123456789ab",
    ].join("-");
    ({ db } = await import("@onecli/db"));
    // The edition's crypto, as at process start (the other pg suites do
    // the same), for the deleted-key test's real seal.
    (await import("../../edition-defaults")).ensureEditionDefaults();
    grants = await import("./old-grants.testing");
    run = await import("./run");
  });

  afterAll(async () => {
    // Leave the build as it was found: no stand-in hook for a later file.
    (await import("../../providers/hooks/vault-move-hooks")).initVaultMoveHooks(
      null,
    );
    await reset();
    await db.$disconnect();
  });

  /**
   * Every distinct decision `decide` makes, as a case the gateway's evaluator
   * runs too (`corpus_test.rs`). The last test compares them with the
   * checked-in file. Made on first use: the evaluator loads after the
   * database address is set.
   */
  let moveCases: ReturnType<typeof createMoveCaseRecorder> | undefined;

  /**
   * A test that times out is failed, but its body keeps running: vitest
   * cannot stop a promise. Left alone it went on writing through the next
   * test's reset (an audit row that then blocks the owner's delete) and
   * recording its decisions under the next test's name (the case file off
   * by dozens of rows). So each body runs in its own scope, a body whose
   * test is over stops at its next decision, the next test waits for it to
   * settle before its reset, and the cases of a test reach the file only
   * when that test passed.
   */
  const bodyScope = new AsyncLocalStorage<number>();
  let currentBody = 0;
  let lastBody: Promise<unknown> = Promise.resolve();
  /** The decisions of the running test, kept until it is known to pass. */
  let pending: Parameters<
    ReturnType<typeof createMoveCaseRecorder>["record"]
  >[] = [];
  /** Tests that did not pass, named by the last test instead of a diff. */
  const notPassed: string[] = [];
  const it = (name: string, body: () => Promise<void>, timeout?: number) =>
    vitestIt(
      name,
      () => {
        const id = ++currentBody;
        pending = [];
        onTestFinished(({ task }) => {
          currentBody = 0;
          if (task.result?.state === "pass") {
            for (const args of pending) moveCases?.record(...args);
          } else {
            notPassed.push(name);
          }
          pending = [];
        });
        const run = bodyScope.run(id, body);
        lastBody = run.catch(() => {});
        return run;
      },
      timeout,
    );
  /**
   * Measured budget for the cases that decide every request for every
   * agent before and after a whole move: 1.1 to 1.6 s alone, up to 5.1 s
   * under 60 busy loops (logs in the PR), so the default 5 s is too tight.
   */
  const DECIDE_LOOP_TIMEOUT_MS = 20_000;

  /** The stand-in profile an agent with no profile row is matched as, so
   * the decisions before a move read as 2.x made them. */
  const beforeProfile = (agentId: string) => `before:${agentId}`;

  /** The readers' decision for one agent and one request. */
  const decide = async (
    organizationId: string,
    workspaceId: string,
    agentId: string,
    req: { path: string; method: string; winner?: string; host?: string },
  ): Promise<Decision> => {
    const loaders = await import("../policy-simulate/load-rules");
    const { toSimRule } = await import("../policy-simulate/sim-rule");
    const { loadSecretHosts } = await import("../policy-simulate/secret-hosts");
    const { loadConnectionProviders } =
      await import("../policy-simulate/connection-providers");
    const principals = await import("../policy-simulate/principal-set");
    const { evaluateNew } = await import("../policy-translation/evaluator");
    const [orgRows, wsRows, hosts, providers, set, profiles] =
      await Promise.all([
        loaders.loadRulesForSimulation(
          { scope: "organization", organizationId },
          "published",
        ),
        loaders.loadRulesForSimulation(
          { scope: "workspace", workspaceId },
          "published",
        ),
        loadSecretHosts(organizationId, workspaceId),
        loadConnectionProviders(organizationId, workspaceId),
        principals.resolvePrincipalSet(workspaceId, organizationId),
        principals.agentProfilesOf(workspaceId, organizationId, [agentId]),
      ]);
    const matched = profiles.has(agentId)
      ? principals.principalsForAgent(set, profiles, agentId)
      : // An agent with no profile row: how 2.x matched it, which the
        // product no longer does (such an agent has no access in 3.0).
        // Its own rows are read as a profile only it is on.
        { ...set, profileId: beforeProfile(agentId) };
    const asBefore = (row: (typeof wsRows)[number]) =>
      profiles.has(agentId)
        ? row
        : {
            ...row,
            identities: row.identities.map((i) =>
              i.agentId === agentId
                ? { ...i, agentId: null, profileId: beforeProfile(agentId) }
                : i,
            ),
          };
    const rules = [...orgRows, ...wsRows].map(
      (r) => toSimRule(asBefore(r), hosts, providers).rule,
    );
    const request = {
      host: req.host ?? GMAIL,
      path: req.path,
      method: req.method,
      agentId,
      userIds: matched.userIds,
      groupIds: matched.groupIds,
      profileId: matched.profileId,
      hasInjections: true,
      isLlmHost: false,
      winningConnectionId: req.winner,
    };
    if (bodyScope.getStore() !== currentBody) {
      throw new Error("move test: this test is over, its body stops here");
    }
    const decision = evaluateNew(rules, request);
    moveCases ??= createMoveCaseRecorder(evaluateNew);
    pending.push([expect.getState().currentTestName, rules, request, decision]);
    return decision;
  };

  const REQUESTS = [
    { path: "/gmail/v1/users/me/messages", method: "GET", winner: CONN },
    { path: "/gmail/v1/users/me/drafts", method: "POST", winner: CONN },
    { path: "/gmail/v1/users/me/messages/send", method: "POST", winner: CONN },
    { path: "/gmail/v1/users/me/history", method: "GET", winner: CONN },
    { path: "/gmail/v1/users/me/history", method: "DELETE", winner: CONN },
    { path: "/x", method: "GET", host: "api.vmove.example" },
    { path: "/x", method: "GET", host: "elsewhere.example" },
  ];

  const decisions = async (
    organizationId: string,
    workspaceId: string,
    agentIds: string[],
  ) => {
    const out: Record<string, Decision[]> = {};
    for (const agentId of agentIds) {
      out[agentId] = [];
      for (const req of REQUESTS) {
        out[agentId].push(
          await decide(organizationId, workspaceId, agentId, req),
        );
      }
    }
    return out;
  };

  const agent = (id: string, workspaceId: string, createdAt: Date) =>
    db.agent.create({
      data: {
        id,
        workspaceId,
        name: id,
        identifier: id,
        createdAt,
      },
    });

  beforeEach(async () => {
    // A body that outlived its test must not write through this reset.
    await lastBody;
    const providers = await import("../../providers");
    providers.initRuleActionGate({ assertAllowed: async () => {} });
    providers.initPolicyValidator({ validate: async () => {} });
    // Every case starts on a build that cannot give a vault an item.
    (await import("../../providers/hooks/vault-move-hooks")).initVaultMoveHooks(
      null,
    );
    await reset();
    const { vaultAccessProfileCreate } =
      await import("../access-profile-service");
    await db.user.create({
      data: { id: OWNER, email: `${OWNER}@example.com`, externalAuthId: OWNER },
    });
    for (const id of ORGS) {
      await db.organization.create({ data: { id, name: id, slug: id } });
      await db.organizationMember.create({
        data: {
          organizationId: id,
          userId: OWNER,
          userEmail: `${OWNER}@example.com`,
          role: "owner",
        },
      });
    }
    for (const [id, organizationId] of [
      [WS, ORG],
      [WS_SPLIT, ORG],
      [WS_OTHER, OTHER],
    ] as const) {
      await db.workspace.create({
        data: { id, name: id, slug: id, organizationId },
      });
    }
    // A vault made the `/v2` way: profile, link, an agent on it.
    await db.workspace.create({
      data: {
        id: WS_LINKED,
        name: WS_LINKED,
        slug: WS_LINKED,
        organizationId: ORG,
        accessProfile: vaultAccessProfileCreate(ORG),
      },
    });
    const t = (n: number) => new Date(Date.UTC(2026, 0, n));
    await agent(A1, WS, t(1));
    await agent(A2, WS, t(2));
    await agent(B1, WS_SPLIT, t(1));
    await agent(B2, WS_SPLIT, t(2));
    await agent(L1, WS_LINKED, t(1));
    await agent(O1, WS_OTHER, t(1));
    const link = await db.accessProfileVault.findFirstOrThrow({
      where: { vaultId: WS_LINKED },
    });
    await db.agentProfile.create({
      data: { agentId: L1, profileId: link.profileId, organizationId: ORG },
    });
    const conn = (id: string, workspaceId: string) =>
      db.appConnection.create({
        data: {
          id,
          provider: "gmail",
          scope: "workspace",
          status: "connected",
          workspaceId,
          label: id,
        },
      });
    await conn(CONN, WS);
    await conn(CONN_B, WS_SPLIT);
    await conn(CONN_O, WS_OTHER);
    await db.secret.create({
      data: {
        id: SECRET,
        name: SECRET,
        type: "generic",
        hostPattern: "api.vmove.example",
        scope: "workspace",
        workspaceId: WS,
        encryptedValue: "sealed",
      },
    });
  });

  /** Same access for both agents of WS: two catch-alls, a secret. */
  const seedSameAccess = async () => {
    const scope = { workspaceId: WS, organizationId: ORG };
    for (const id of [A1, A2]) {
      await grants.setConnectionGrant(
        scope,
        id,
        CONN,
        {
          access: "custom",
          allow: ["create_draft"],
          ask: [],
          otherReads: "allow",
          otherWrites: "ask",
        },
        null,
      );
      await grants.setSecretGrant(scope, id, SECRET, null);
    }
  };

  it(
    "a one-vault workspace moves with every decision unchanged, and a rerun writes nothing",
    async () => {
      await seedSameAccess();
      // OTHER's workspace: one agent with a grant, its own organization.
      await grants.setConnectionGrant(
        { workspaceId: WS_OTHER, organizationId: OTHER },
        O1,
        CONN_O,
        { access: "full" },
        null,
      );
      const before = await decisions(ORG, WS, [A1, A2]);
      const otherBefore = await decisions(OTHER, WS_OTHER, [O1]);
      const linkedBefore = JSON.stringify(
        await db.policyRuleV2.findMany({
          where: { workspaceId: WS_LINKED },
          include: { identities: true, targets: true },
          orderBy: { id: "asc" },
        }),
      );
      const lines: string[] = [];
      // WS_SPLIT has no grants and two agents: same key, it moves too.
      const summary = await run.runVaultMove({
        apply: true,
        print: (l) => lines.push(l),
        organizationIds: ORGS,
      });
      expect(summary.organizations).toEqual([
        { organizationId: ORG, outcome: "moved" },
        { organizationId: OTHER, outcome: "moved" },
      ]);
      // Ids only: no name of a rule, agent or connection in any line.
      expect(lines.join("\n")).not.toMatch(/Grant:|gmail/);

      expect(await decisions(ORG, WS, [A1, A2])).toEqual(before);
      expect(await decisions(OTHER, WS_OTHER, [O1])).toEqual(otherBefore);

      // Every agent on its vault's profile, and its vault agrees.
      const { agentVaultMismatches } = await import("../vault-move");
      expect(await agentVaultMismatches(db, ORGS)).toEqual([]);
      expect(
        (await db.agentProfile.findMany({ where: { organizationId: ORG } }))
          .map((r) => r.agentId)
          .sort(),
      ).toEqual([A1, A2, B1, B2, L1].sort());

      // No live grant left, and no agent identity on a live rule,
      // in the draft or in the generation the gateway reads.
      const liveAgentRules = await db.policyRuleV2.count({
        where: {
          workspaceId: { in: WORKSPACES },
          status: "draft",
          enabled: true,
          identities: { some: { agentId: { not: null } } },
        },
      });
      expect(liveAgentRules).toBe(0);
      const loaders = await import("../policy-simulate/load-rules");
      for (const workspaceId of WORKSPACES) {
        const read = await loaders.loadRulesForSimulation(
          { scope: "workspace", workspaceId },
          "published",
        );
        expect(read.filter((r) => r.identities.some((i) => i.agentId))).toEqual(
          [],
        );
      }
      // The two catch-alls stay two rows, the narrowed one first.
      const perms = await db.policyRuleV2.findMany({
        where: { workspaceId: WS, status: "draft", source: "permission" },
        include: { targets: true, identities: true },
        orderBy: { priority: "asc" },
      });
      const methods = perms.flatMap((r) => r.targets.map((t) => t.method));
      expect(methods.filter((m) => m === "!GET,HEAD")).toHaveLength(1);
      expect(perms.every((r) => r.identities.every((i) => i.profileId))).toBe(
        true,
      );

      // The `/v2` vault is byte-identical.
      expect(
        JSON.stringify(
          await db.policyRuleV2.findMany({
            where: { workspaceId: WS_LINKED },
            include: { identities: true, targets: true },
            orderBy: { id: "asc" },
          }),
        ),
      ).toBe(linkedBefore);

      // One audit row per organization, from the service.
      const audit = await db.auditLog.findMany({
        where: { organizationId: { in: ORGS } },
      });
      expect(
        audit
          .map((a) => [a.organizationId, a.actorKind, a.serviceActor])
          .sort(),
      ).toEqual([
        [ORG, "service", "vault-move"],
        [OTHER, "service", "vault-move"],
      ]);

      // The record names only kinds in the constant.
      const { KINDS_WRITTEN_BY_MOVE } = await import("./record");
      const kinds = new Set(
        (
          await db.dataMoveOrigin.findMany({ where: { organizationId: ORG } })
        ).map((r) => r.kind),
      );
      for (const k of kinds) {
        expect(KINDS_WRITTEN_BY_MOVE).toContain(k);
      }

      // A rerun writes nothing and prints zeros.
      const after = await snapshot();
      const again = await run.runVaultMove({
        apply: true,
        print: () => {},
        organizationIds: ORGS,
      });
      expect(await snapshot()).toBe(after);
      expect(again.workspacesMoved).toBe(0);
      expect(again.agentsMoved).toBe(0);
      expect(again.organizations.map((o) => o.outcome)).toEqual([
        "nothing to move",
        "nothing to move",
      ]);
    },
    DECIDE_LOOP_TIMEOUT_MS,
  );

  it("the dry run writes nothing and plans what the apply does", async () => {
    await seedSameAccess();
    const before = await snapshot();
    const tables = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')`;
    const dry = await run.runVaultMove({
      apply: false,
      print: () => {},
      organizationIds: ORGS,
    });
    expect(await snapshot()).toBe(before);
    // No temp table left behind.
    const tablesAfter = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')`;
    expect(tablesAfter[0]?.n).toBe(tables[0]?.n);
    const applied = await run.runVaultMove({
      apply: true,
      print: () => {},
      organizationIds: ORGS,
    });
    expect(applied.workspacesMoved).toBe(dry.workspacesMoved);
    expect(applied.agentsMoved).toBe(dry.agentsMoved);
    expect(applied.permissionsWritten).toBe(dry.permissionsWritten);
    expect(applied.grantsDisabled).toBe(dry.grantsDisabled);
  });

  it("a limited grant keeps its conditions on the permission row", async () => {
    const conditions = [
      { target: "path", operator: "contains", value: "drafts" },
    ];
    await seedSameAccess();
    await db.policyRuleV2.updateMany({
      where: {
        workspaceId: WS,
        source: "grant",
        name: { endsWith: ": allowed" },
      },
      data: { conditions },
    });
    // Both draft and published carry it, so the draft is not unpublished.
    const before = await decisions(ORG, WS, [A1, A2]);
    const lines: string[] = [];
    await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(lines.filter((l) => l.includes("needs"))).toEqual([]);
    const perms = await db.policyRuleV2.findMany({
      where: { workspaceId: WS, status: "published", source: "permission" },
    });
    const stored = await db.policyRuleV2.findFirstOrThrow({
      where: {
        workspaceId: WS,
        status: "draft",
        source: "grant",
        name: { endsWith: ": allowed" },
      },
      select: { conditions: true },
    });
    expect(stored.conditions).not.toBeNull();
    const limited = perms.filter(
      (r) => JSON.stringify(r.conditions) === JSON.stringify(stored.conditions),
    );
    const grantsLimited = await db.policyRuleV2.count({
      where: {
        workspaceId: WS,
        status: "draft",
        source: "grant",
        name: { endsWith: ": allowed" },
      },
    });
    expect(grantsLimited).toBeGreaterThan(0);
    expect(limited.length).toBe(grantsLimited / 2);
    expect(await decisions(ORG, WS, [A1, A2])).toEqual(before);
  });

  it("an agent made the old way in a vault is attached with its grant merged, and a workspace whose agents differ is split", async () => {
    // Different access: A1 has a grant, A2 none.
    await grants.setConnectionGrant(
      { workspaceId: WS, organizationId: ORG },
      A1,
      CONN,
      { access: "full" },
      null,
    );
    // An agent made the old way in the `/v2` vault: no profile row, and a
    // grant. The vault's profile has no permission rows, so it gets the
    // grant as one.
    await agent(`${P}rowless`, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    await seedLinked({ agentId: `${P}rowless` }, "api.vmove.example", 1);
    const orgRows = async () =>
      JSON.stringify(
        await db.policyRuleV2.findMany({
          where: {
            OR: [
              { workspaceId: { in: [WS, WS_SPLIT, WS_LINKED] } },
              { organizationId: ORG },
            ],
          },
          include: { identities: true, targets: true },
          orderBy: { id: "asc" },
        }),
      ) +
      JSON.stringify(
        await db.agentProfile.findMany({
          where: { organizationId: ORG },
          orderBy: { agentId: "asc" },
        }),
      );
    const before = await orgRows();
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: ORGS,
    });
    expect(await orgRows()).not.toBe(before);
    expect(run.exitCodeOf(summary)).toBe(0);
    expect(lines).toContain(
      `org ${ORG}: attach to vault ${WS_LINKED}: agents ${P}rowless, grants disabled 1, permissions 1, made ask 0`,
    );
    expect(lines.join("\n")).toMatch(/new vault/);
    expect(summary.organizations).toEqual([
      { organizationId: ORG, outcome: "moved" },
      { organizationId: OTHER, outcome: "moved" },
    ]);
    expect(
      await db.policyRuleV2.count({
        where: {
          workspaceId: WS_LINKED,
          status: "draft",
          source: "permission",
        },
      }),
    ).toBe(1);
    await db.agentProfile.delete({ where: { agentId: `${P}rowless` } });
    await db.agent.delete({ where: { id: `${P}rowless` } });
  });

  /**
   * A rule in WS_LINKED, draft and published alike, through rows the way
   * the product stores them: a permission on the vault's profile, or a
   * grant naming one agent.
   */
  const seedLinked = async (
    who: { profileId: string } | { agentId: string },
    host: string,
    priority: number,
  ) => {
    const { randomUUID } = await import("node:crypto");
    const logicalId = randomUUID();
    const gen = await db.policyRuleV2.aggregate({
      where: { workspaceId: WS_LINKED, status: "published" },
      _max: { generation: true },
    });
    for (const status of ["draft", "published"]) {
      await db.policyRuleV2.create({
        data: {
          scope: "workspace",
          workspaceId: WS_LINKED,
          status,
          generation: status === "draft" ? 0 : (gen._max.generation ?? 1),
          logicalId,
          priority,
          source: "profileId" in who ? "permission" : "grant",
          name: "linked access",
          action: "allow",
          identities: { create: [who] },
          targets: { create: [{ kind: "network", hostPattern: host }] },
        },
      });
    }
  };
  const ROWLESS = `${P}rowless`;
  const LINKED_REQUESTS = [
    { path: "/x", method: "GET", host: "api.vmove.example" },
    { path: "/x", method: "GET", host: "other.vmove.example" },
  ];
  const linkedDecisions = async (agentId: string) => {
    const out: Decision[] = [];
    for (const req of LINKED_REQUESTS) {
      out.push(await decide(ORG, WS_LINKED, agentId, req));
    }
    return out;
  };
  const linkedProfile = async () =>
    (
      await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: WS_LINKED },
      })
    ).profileId;

  it("an agent without a profile row whose grants match the vault's gets the row, and decides the same", async () => {
    const profileId = await linkedProfile();
    await seedLinked({ profileId }, "api.vmove.example", 1);
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    await seedLinked({ agentId: ROWLESS }, "api.vmove.example", 2);
    const before = await linkedDecisions(ROWLESS);
    expect(before[0]).toMatchObject({ action: "allow" });
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(summary.organizations).toEqual([
      { organizationId: ORG, outcome: "moved" },
    ]);
    expect(summary.agentsAttached).toBe(1);
    expect(lines).toContain(
      `org ${ORG}: attach to vault ${WS_LINKED}: agents ${ROWLESS}, grants disabled 1, permissions 0, made ask 0`,
    );
    expect(
      await db.agentProfile.findUnique({ where: { agentId: ROWLESS } }),
    ).toMatchObject({ profileId, organizationId: ORG });
    // Its grant is off in the draft and the generation the gateway reads.
    for (const status of ["draft", "published"]) {
      const gen = await db.policyRuleV2.aggregate({
        where: { workspaceId: WS_LINKED, status },
        _max: { generation: true },
      });
      expect(
        await db.policyRuleV2.count({
          where: {
            workspaceId: WS_LINKED,
            status,
            generation: gen._max.generation ?? 0,
            enabled: true,
            identities: { some: { agentId: ROWLESS } },
          },
        }),
      ).toBe(0);
    }
    expect(await linkedDecisions(ROWLESS)).toEqual(before);
    expect(
      await db.dataMoveOrigin.count({
        where: { organizationId: ORG, kind: "agent", sourceId: ROWLESS },
      }),
    ).toBe(1);

    // A rerun writes nothing.
    const after = await snapshot();
    const again = await run.runVaultMove({
      apply: true,
      print: () => {},
      organizationIds: [ORG],
    });
    expect(await snapshot()).toBe(after);
    expect(again.agentsAttached).toBe(0);
  });

  it("an agent without a profile row and a vault with no access: equal, attached", async () => {
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    const before = await linkedDecisions(ROWLESS);
    const summary = await run.runVaultMove({
      apply: true,
      print: () => {},
      organizationIds: [ORG],
    });
    expect(summary.agentsAttached).toBe(1);
    expect(
      await db.agentProfile.findUnique({ where: { agentId: ROWLESS } }),
    ).not.toBeNull();
    expect(await linkedDecisions(ROWLESS)).toEqual(before);
  });

  it("an agent without a profile row whose grants differ joins the vault, and the vault keeps its permission rows", async () => {
    const profileId = await linkedProfile();
    await seedLinked({ profileId }, "api.vmove.example", 1);
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    await seedLinked({ agentId: ROWLESS }, "other.vmove.example", 2);
    const permissions = async () =>
      JSON.stringify(
        await db.policyRuleV2.findMany({
          where: {
            workspaceId: WS_LINKED,
            status: "draft",
            source: "permission",
          },
          select: {
            id: true,
            action: true,
            targets: { select: { hostPattern: true } },
          },
          orderBy: { id: "asc" },
        }),
      );
    const kept = await permissions();
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(run.exitCodeOf(summary)).toBe(0);
    expect(lines).toContain(
      `org ${ORG}: attach to vault ${WS_LINKED}: agents ${ROWLESS}, grants disabled 1, permissions 0, made ask 0`,
    );
    expect(await permissions()).toBe(kept);
    expect(
      await db.agentProfile.findUnique({ where: { agentId: ROWLESS } }),
    ).toMatchObject({ profileId });
    // A rerun plans nothing.
    const after = await snapshot();
    const again = await run.runVaultMove({
      apply: true,
      print: () => {},
      organizationIds: [ORG],
    });
    expect(await snapshot()).toBe(after);
    expect(again.organizations).toEqual([
      { organizationId: ORG, outcome: "nothing to move" },
    ]);
  });

  it("agents without a profile row in a vault with no permission rows: the vault gets the merge of their grants", async () => {
    const second = `${ROWLESS}2`;
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    await agent(second, WS_LINKED, new Date(Date.UTC(2026, 0, 4)));
    // Both hold api: as it is. Only the second holds other: ask.
    await seedLinked({ agentId: ROWLESS }, "api.vmove.example", 1);
    await seedLinked({ agentId: second }, "api.vmove.example", 2);
    await seedLinked({ agentId: second }, "other.vmove.example", 3);
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(run.exitCodeOf(summary)).toBe(0);
    expect(lines).toContain(
      `org ${ORG}: attach to vault ${WS_LINKED}: agents ${ROWLESS} ${second}, grants disabled 3, permissions 2, made ask 1`,
    );
    expect(summary.permissionsMadeAsk).toBe(1);
    const rows = await db.policyRuleV2.findMany({
      where: { workspaceId: WS_LINKED, status: "draft", source: "permission" },
      select: {
        action: true,
        requireApproval: true,
        targets: { select: { hostPattern: true } },
      },
      orderBy: { priority: "asc" },
    });
    expect(
      rows.map((r) => [r.targets[0]?.hostPattern, r.action, r.requireApproval]),
    ).toEqual([
      ["api.vmove.example", "allow", false],
      ["other.vmove.example", "allow", true],
    ]);
    // The new agent connected later decides through the profile.
    expect((await linkedDecisions(ROWLESS))[0]).toMatchObject({
      action: "allow",
    });
    const after = await snapshot();
    const again = await run.runVaultMove({
      apply: true,
      print: () => {},
      organizationIds: [ORG],
    });
    expect(await snapshot()).toBe(after);
    expect(again.permissionsMadeAsk).toBe(0);
  });

  /** A build that can give a vault an organization's item: a stand-in
   * for its hook, which no case here lets run. */
  const onABuildThatCanGiveItems = async () => {
    const hooks = await import("../../providers/hooks/vault-move-hooks");
    hooks.initVaultMoveHooks({
      vaultAccessTable: null,
      linkItems: async () => {
        throw new Error("the stand-in hook was called");
      },
    });
  };
  const ORG_ITEM_SECRET = `${P}secret-org`;
  const ORG_ITEM_CONN = `${P}conn-org`;
  const OTHER_ITEM_SECRET = `${P}secret-other-org`;
  /** An organization's secret and connection, held by both agents of WS,
   * an agent with no profile row in a vault, and another organization's
   * secret. */
  const seedOrganizationItems = async () => {
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    for (const { id, organizationId } of [
      { id: ORG_ITEM_SECRET, organizationId: ORG },
      { id: OTHER_ITEM_SECRET, organizationId: OTHER },
    ]) {
      await db.secret.create({
        data: {
          id,
          name: id,
          type: "generic",
          hostPattern: "org.vmove.example",
          scope: "organization",
          organizationId,
          encryptedValue: "sealed",
        },
      });
    }
    await db.appConnection.create({
      data: {
        id: ORG_ITEM_CONN,
        provider: "gmail",
        scope: "organization",
        status: "connected",
        organizationId: ORG,
        label: ORG_ITEM_CONN,
      },
    });
    for (const id of [A1, A2]) {
      await grants.setSecretGrant(
        { workspaceId: WS, organizationId: ORG },
        id,
        ORG_ITEM_SECRET,
        null,
      );
    }
  };
  /** The organization's own items, every column, and the rows that give
   * a vault one. */
  const organizationItemRows = async () =>
    JSON.stringify({
      secrets: await db.secret.findMany({
        where: { organizationId: { in: ORGS }, scope: "organization" },
        orderBy: { id: "asc" },
      }),
      connections: await db.appConnection.findMany({
        where: { organizationId: { in: ORGS }, scope: "organization" },
        orderBy: { id: "asc" },
      }),
      links: await db.itemVaultLink.findMany({
        where: { organizationId: { in: ORGS } },
        orderBy: { id: "asc" },
      }),
    });
  const UNUSED =
    "organization items left unused (this build cannot share them)";

  it("a build that cannot share items moves an organization that holds a secret and a connection: both rows stay as they are, in no vault, counted, and a second run writes nothing", async () => {
    await seedOrganizationItems();
    const items = await organizationItemRows();
    expect(await db.itemVaultLink.count()).toBe(0);
    const runOnce = async (apply: boolean) => {
      const lines: string[] = [];
      const summary = await run.runVaultMove({
        apply,
        print: (l) => lines.push(l),
        organizationIds: [ORG],
      });
      return { lines, summary };
    };
    const NAMED = `org ${ORG}: ${UNUSED}: ${ORG_ITEM_CONN} ${ORG_ITEM_SECRET}`;

    // The dry run: it would move, names the two, and writes nothing.
    const before = await snapshot();
    const dry = await runOnce(false);
    expect(dry.summary.organizations).toEqual([
      { organizationId: ORG, outcome: "would move" },
    ]);
    expect(dry.lines).toContain(NAMED);
    expect(run.summaryLines(dry.summary)).toContain(`${UNUSED}: 2`);
    expect(await snapshot()).toBe(before);
    expect(await organizationItemRows()).toBe(items);

    const first = await runOnce(true);
    expect(first.summary.organizations).toEqual([
      { organizationId: ORG, outcome: "moved" },
    ]);
    expect(run.exitCodeOf(first.summary)).toBe(0);
    expect(first.summary.refusedByReason).toEqual({});
    expect(first.lines).toContain(NAMED);
    // Ids of this organization only, and no refusal.
    expect(first.lines.join("\n")).not.toContain(OTHER_ITEM_SECRET);
    expect(first.lines.join("\n")).not.toContain("not supported yet");
    expect(first.summary.leavesOrganizationItems).toBe(true);
    expect(first.summary.organizationItemsLeftUnused).toBe(2);
    expect(run.summaryLines(first.summary)).toContain(`${UNUSED}: 2`);
    // The two rows are as they were, and no vault is given either.
    expect(await organizationItemRows()).toBe(items);
    expect(await db.itemVaultLink.count()).toBe(0);
    // The rest moved: every agent has its profile row, the one that had
    // none in its vault too.
    expect(
      (
        await db.agentProfile.findMany({
          where: { organizationId: ORG },
          orderBy: { agentId: "asc" },
          select: { agentId: true },
        })
      ).map((r) => r.agentId),
    ).toEqual([A1, A2, B1, B2, L1, ROWLESS].sort());
    expect(first.summary.agentsAttached).toBe(1);
    // The grant on the organization's secret became a permission of the
    // vault like any other grant. The row still names that secret, and
    // the vault holds no such item.
    expect(
      await db.policyRuleV2.count({
        where: {
          workspaceId: WS,
          status: "published",
          source: "permission",
          targets: { some: { secretId: ORG_ITEM_SECRET } },
        },
      }),
    ).toBe(1);
    // No record names either item: the move wrote nothing about them.
    expect(
      await db.dataMoveOrigin.count({
        where: {
          organizationId: ORG,
          OR: [
            { sourceId: { in: [ORG_ITEM_SECRET, ORG_ITEM_CONN] } },
            { targetId: { in: [ORG_ITEM_SECRET, ORG_ITEM_CONN] } },
          ],
        },
      }),
    ).toBe(0);

    // A second run writes nothing and counts the same two.
    const moved = await snapshot();
    const second = await runOnce(true);
    expect(second.summary.organizations).toEqual([
      { organizationId: ORG, outcome: "nothing to move" },
    ]);
    expect(run.exitCodeOf(second.summary)).toBe(0);
    expect(second.summary.organizationItemsLeftUnused).toBe(2);
    expect(run.summaryLines(second.summary)).toContain(`${UNUSED}: 2`);
    expect(await snapshot()).toBe(moved);
    expect(await organizationItemRows()).toBe(items);
  });

  it("a build that can give a vault such an item, and is not asked to, still refuses that organization and writes nothing", async () => {
    await seedOrganizationItems();
    await onABuildThatCanGiveItems();
    const items = await organizationItemRows();
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(summary.organizations).toEqual([
      { organizationId: ORG, outcome: "refused" },
    ]);
    expect(run.exitCodeOf(summary)).toBe(1);
    expect(lines).toContain(
      `org ${ORG}: not supported yet: organization credentials: ${ORG_ITEM_CONN} ${ORG_ITEM_SECRET}`,
    );
    // The agent with no profile row is not attached: nothing is written.
    expect(summary.refusedByReason).toEqual({
      "not supported yet: organization credentials": 1,
    });
    expect(summary.leavesOrganizationItems).toBe(false);
    expect(summary.organizationItemsLeftUnused).toBe(0);
    expect(lines.join("\n")).not.toContain(UNUSED);
    expect(run.summaryLines(summary).join("\n")).not.toContain(UNUSED);
    expect(await snapshot()).toBe(before);
    expect(await organizationItemRows()).toBe(items);
    expect(
      await db.agentProfile.findUnique({ where: { agentId: ROWLESS } }),
    ).toBeNull();
  });

  it("a grant on an organization's secret, written by the product: the plan names the secret for that agent's vault only, and reads no other organization's", async () => {
    const ORG_SECRET = `${P}secret-org`;
    const ORG_SECRET_UNUSED = `${P}secret-org-unused`;
    const OTHER_SECRET = `${P}secret-other-org`;
    const organizationSecret = (
      id: string,
      organizationId: string,
      valueSource: "inline" | "onepassword" = "inline",
    ) =>
      db.secret.create({
        data: {
          id,
          name: id,
          type: "generic",
          hostPattern: "org.vmove.example",
          scope: "organization",
          organizationId,
          valueSource,
          ...(valueSource === "inline"
            ? { encryptedValue: "sealed" }
            : { opRef: "op://v/i/f" }),
        },
      });
    await organizationSecret(ORG_SECRET, ORG);
    await organizationSecret(ORG_SECRET_UNUSED, ORG, "onepassword");
    await organizationSecret(OTHER_SECRET, OTHER);
    const ORG_CONN = `${P}conn-org`;
    const OTHER_CONN = `${P}conn-other-org`;
    for (const [id, organizationId] of [
      [ORG_CONN, ORG],
      [OTHER_CONN, OTHER],
    ] as const) {
      await db.appConnection.create({
        data: {
          id,
          provider: "gmail",
          scope: "organization",
          status: "connected",
          organizationId,
          label: id,
        },
      });
    }
    // Both agents of WS hold the organization's secret. The agents of
    // WS_SPLIT hold none.
    for (const id of [A1, A2]) {
      await grants.setSecretGrant(
        { workspaceId: WS, organizationId: ORG },
        id,
        ORG_SECRET,
        null,
      );
    }
    for (const id of [B1, B2]) {
      await grants.setSecretGrant(
        { workspaceId: WS_SPLIT, organizationId: ORG },
        id,
        ORG_SECRET_UNUSED,
        null,
      );
      await grants.removeSecretGrant(
        { workspaceId: WS_SPLIT, organizationId: ORG },
        id,
        ORG_SECRET_UNUSED,
        null,
      );
    }
    const load = await import("./load");
    const plan = await import("./plan");
    const input = await load.loadOrganization(db, ORG);
    // Each read is held to the organization, and knows each item's kind
    // and where its value is kept.
    expect(input.organizationItems).toEqual([
      { id: ORG_SECRET, kind: "secret", storedInline: true },
      { id: ORG_SECRET_UNUSED, kind: "secret", storedInline: false },
      { id: ORG_CONN, kind: "app_connection", storedInline: false },
    ]);
    expect(
      (await load.loadOrganization(db, OTHER)).organizationItems.map(
        (i) => i.id,
      ),
    ).toEqual([OTHER_SECRET, OTHER_CONN]);

    const planned = plan.planOrganization(input, {
      linksOrganizationItems: true,
    });
    expect(planned.refusals).toEqual([]);
    expect(planned.moves.map((m) => [m.workspaceId, m.sharedItemIds])).toEqual([
      [WS, [ORG_SECRET]],
      [WS_SPLIT, []],
    ]);
    expect(planned.unlinkedOrganizationItemIds).toEqual([
      ORG_CONN,
      ORG_SECRET_UNUSED,
    ]);

    // A build that can write such a row, and is not asked to, plans
    // without it, refuses, and writes nothing.
    await onABuildThatCanGiveItems();
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(summary.organizations).toEqual([
      { organizationId: ORG, outcome: "refused" },
    ]);
    expect(lines).toContain(
      `org ${ORG}: not supported yet: organization credentials: ${ORG_CONN} ${ORG_SECRET} ${ORG_SECRET_UNUSED}`,
    );
    expect(await snapshot()).toBe(before);
  });

  it("a build that cannot give a vault an organization's item: the apply stops on a plan that names one with nothing written, and the run, asked to give them, leaves them unused instead", async () => {
    const ORG_SECRET = `${P}secret-org`;
    await db.secret.create({
      data: {
        id: ORG_SECRET,
        name: ORG_SECRET,
        type: "generic",
        hostPattern: "org.vmove.example",
        scope: "organization",
        organizationId: ORG,
        encryptedValue: "sealed",
      },
    });
    for (const id of [A1, A2]) {
      await grants.setSecretGrant(
        { workspaceId: WS, organizationId: ORG },
        id,
        ORG_SECRET,
        null,
      );
    }
    const hooks = await import("../../providers/hooks/vault-move-hooks");
    expect(hooks.getVaultMoveHooks().linkItems ?? null).toBeNull();
    const linksBefore = await db.itemVaultLink.count();
    const before = await snapshot();

    // The apply, given a plan that names the item: it stops, and the
    // vaults, agents and rules it wrote first go with the transaction.
    const load = await import("./load");
    const plan = await import("./plan");
    const apply = await import("./apply");
    const options = { linksOrganizationItems: true };
    const planned = plan.planOrganization(
      await load.loadOrganization(db, ORG),
      options,
    );
    expect(planned.refusals).toEqual([]);
    expect(planned.moves.map((m) => [m.workspaceId, m.sharedItemIds])).toEqual([
      [WS, [ORG_SECRET]],
      [WS_SPLIT, []],
    ]);
    await expect(
      apply.applyOrganizationPlan(planned, randomUUID(), [], options),
    ).rejects.toThrow(
      "vault-move: this build cannot give a vault an organization item",
    );
    expect(await snapshot()).toBe(before);
    expect(await db.itemVaultLink.count()).toBe(linksBefore);

    // The run, asked to give them: this build cannot, so it moves the
    // organization without the item and writes no such row.
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
      linkOrganizationItems: true,
    });
    expect(summary.organizations).toEqual([
      { organizationId: ORG, outcome: "moved" },
    ]);
    expect(summary.linksOrganizationItems).toBe(false);
    expect(summary.leavesOrganizationItems).toBe(true);
    expect(lines).toContain(`org ${ORG}: ${UNUSED}: ${ORG_SECRET}`);
    expect(lines.join("\n")).not.toContain("is given the organization's items");
    expect(run.summaryLines(summary).join("\n")).not.toContain(
      "rows that give a vault",
    );
    expect(run.summaryLines(summary)).toContain(`${UNUSED}: 1`);
    expect(await db.itemVaultLink.count()).toBe(linksBefore);
  });

  it("an agent without a profile row is not attached while its vault borrows a key from elsewhere", async () => {
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    const BORROWER = `${P}conn-borrower`;
    await db.appConnection.create({
      data: {
        id: BORROWER,
        provider: "gmail",
        scope: "workspace",
        status: "connected",
        workspaceId: WS_LINKED,
        label: BORROWER,
        sourceConnectionId: CONN,
      },
    });
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(await snapshot()).toBe(before);
    expect(run.exitCodeOf(summary)).toBe(1);
    expect(lines).toContain(
      `org ${ORG}: not supported yet: borrowed key: ${BORROWER}`,
    );
    expect(
      await db.agentProfile.findUnique({ where: { agentId: ROWLESS } }),
    ).toBeNull();
  });

  it("a rule that is off and names the agent is rewritten, and listed under its own heading in the dry run and the apply", async () => {
    const profileId = await linkedProfile();
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    const { randomUUID } = await import("node:crypto");
    const logicalId = randomUUID();
    for (const status of ["draft", "published"]) {
      await db.policyRuleV2.create({
        data: {
          scope: "workspace",
          workspaceId: WS_LINKED,
          status,
          generation: status === "draft" ? 0 : 1,
          logicalId,
          priority: 1,
          enabled: false,
          source: "custom",
          name: "a block that is off",
          action: "block",
          // It names the agent and the vault's profile: rewritten, it names
          // the profile once.
          identities: { create: [{ agentId: ROWLESS }, { profileId }] },
          targets: {
            create: [{ kind: "network", hostPattern: "api.vmove.example" }],
          },
        },
      });
    }
    const off = await db.policyRuleV2.findFirstOrThrow({
      where: { workspaceId: WS_LINKED, status: "draft", logicalId },
      select: { id: true },
    });
    const heading = `org ${ORG}: rules that are off, rewritten to a vault (turned on, one applies to every agent of its vault):`;
    const listed = `org ${ORG}:   rule ${off.id} (workspace): vaults ${WS_LINKED}`;
    const before = await linkedDecisions(ROWLESS);
    const untouched = await snapshot();

    const dryLines: string[] = [];
    const dry = await run.runVaultMove({
      apply: false,
      print: (l) => dryLines.push(l),
      organizationIds: [ORG],
    });
    expect(await snapshot()).toBe(untouched);
    expect(dryLines.indexOf(listed)).toBe(dryLines.indexOf(heading) + 1);
    expect(dryLines.indexOf(heading)).toBeGreaterThanOrEqual(0);
    expect(dry.offRulesRewritten).toBe(1);

    const lines: string[] = [];
    const applied = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(lines.indexOf(heading)).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf(listed)).toBe(lines.indexOf(heading) + 1);
    expect(applied.offRulesRewritten).toBe(1);
    expect(run.summaryLines(applied)).toContain(
      "of those, rules that are off: 1",
    );
    // Still off, and it names the vault's profile, not the agent.
    const after = await db.policyRuleV2.findUniqueOrThrow({
      where: { id: off.id },
      select: {
        enabled: true,
        identities: { select: { agentId: true, profileId: true } },
      },
    });
    expect(after).toEqual({
      enabled: false,
      identities: [{ agentId: null, profileId }],
    });
    expect(await linkedDecisions(ROWLESS)).toEqual(before);
    expect(
      await db.dataMoveOrigin.count({
        where: { organizationId: ORG, kind: "rule", sourceId: off.id },
      }),
    ).toBe(1);

    // A rule that is on is not under the heading.
    expect(lines.filter((l) => l.includes("  rule "))).toEqual([listed]);
  });

  it("a move with no rule that is off prints no such heading", async () => {
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(lines.filter((l) => l.includes("rules that are off"))).toEqual([]);
    expect(summary.offRulesRewritten).toBe(0);
  });

  it("attaching touches only its own organization's vault", async () => {
    // The same shape in both organizations: only ORG is asked for.
    const { vaultAccessProfileCreate } =
      await import("../access-profile-service");
    const FOREIGN = `${P}rowless-foreign`;
    await db.workspace.update({
      where: { id: WS_OTHER },
      data: { accessProfile: vaultAccessProfileCreate(OTHER) },
    });
    await db.agentProfile.create({
      data: {
        agentId: O1,
        organizationId: OTHER,
        profileId: (
          await db.accessProfileVault.findFirstOrThrow({
            where: { vaultId: WS_OTHER },
          })
        ).profileId,
      },
    });
    await agent(FOREIGN, WS_OTHER, new Date(Date.UTC(2026, 0, 3)));
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    const summary = await run.runVaultMove({
      apply: true,
      print: () => {},
      organizationIds: [ORG],
    });
    expect(summary.agentsAttached).toBe(1);
    expect(
      await db.agentProfile.findUnique({ where: { agentId: FOREIGN } }),
    ).toBeNull();
    expect(
      await db.dataMoveOrigin.count({ where: { organizationId: OTHER } }),
    ).toBe(0);
    const row = await db.agentProfile.findUniqueOrThrow({
      where: { agentId: ROWLESS },
    });
    expect(row.organizationId).toBe(ORG);
  });

  it("another organization's agent without a profile row is never in this organization's plan or report", async () => {
    // OTHER's vault holds the agent with no profile row. ORG has none, so
    // ORG's plan must find nothing to attach and name no foreign id.
    const { vaultAccessProfileCreate } =
      await import("../access-profile-service");
    const FOREIGN = `${P}rowless-foreign`;
    await db.workspace.update({
      where: { id: WS_OTHER },
      data: { accessProfile: vaultAccessProfileCreate(OTHER) },
    });
    await db.agentProfile.create({
      data: {
        agentId: O1,
        organizationId: OTHER,
        profileId: (
          await db.accessProfileVault.findFirstOrThrow({
            where: { vaultId: WS_OTHER },
          })
        ).profileId,
      },
    });
    await agent(FOREIGN, WS_OTHER, new Date(Date.UTC(2026, 0, 3)));
    // The read itself, for ORG: no vault of OTHER, no agent of OTHER. The
    // first call is the fenced read alone, which the plan's own matching
    // against ORG's workspaces would otherwise hide.
    const load = await import("./load");
    expect(await load.rowlessAgentsInVaults(db, ORG)).toEqual([]);
    expect(await load.rowlessAgentsInVaults(db, OTHER)).toEqual([
      { id: FOREIGN, workspaceId: WS_OTHER },
    ]);
    const input = await load.loadOrganization(db, ORG);
    expect(input.vaultsWithRowless).toEqual([]);
    expect(JSON.stringify(input)).not.toContain(FOREIGN);
    expect(JSON.stringify(input)).not.toContain(WS_OTHER);

    for (const apply of [false, true]) {
      const before = await snapshot();
      const lines: string[] = [];
      const summary = await run.runVaultMove({
        apply,
        print: (l) => lines.push(l),
        organizationIds: [ORG],
      });
      expect(lines.filter((l) => l.includes(FOREIGN))).toEqual([]);
      expect(lines.filter((l) => l.includes(WS_OTHER))).toEqual([]);
      expect(lines.filter((l) => l.includes("attach to vault"))).toEqual([]);
      expect(summary.agentsAttached).toBe(0);
      // Only what the dry run or the apply does to ORG's own workspaces.
      if (!apply) expect(await snapshot()).toBe(before);
    }
    expect(
      await db.agentProfile.findUnique({ where: { agentId: FOREIGN } }),
    ).toBeNull();
    expect(
      await db.dataMoveOrigin.count({ where: { organizationId: OTHER } }),
    ).toBe(0);
    // The same read for OTHER does see its own agent.
    const own = await load.loadOrganization(db, OTHER);
    expect(own.vaultsWithRowless.map((v) => v.agentIds)).toEqual([[FOREIGN]]);
  });

  it("the read of a vault's borrowed keys is held to its organization", async () => {
    // A connection of ORG's vault that borrows a key from another of
    // ORG's workspaces.
    const BORROWER = `${P}conn-borrower`;
    await db.appConnection.create({
      data: {
        id: BORROWER,
        provider: "gmail",
        scope: "workspace",
        status: "connected",
        workspaceId: WS_LINKED,
        label: BORROWER,
        sourceConnectionId: CONN,
      },
    });
    const load = await import("./load");
    // Asked for as OTHER, ORG's vault holds no borrowed key.
    expect(await load.borrowedFromElsewhere(db, OTHER, WS_LINKED)).toEqual([]);
    // Asked for as ORG, it holds its own: the answer above is the fence
    // and nothing else.
    expect(await load.borrowedFromElsewhere(db, ORG, WS_LINKED)).toEqual([
      BORROWER,
    ]);
  });

  it("turning grants off is held to the organization, and stops when a row is missing", async () => {
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    await seedLinked({ agentId: ROWLESS }, "api.vmove.example", 2);
    const grant = await db.policyRuleV2.findFirstOrThrow({
      where: { workspaceId: WS_LINKED, status: "draft", source: "grant" },
      select: { id: true },
    });
    const apply = await import("./apply");
    const base: { scope: "workspace"; workspaceId: string } = {
      scope: "workspace",
      workspaceId: WS_LINKED,
    };
    const enabled = async () =>
      (await db.policyRuleV2.findUniqueOrThrow({ where: { id: grant.id } }))
        .enabled;
    const turnOff = (organizationId: string, ids: string[]) =>
      db.$transaction((tx) =>
        apply.disableGrants(tx, organizationId, base, ids),
      );

    // As another organization the row of ORG's vault is not found: the
    // write stops and the grant stays on.
    await expect
      .soft(turnOff(OTHER, [grant.id]), "as another organization")
      .rejects.toBeInstanceOf(apply.PlanChangedError);
    expect.soft(await enabled(), "the grant is still on").toBe(true);
    if (!(await enabled())) return;

    // A row the plan named that is not there: the write stops, and the
    // row that is there is not turned off either.
    await expect
      .soft(
        turnOff(ORG, [grant.id, `${P}no-such-rule`]),
        "a named row is missing",
      )
      .rejects.toBeInstanceOf(apply.PlanChangedError);
    expect.soft(await enabled(), "nothing was turned off").toBe(true);
    if (!(await enabled())) return;

    // As its own organization, with the rows that exist, it goes
    // through: the stops above are the fence and the count.
    expect(await turnOff(ORG, [grant.id])).toBe(1);
    expect(await enabled()).toBe(false);
  });

  it("a later rule that cannot meet a grant moves, and every decision stays", async () => {
    // Connection grants only: a grant on CONN and a late block on CONN2
    // can never decide one request (one winning connection per request).
    // A secret grant would count as overlapping, which is the safe answer.
    const CONN2 = `${P}conn-2`;
    await db.appConnection.create({
      data: {
        id: CONN2,
        provider: "gmail",
        scope: "workspace",
        status: "connected",
        workspaceId: WS,
        label: CONN2,
      },
    });
    for (const id of [A1, A2]) {
      await grants.setConnectionGrant(
        { workspaceId: WS, organizationId: ORG },
        id,
        CONN,
        { access: "full" },
        null,
      );
    }
    const tail = await db.policyRuleV2.aggregate({
      where: { workspaceId: WS, status: "draft" },
      _max: { priority: true },
    });
    const { randomUUID } = await import("node:crypto");
    const logicalId = randomUUID();
    const gen = await db.policyRuleV2.aggregate({
      where: { workspaceId: WS, status: "published" },
      _max: { generation: true },
    });
    for (const status of ["draft", "published"]) {
      await db.policyRuleV2.create({
        data: {
          scope: "workspace",
          workspaceId: WS,
          status,
          generation: status === "draft" ? 0 : (gen._max.generation ?? 1),
          logicalId,
          priority: (tail._max.priority ?? 0) + 1,
          source: "custom",
          name: "late block on another connection",
          action: "block",
          targets: {
            create: [
              {
                kind: "connection",
                appConnection: { connect: { id: CONN2 } },
              },
            ],
          },
        },
      });
    }
    const onConn2 = {
      path: "/gmail/v1/users/me/messages",
      method: "GET",
      winner: CONN2,
    };
    const view = async () => ({
      all: await decisions(ORG, WS, [A1, A2]),
      conn2: [
        await decide(ORG, WS, A1, onConn2),
        await decide(ORG, WS, A2, onConn2),
      ],
    });
    const before = await view();
    // The late rule does decide something, so "the same" is not vacuous.
    expect(before.conn2).toEqual([
      expect.objectContaining({ action: "block" }),
      expect.objectContaining({ action: "block" }),
    ]);
    const lateBefore = await db.policyRuleV2.findFirstOrThrow({
      where: { workspaceId: WS, status: "draft", logicalId },
      select: { priority: true },
    });
    const firstGrant = await db.policyRuleV2.aggregate({
      where: { workspaceId: WS, status: "draft", source: "grant" },
      _min: { priority: true },
    });
    expect(lateBefore.priority).toBeGreaterThan(firstGrant._min.priority ?? 0);
    const lines: string[] = [];
    const summary = await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(lines.filter((l) => l.includes("rules after a grant"))).toEqual([]);
    expect(summary.organizations).toEqual([
      { organizationId: ORG, outcome: "moved" },
    ]);
    // The late rule now sits ahead of the permissions, and decides the same.
    const published = await db.policyRuleV2.aggregate({
      where: { workspaceId: WS, status: "published" },
      _max: { generation: true },
    });
    const now = {
      workspaceId: WS,
      status: "published",
      generation: published._max.generation ?? 0,
      enabled: true,
    };
    const lateAfter = await db.policyRuleV2.findFirstOrThrow({
      where: { ...now, logicalId },
      select: { priority: true },
    });
    const firstPermission = await db.policyRuleV2.aggregate({
      where: { ...now, source: "permission" },
      _min: { priority: true },
      _count: true,
    });
    expect(firstPermission._count).toBeGreaterThan(0);
    expect(lateAfter.priority).toBeLessThan(firstPermission._min.priority ?? 0);
    expect(await view()).toEqual(before);
    await db.policyRuleV2.deleteMany({ where: { workspaceId: WS } });
    await db.appConnection.delete({ where: { id: CONN2 } });
  });

  it("a workspace rule naming agents is rewritten to their vault, and decides the same", async () => {
    await seedSameAccess();
    const { randomUUID } = await import("node:crypto");
    // A workspace custom rule naming A1 and A2. The same shape at the
    // organization exists in older data too, and refuses the organization:
    // see the next test. It
    // is seeded directly because `/v1` no longer writes agent identities
    // there. Draft and published agree.
    const seedRule = async (
      base:
        | { scope: "organization"; organizationId: string }
        | { scope: "workspace"; workspaceId: string },
      host: string,
      priority: number,
    ) => {
      const logicalId = randomUUID();
      const gen = await db.policyRuleV2.aggregate({
        where: { ...base, status: "published" },
        _max: { generation: true },
      });
      const ids: string[] = [];
      for (const status of ["draft", "published"]) {
        const r = await db.policyRuleV2.create({
          data: {
            ...base,
            status,
            generation: status === "draft" ? 0 : (gen._max.generation ?? 1),
            logicalId,
            priority,
            source: "custom",
            name: "block two agents",
            action: "block",
            identities: { create: [{ agentId: A1 }, { agentId: A2 }] },
            targets: { create: [{ kind: "network", hostPattern: host }] },
          },
        });
        ids.push(r.id);
      }
      return ids;
    };
    // Before every grant, so the order is unchanged by the move.
    const wsIds = await seedRule(
      { scope: "workspace", workspaceId: WS },
      "api.vmove.example",
      0,
    );
    const before = await decisions(ORG, WS, [A1, A2]);
    expect(before[A1]?.[5]).toMatchObject({ action: "block" });
    const summary = await run.runVaultMove({
      apply: true,
      print: () => {},
      organizationIds: [ORG],
    });
    expect(summary.organizations).toEqual([
      { organizationId: ORG, outcome: "moved" },
    ]);
    expect(summary.rulesRewritten).toBe(1);
    expect(await decisions(ORG, WS, [A1, A2])).toEqual(before);
    // One profile identity each, no agent identity left on a live rule.
    const link = await db.accessProfileVault.findFirstOrThrow({
      where: { vaultId: WS },
    });
    for (const status of ["draft", "published"]) {
      for (const base of [{ scope: "workspace", workspaceId: WS }]) {
        const gen = await db.policyRuleV2.aggregate({
          where: { ...base, status },
          _max: { generation: true },
        });
        const rows = await db.policyRuleV2.findMany({
          where: {
            ...base,
            status,
            generation: gen._max.generation ?? 0,
            enabled: true,
            name: "block two agents",
          },
          include: { identities: true },
        });
        expect(rows.length, `${status} ${base.scope}`).toBeGreaterThan(0);
        for (const r of rows) {
          expect(r.identities.map((i) => i.profileId)).toEqual([
            link.profileId,
          ]);
        }
      }
    }
    // Recorded, source = target = the rule.
    const rewritten = await db.dataMoveOrigin.findMany({
      where: {
        organizationId: ORG,
        kind: "rule",
        sourceId: { in: [wsIds[0] ?? ""] },
      },
    });
    expect(rewritten.every((r) => r.sourceId === r.targetId)).toBe(true);
    expect(rewritten).toHaveLength(1);
    // No organization rule names a vault after the move.
    expect(
      await db.policyRuleIdentity.count({
        where: {
          profileId: { not: null },
          rule: { scope: "organization", organizationId: ORG },
        },
      }),
    ).toBe(0);
  });

  it("an organization rule naming an agent refuses the organization, with the rule's id, nothing written, counted", async () => {
    await seedSameAccess();
    // Seeded directly: the product no longer writes an agent on an
    // organization rule, so only older rows have one.
    const named = await seedBlock(
      { scope: "organization", organizationId: ORG },
      "org-agents",
      [A1, A2],
    );
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await applyOrg(lines);
    expect(await snapshot()).toBe(before);
    expect(run.exitCodeOf(summary)).toBe(1);
    const reason = "not supported yet: an organization rule naming an agent";
    // Both rows are named: the live one the gateway reads, and the draft
    // one the next publish makes live.
    expect(lines).toContain(
      `org ${ORG}: ${reason}: ${[named.draftId, named.publishedId].sort().join(" ")}`,
    );
    expect(run.summaryLines(summary)).toContain(
      `refused, ${reason}: organizations 1, ids 2`,
    );
    // The rule still names its agents, and no vault.
    const identities = await db.policyRuleIdentity.findMany({
      where: { ruleId: { in: [named.draftId, named.publishedId] } },
    });
    expect(identities.map((i) => i.agentId).sort()).toEqual([A1, A1, A2, A2]);
    expect(identities.map((i) => i.profileId)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  it("a live organization rule naming an agent refuses the organization when the draft no longer holds it, nothing written", async () => {
    await seedSameAccess();
    const named = await seedBlock(
      { scope: "organization", organizationId: ORG },
      "org-agents",
      [A1, A2],
    );
    // Someone deleted the rule in the draft and did not publish. The
    // gateway still reads the published row, and it still blocks A1 and A2.
    await db.policyRuleV2.delete({ where: { id: named.draftId } });
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await applyOrg(lines);
    expect(await snapshot()).toBe(before);
    expect(run.exitCodeOf(summary)).toBe(1);
    const reason = "not supported yet: an organization rule naming an agent";
    // The live row is named: it is the only one left.
    expect(lines).toContain(`org ${ORG}: ${reason}: ${named.publishedId}`);
    expect(lines).toContain(`org ${ORG}: refused: unpublished draft: ${ORG}`);
    expect(run.summaryLines(summary)).toContain(
      `refused, ${reason}: organizations 1, ids 1`,
    );
    // No agent got a profile row, so the live rule still matches both.
    expect(
      await db.agentProfile.count({ where: { agentId: { in: [A1, A2] } } }),
    ).toBe(0);
    expect(
      (
        await db.policyRuleIdentity.findMany({
          where: { ruleId: named.publishedId },
        })
      )
        .map((i) => i.agentId)
        .sort(),
    ).toEqual([A1, A2]);
  });

  it("an organization rule naming only an agent of another organization does not refuse this one", async () => {
    await seedSameAccess();
    await seedBlock({ scope: "organization", organizationId: OTHER }, "x", [
      O1,
    ]);
    const summary = await applyOrg();
    expect(run.exitCodeOf(summary)).toBe(0);
    expect(summary.workspacesMoved).toBeGreaterThan(0);
  });

  it("a grant already off is neither disabled again nor recorded", async () => {
    await seedSameAccess();
    // The same grant off for both agents, so they still share a key.
    const offRows = await db.policyRuleV2.findMany({
      where: {
        workspaceId: WS,
        status: "draft",
        source: "grant",
        name: { endsWith: ": all other reads" },
      },
    });
    expect(offRows).toHaveLength(2);
    await db.policyRuleV2.updateMany({
      where: {
        workspaceId: WS,
        logicalId: { in: offRows.map((r) => r.logicalId) },
      },
      data: { enabled: false },
    });
    const enabledBefore = await db.policyRuleV2.count({
      where: {
        workspaceId: WS,
        status: "draft",
        source: "grant",
        enabled: true,
      },
    });
    const summary = await run.runVaultMove({
      apply: true,
      print: () => {},
      organizationIds: [ORG],
    });
    expect(summary.grantsDisabled).toBe(enabledBefore);
    expect(
      await db.dataMoveOrigin.count({
        where: { sourceId: { in: offRows.map((r) => r.id) } },
      }),
    ).toBe(0);
  });

  it("each record kind names a table whose primary key is the id", async () => {
    const { KINDS_WRITTEN_BY_MOVE, MOVE_RECORD_KINDS, moveRecordTable } =
      await import("./record");
    const { moveRecordSourceTable } = await import("./record");
    for (const kind of MOVE_RECORD_KINDS) {
      const table = moveRecordTable(kind);
      if (table === null) {
        // Only a build without the table may leave it unnamed.
        expect(KINDS_WRITTEN_BY_MOVE).not.toContain(kind);
        continue;
      }
      // Both ids of a record are primary keys: the target's table and the
      // source's, which differ for an item that became the organization's.
      for (const side of [table, moveRecordSourceTable(kind) ?? ""]) {
        const pk = await db.$queryRaw<{ column_name: string }[]>`
          SELECT k.column_name FROM information_schema.table_constraints c
            JOIN information_schema.key_column_usage k
              ON k.constraint_name = c.constraint_name AND k.table_name = c.table_name
           WHERE c.table_name = ${side} AND c.constraint_type = 'PRIMARY KEY'`;
        expect(
          pk.map((r) => r.column_name),
          `${kind} ${side}`,
        ).toEqual(["id"]);
      }
    }
  });

  it("refuses an unpublished draft", async () => {
    await seedSameAccess();
    await db.policyRuleV2.updateMany({
      where: { workspaceId: WS, status: "draft", source: "grant" },
      data: { name: "edited, not published" },
    });
    const lines: string[] = [];
    await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(lines).toContain(`org ${ORG}: refused: unpublished draft: ${WS}`);
  });

  it("a vault write during the open move waits, then completes, with no deadlock", async () => {
    await seedSameAccess();
    const { lockOrganization } = await import("./apply");
    const { withVaultPolicyTx } = await import("../permission-service");
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const order: string[] = [];
    const move = db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
        await lockOrganization(tx, ORG, [WS, WS_SPLIT]);
        locked();
        await held;
        order.push("move commits");
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const write = withVaultPolicyTx(WS, null, async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
      order.push("write runs");
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(order).toEqual([]);
    release();
    await Promise.all([move, write]);
    expect(order).toEqual(["move commits", "write runs"]);
  });

  it("a rule after a grant is refused, the order would change", async () => {
    await seedSameAccess();
    const tail = await db.policyRuleV2.aggregate({
      where: { workspaceId: WS, status: "draft" },
      _max: { priority: true },
    });
    const { randomUUID } = await import("node:crypto");
    const logicalId = randomUUID();
    const gen = await db.policyRuleV2.aggregate({
      where: { workspaceId: WS, status: "published" },
      _max: { generation: true },
    });
    const ids: string[] = [];
    for (const status of ["draft", "published"]) {
      const r = await db.policyRuleV2.create({
        data: {
          scope: "workspace",
          workspaceId: WS,
          status,
          generation: status === "draft" ? 0 : (gen._max.generation ?? 1),
          logicalId,
          priority: (tail._max.priority ?? 0) + 1,
          source: "custom",
          name: "late block",
          action: "block",
          targets: { create: [{ kind: "network", hostPattern: GMAIL }] },
        },
      });
      ids.push(r.id);
    }
    const lines: string[] = [];
    await run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(
      lines.some((l) =>
        l.startsWith(`org ${ORG}: refused: rules after a grant:`),
      ),
    ).toBe(true);
  });

  // ── A workspace whose agents fall into several groups ──────────────────

  const A3 = `${P}a3`;
  const CONN2 = `${P}conn-2`;
  const SECRET2 = `${P}secret-2`;
  const KEY = `${P}key`;
  const BOT_NAME = "Research Bot";
  const SCOPE = { workspaceId: WS, organizationId: ORG };
  const CUSTOM_ACCESS: ConnectionGrantRequest = {
    access: "custom",
    allow: ["create_draft"],
    ask: [],
    otherReads: "allow",
    otherWrites: "ask",
  };

  /** A rule on one host, draft and published alike, before every grant:
   * a block at priority 0 unless `over` says otherwise. */
  const seedBlock = async (
    base:
      | { scope: "organization"; organizationId: string }
      | { scope: "workspace"; workspaceId: string },
    name: string,
    agentIds: string[],
    over: { action?: string; priority?: number; host?: string } = {},
  ) => {
    const logicalId = randomUUID();
    const gen = await db.policyRuleV2.aggregate({
      where: { ...base, status: "published" },
      _max: { generation: true },
    });
    const ids: string[] = [];
    for (const status of ["draft", "published"]) {
      const r = await db.policyRuleV2.create({
        data: {
          ...base,
          status,
          generation: status === "draft" ? 0 : (gen._max.generation ?? 1),
          logicalId,
          priority: over.priority ?? 0,
          source: "custom",
          name,
          action: over.action ?? "block",
          identities: { create: agentIds.map((agentId) => ({ agentId })) },
          targets: {
            create: [
              { kind: "network", hostPattern: over.host ?? `${name}.example` },
            ],
          },
        },
      });
      ids.push(r.id);
    }
    return { draftId: ids[0] ?? "", publishedId: ids[1] ?? "" };
  };

  /**
   * WS holds three agents in two groups. A1 and A3: all of CONN, and
   * SECRET. A2 ("Research Bot"): part of CONN2, and SECRET2. So A2 gets a
   * vault of its own, with CONN2 and SECRET2.
   */
  const seedTwoGroups = async () => {
    await agent(A3, WS, new Date(Date.UTC(2026, 0, 3)));
    await db.agent.update({ where: { id: A2 }, data: { name: BOT_NAME } });
    await db.appConnection.create({
      data: {
        id: CONN2,
        provider: "gmail",
        scope: "workspace",
        status: "connected",
        workspaceId: WS,
        label: CONN2,
      },
    });
    await db.secret.create({
      data: {
        id: SECRET2,
        name: SECRET2,
        type: "generic",
        hostPattern: "api2.vmove.example",
        scope: "workspace",
        workspaceId: WS,
        encryptedValue: "sealed",
      },
    });
    await seedOldKey({
      id: KEY,
      // The shape of an old key, built here. No other file builds it.
      key: `oc_${"f7".repeat(32)}`,
      userId: OWNER,
      organizationId: ORG,
      workspaceId: WS,
    });
    for (const id of [A1, A3]) {
      await grants.setConnectionGrant(
        SCOPE,
        id,
        CONN,
        { access: "full" },
        null,
      );
      await grants.setSecretGrant(SCOPE, id, SECRET, null);
    }
    await grants.setConnectionGrant(SCOPE, A2, CONN2, CUSTOM_ACCESS, null);
    await grants.setSecretGrant(SCOPE, A2, SECRET2, null);
  };

  /** The two groups, and rules other than grants in the workspace. */
  const seedTwoGroupsWithRules = async () => {
    await seedTwoGroups();
    const ws: { scope: "workspace"; workspaceId: string } = {
      scope: "workspace",
      workspaceId: WS,
    };
    return {
      everyone: await seedBlock(ws, "everyone", []),
      onlyA2: await seedBlock(ws, "only-a2", [A2]),
      allThree: await seedBlock(ws, "all-three", [A1, A2, A3]),
    };
  };

  const SPLIT_REQUESTS = [
    ...REQUESTS,
    { path: "/gmail/v1/users/me/messages", method: "GET", winner: CONN2 },
    { path: "/gmail/v1/users/me/drafts", method: "POST", winner: CONN2 },
    { path: "/gmail/v1/users/me/messages/send", method: "POST", winner: CONN2 },
    { path: "/gmail/v1/users/me/history", method: "DELETE", winner: CONN2 },
    { path: "/x", method: "GET", host: "api2.vmove.example" },
    { path: "/x", method: "GET", host: "everyone.example" },
    { path: "/x", method: "GET", host: "only-a2.example" },
    { path: "/x", method: "GET", host: "all-three.example" },
    { path: "/x", method: "GET", host: "org-a2.example" },
    { path: "/x", method: "GET", host: "gain.example" },
  ];

  /** One agent's decisions, read in the vault it is in. */
  const decideAll = async (workspaceId: string, agentId: string) => {
    const out: Decision[] = [];
    for (const req of SPLIT_REQUESTS) {
      out.push(await decide(ORG, workspaceId, agentId, req));
    }
    return out;
  };

  /** The vaults of ORG the seed did not make. */
  const madeVaults = () =>
    db.workspace.findMany({
      where: { organizationId: ORG, id: { notIn: WORKSPACES } },
      include: { accessProfile: true },
      orderBy: { name: "asc" },
    });

  const madeVault = async () => {
    const made = await madeVaults();
    expect(made).toHaveLength(1);
    const vault = made[0];
    const profileId = vault?.accessProfile?.profileId;
    if (!vault || !profileId) throw new Error("no new vault");
    return { id: vault.id, profileId, vault };
  };

  const applyOrg = (lines: string[] = []) =>
    run.runVaultMove({
      apply: true,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });

  it(
    "a workspace whose agents differ is split, and every agent decides as before in its own vault",
    async () => {
      const rules = await seedTwoGroupsWithRules();
      const before: Record<string, Decision[]> = {
        [A1]: await decideAll(WS, A1),
        [A2]: await decideAll(WS, A2),
        [A3]: await decideAll(WS, A3),
      };
      // The seed is not vacuous: every agent was decided for, the two
      // groups decide differently, and the rules naming A2 block A2 alone.
      for (const id of [A1, A2, A3]) {
        expect(before[id], id).toHaveLength(SPLIT_REQUESTS.length);
      }
      expect(before[A1]).toEqual(before[A3]);
      expect(before[A2]).not.toEqual(before[A1]);
      const at = (host: string) =>
        SPLIT_REQUESTS.findIndex((r) => "host" in r && r.host === host);
      for (const host of ["only-a2.example"]) {
        expect(before[A2]?.[at(host)], host).toMatchObject({ action: "block" });
        expect(before[A1]?.[at(host)], host).not.toMatchObject({
          action: "block",
        });
      }
      for (const id of [A1, A2, A3]) {
        expect(before[id]?.[at("everyone.example")]).toMatchObject({
          action: "block",
        });
        expect(before[id]?.[at("all-three.example")]).toMatchObject({
          action: "block",
        });
      }

      const lines: string[] = [];
      const summary = await applyOrg(lines);
      // Printed first on a failure: the reason the plan gave.
      expect(
        lines.filter((l) => /not supported|needs |malformed|refused/.test(l)),
      ).toEqual([]);
      expect(summary.organizations).toEqual([
        { organizationId: ORG, outcome: "moved" },
      ]);
      expect(summary.vaultsMade).toBe(1);
      expect(summary.itemsMoved).toBe(2);
      // WS's three and WS_SPLIT's two.
      expect(summary.agentsMoved).toBe(5);

      const made = await madeVault();
      expect(lines).toContain(`org ${ORG}: new vault ${WS}#2 is ${made.id}`);
      // Named after its one agent.
      expect(made.vault.name).toBe(BOT_NAME);
      expect(made.vault.slug).toBe("research-bot");
      expect(made.vault.accessProfile?.organizationId).toBe(ORG);
      // Every table that holds a vault's id, from the catalog: the new
      // vault is named only by its own profile link and by what moved into
      // it. So it has no key of its own, and no row that would share it
      // with anyone.
      const holders = await db.$queryRaw<
        { table_name: string; column_name: string }[]
      >`
      SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND column_name IN ('vault_id', 'workspace_id')
       ORDER BY table_name`;
      expect(holders.length).toBeGreaterThan(4);
      const naming: string[] = [];
      for (const { table_name: table, column_name: column } of holders) {
        expect(table).toMatch(/^[a-z_0-9]+$/);
        const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(
          `SELECT count(*) AS n FROM "${table}" WHERE "${column}" = $1`,
          made.id,
        );
        if ((rows[0]?.n ?? 0n) > 0n) naming.push(table);
      }
      expect(naming).toEqual([
        "access_profile_vaults",
        "agents",
        "app_connections",
        "policy_rules",
        "secrets",
      ]);
      // The workspace's key stays where it was: its row still reaches the
      // kept workspace and no other.
      expect(
        (
          await db.managingKey.findMany({
            where: { organizationId: ORG, createdVia: "migrated" },
            select: { id: true, legacyWorkspaceId: true },
          })
        ).map((k) => [k.id, k.legacyWorkspaceId]),
      ).toEqual([[KEY, WS]]);

      // Each agent, and each item only one group used, in its vault.
      const where = async (id: string) =>
        (await db.agent.findUniqueOrThrow({ where: { id } })).workspaceId;
      expect([await where(A1), await where(A2), await where(A3)]).toEqual([
        WS,
        made.id,
        WS,
      ]);
      const secretAt = async (id: string) =>
        (await db.secret.findUniqueOrThrow({ where: { id } })).workspaceId;
      const connAt = async (id: string) =>
        (await db.appConnection.findUniqueOrThrow({ where: { id } }))
          .workspaceId;
      expect([await secretAt(SECRET), await secretAt(SECRET2)]).toEqual([
        WS,
        made.id,
      ]);
      expect([await connAt(CONN), await connAt(CONN2)]).toEqual([WS, made.id]);
      const { agentVaultMismatches } = await import("../vault-move");
      expect(await agentVaultMismatches(db, [ORG])).toEqual([]);
      expect(
        (await db.agentProfile.findUniqueOrThrow({ where: { agentId: A2 } }))
          .profileId,
      ).toBe(made.profileId);

      // The proof: nothing any agent may do changed.
      expect(await decideAll(WS, A1)).toEqual(before[A1]);
      expect(await decideAll(WS, A3)).toEqual(before[A3]);
      expect(await decideAll(made.id, A2)).toEqual(before[A2]);

      // No rule that is on names an agent any more, in either vault or at
      // the organization, in the draft or in what the gateway reads.
      const kept = await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: WS },
      });
      const loaders = await import("../policy-simulate/load-rules");
      const liveRules = async (
        base:
          | { scope: "organization"; organizationId: string }
          | { scope: "workspace"; workspaceId: string },
      ) => [
        ...(await loaders.loadRulesForSimulation(base, "published")),
        ...(await loaders.loadRulesForSimulation(base, "draft")),
      ];
      const profilesNamed = (rows: Awaited<ReturnType<typeof liveRules>>) => {
        const enabled = rows.filter((r) => r.enabled);
        expect(
          enabled.flatMap((r) => r.identities.map((i) => i.agentId)),
        ).toEqual(enabled.flatMap((r) => r.identities.map(() => null)));
        return [
          ...new Set(
            rows.flatMap((r) =>
              r.identities.flatMap((i) => (i.profileId ? [i.profileId] : [])),
            ),
          ),
        ].sort();
      };
      // A vault's rules name its own profile, never the other vault's.
      expect(
        profilesNamed(await liveRules({ scope: "workspace", workspaceId: WS })),
      ).toEqual([kept.profileId]);
      expect(
        profilesNamed(
          await liveRules({ scope: "workspace", workspaceId: made.id }),
        ),
      ).toEqual([made.profileId]);
      // No organization rule names a vault: one that named an agent would
      // have refused the organization.
      expect(
        profilesNamed(
          await liveRules({ scope: "organization", organizationId: ORG }),
        ),
      ).toEqual([]);

      // The rule naming only A2 is in A2's vault, on its profile, and gone
      // from the workspace in every generation it keeps.
      const named = async (workspaceId: string, name: string) =>
        db.policyRuleV2.findMany({
          where: { workspaceId, name },
          include: { identities: true },
        });
      expect(await named(WS, "only-a2")).toEqual([]);
      const copies = await named(made.id, "only-a2");
      expect(copies.map((r) => r.status).sort()).toEqual([
        "draft",
        "published",
      ]);
      for (const r of copies) {
        expect(r.identities.map((i) => [i.agentId, i.profileId])).toEqual([
          [null, made.profileId],
        ]);
      }
      // The rule for everyone is in both, still naming no one.
      for (const workspaceId of [WS, made.id]) {
        const rows = await named(workspaceId, "everyone");
        expect(rows.length, workspaceId).toBeGreaterThan(0);
        expect(rows.flatMap((r) => r.identities)).toEqual([]);
      }
      // A2's grant rows went with it, off.
      const a2Grants = await db.policyRuleV2.findMany({
        where: {
          source: "grant",
          status: "draft",
          identities: { some: { agentId: A2 } },
        },
      });
      expect(a2Grants.length).toBeGreaterThan(0);
      expect(a2Grants.map((r) => [r.workspaceId, r.enabled])).toEqual(
        a2Grants.map(() => [made.id, false]),
      );
      // No row of the workspace, in any generation, names only A2.
      expect(
        await db.policyRuleV2.count({
          where: {
            workspaceId: WS,
            identities: { some: { agentId: A2 }, every: { agentId: A2 } },
          },
        }),
      ).toBe(0);

      // The record: the new vault, what moved into it, the copied rule.
      const records = await db.dataMoveOrigin.findMany({
        where: { organizationId: ORG },
      });
      const recorded = (kind: string) =>
        records
          .filter((r) => r.kind === kind)
          .map((r) => `${r.sourceId}>${r.targetId}`)
          .sort();
      expect(recorded("vault")).toContain(`${WS}>${made.id}`);
      expect(recorded("secret")).toEqual([`${SECRET2}>${SECRET2}`]);
      expect(recorded("app_connection")).toEqual([`${CONN2}>${CONN2}`]);
      expect(recorded("agent")).toContain(`${A2}>${A2}`);
      const copyDraft = copies.find((r) => r.status === "draft");
      expect(recorded("rule")).toContain(
        `${rules.onlyA2.draftId}>${copyDraft?.id}`,
      );
      const { KINDS_WRITTEN_BY_MOVE } = await import("./record");
      for (const r of records) {
        expect(KINDS_WRITTEN_BY_MOVE).toContain(r.kind);
      }
      // The audit row counts the split.
      const audit = await db.auditLog.findMany({
        where: {
          organizationId: ORG,
          serviceActor: "vault-move",
          service: "workspace",
        },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]?.metadata).toMatchObject({
        vaultsMade: 1,
        itemsMoved: 2,
        rulesCopied: summary.rulesCopied,
      });

      // A rerun writes nothing.
      const after = await snapshot();
      const again = await applyOrg();
      expect(await snapshot()).toBe(after);
      expect(again.organizations.map((o) => o.outcome)).toEqual([
        "nothing to move",
      ]);
      expect(again.vaultsMade).toBe(0);
    },
    DECIDE_LOOP_TIMEOUT_MS,
  );

  it("a deleted key moves with the only group that used it, stays deleted, still opens, and is never offered", async () => {
    await seedTwoGroups();
    const DELETED = `${P}secret-deleted`;
    const { getCrypto } = await import("../../providers/crypto.js");
    const { ciphertextOwner } = await import("../../lib/ciphertext-owners.js");
    const sealed = await getCrypto().encrypt(
      "deleted-value",
      ciphertextOwner("secret", ORG, DELETED),
    );
    await db.secret.create({
      data: {
        id: DELETED,
        name: DELETED,
        type: "generic",
        hostPattern: "deleted.vmove.example",
        scope: "workspace",
        workspaceId: WS,
        encryptedValue: sealed,
      },
    });
    // Granted while live, then deleted: the grant is what ties it to A2.
    await grants.setSecretGrant(SCOPE, A2, DELETED, null);
    const deletedAt = new Date(Date.UTC(2026, 10, 20));
    await db.secret.update({ where: { id: DELETED }, data: { deletedAt } });

    const lines: string[] = [];
    const summary = await applyOrg(lines);
    expect(
      lines.filter((l) => /not supported|needs |malformed|refused/.test(l)),
    ).toEqual([]);
    expect(summary.itemsMoved).toBe(3);
    const made = await madeVault();

    const row = await db.secret.findUniqueOrThrow({ where: { id: DELETED } });
    // Moved with A2, still deleted, at the same moment.
    expect(row.workspaceId).toBe(made.id);
    expect(row.deletedAt).toEqual(deletedAt);
    // Its owner is the organization and its own id, which a move keeps:
    // the stored value opens as it did, so a restore brings back a key
    // that works.
    expect(row.encryptedValue).not.toBeNull();
    expect(
      await getCrypto().decrypt(
        row.encryptedValue ?? "",
        ciphertextOwner("secret", ORG, DELETED),
      ),
    ).toBe("deleted-value");
    // Never offered for injection in either vault after the move.
    const { loadSecretHosts } = await import("../policy-simulate/secret-hosts");
    for (const vault of [WS, made.id]) {
      const hosts = await loadSecretHosts(ORG, vault);
      expect(hosts.byId.has(DELETED), vault).toBe(false);
    }
    // The gateway's own load, as SQL, for the new vault.
    const gateway = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM secrets
       WHERE vault_id = ${made.id} AND enabled AND deleted_at IS NULL`;
    expect(gateway.map((r) => r.id)).toEqual([SECRET2]);
  });

  it("the dry run of a split writes nothing, prints ids only, and counts what the apply does", async () => {
    const rules = await seedTwoGroupsWithRules();
    const before = await snapshot();
    const lines: string[] = [];
    const dry = await run.runVaultMove({
      apply: false,
      print: (l) => lines.push(l),
      organizationIds: [ORG],
    });
    expect(await snapshot()).toBe(before);
    expect(await madeVaults()).toEqual([]);
    const line = lines.find((l) =>
      l.startsWith(`org ${ORG}: new vault ${WS}#2 from ${WS}: agents ${A2}, `),
    );
    expect(line).toMatch(
      new RegExp(`secrets moved ${SECRET2}, connections moved ${CONN2}$`),
    );
    expect(lines).toContain(
      `org ${ORG}: API keys of ${WS} reach only the kept vault from now on: ${KEY}`,
    );
    expect(lines).toContain(
      `org ${ORG}: agents those keys no longer reach: ${A2}`,
    );
    expect(lines).toContain(
      `org ${ORG}: rules of ${WS} that named only agents now in a new vault, removed there (each new vault holds its copy): ${rules.onlyA2.draftId}`,
    );
    // No name of an agent, a vault or a rule, and no key's value.
    expect(lines.join("\n")).not.toMatch(/Research|research-bot|only-a2|oc_/);
    // This file installs no hook, as a build with no sharing rows: the
    // move says nothing about them.
    expect(lines.join("\n")).not.toContain("sharing row");
    expect(run.summaryLines(dry)).toContain("vaults made: 1");
    expect(run.summaryLines(dry)).toContain(
      "secrets and connections moved to a new vault: 2",
    );

    const applied = await applyOrg(lines);
    expect(lines.join("\n")).not.toContain("sharing row");
    expect(run.summaryLines(applied)).toContain(
      "sharing rows copied to a new vault: 0",
    );
    expect(
      await db.dataMoveOrigin.count({
        where: { organizationId: ORG, kind: "vault_access" },
      }),
    ).toBe(0);
    const counts: (keyof typeof dry & keyof MoveAuditCounts)[] = [
      "workspacesMoved",
      "vaultsMade",
      "itemsMoved",
      "rulesCopied",
      "agentsMoved",
      "permissionsWritten",
      "grantsDisabled",
      "rulesRewritten",
    ];
    for (const count of counts) {
      expect(applied[count], count).toBe(dry[count]);
    }
    expect(applied.rulesCopied).toBeGreaterThan(0);
  });

  it("rules that share a priority reach a new vault in the order they are live", async () => {
    await seedTwoGroups();
    const names = ["t0", "t1", "t2", "t3", "t4", "t5"];
    for (const name of names) {
      await seedBlock({ scope: "workspace", workspaceId: WS }, name, []);
    }
    // Rules that share a priority are read by their stable id, then by row
    // id: the engine's own order.
    const liveOrder = (
      await db.policyRuleV2.findMany({
        where: { workspaceId: WS, status: "published", name: { in: names } },
        orderBy: POLICY_RULE_ORDER,
        select: { name: true },
      })
    ).map((r) => r.name);
    expect(liveOrder).toHaveLength(names.length);
    await applyOrg();
    const made = await madeVault();
    for (const status of ["draft", "published"]) {
      const rows = await db.policyRuleV2.findMany({
        where: { workspaceId: made.id, status, name: { in: names } },
        orderBy: [{ priority: "asc" }, { id: "asc" }],
        select: { name: true, priority: true },
      });
      expect(
        rows.map((r) => r.name),
        status,
      ).toEqual(liveOrder);
      // Each its own place, so no later publish can reorder them.
      expect(new Set(rows.map((r) => r.priority)).size, status).toBe(
        names.length,
      );
    }
  });

  it(
    "after a split, deleting an agent that moved leaves no rule for everyone behind",
    async () => {
      await seedTwoGroupsWithRules();
      /** The names of the rules of ORG's vaults that name no one. */
      const forEveryone = async () => [
        ...new Set(
          (
            await db.policyRuleV2.findMany({
              where: {
                workspace: { organizationId: ORG },
                identities: { none: {} },
              },
              select: { name: true },
            })
          ).map((r) => r.name),
        ),
      ];
      const allowed = new Set(await forEveryone());
      expect(allowed.has("everyone")).toBe(true);
      expect(allowed.has("only-a2")).toBe(false);
      await applyOrg();
      const made = await madeVault();
      const kept = [await decideAll(WS, A1), await decideAll(WS, A3)];

      const { deleteAgent } = await import("../agent-service");
      await deleteAgent(made.id, A2);

      for (const name of await forEveryone()) {
        expect(allowed.has(name), name).toBe(true);
      }
      // And the agents that stayed decide as before.
      expect([await decideAll(WS, A1), await decideAll(WS, A3)]).toEqual(kept);
    },
    DECIDE_LOOP_TIMEOUT_MS,
  );

  it(
    "a rule removed with the agents that left: deleting each of them later changes no other agent, and the record names each copy",
    async () => {
      await seedTwoGroups();
      // A4 joins A2's group: the same grants.
      const A4 = `${P}a4`;
      await agent(A4, WS, new Date(Date.UTC(2026, 0, 4)));
      await grants.setConnectionGrant(SCOPE, A4, CONN2, CUSTOM_ACCESS, null);
      await grants.setSecretGrant(SCOPE, A4, SECRET2, null);
      const ws: { scope: "workspace"; workspaceId: string } = {
        scope: "workspace",
        workspaceId: WS,
      };
      // gain.example: allowed for A2 and A4 by a rule naming only them,
      // and blocked for everyone by the rule after it.
      const allow = await seedBlock(ws, "moved-allow", [A2, A4], {
        action: "allow",
        priority: -1,
        host: "gain.example",
      });
      await seedBlock(ws, "gain-block", [], { host: "gain.example" });
      const gain = SPLIT_REQUESTS.findIndex(
        (r) => "host" in r && r.host === "gain.example",
      );
      const before = {
        [A1]: await decideAll(WS, A1),
        [A3]: await decideAll(WS, A3),
        [A4]: await decideAll(WS, A4),
      };
      expect(before[A1][gain]).toMatchObject({ action: "block" });
      expect(before[A4][gain]).toMatchObject({ action: "allow" });

      const summary = await applyOrg();
      expect(run.exitCodeOf(summary)).toBe(0);
      const made = await madeVault();
      // The rule left the kept workspace, draft and published. Soft, so a
      // run where it stayed goes on to show what an agent would gain.
      expect
        .soft(
          await db.policyRuleV2.count({
            where: { workspaceId: WS, name: "moved-allow" },
          }),
          "rows of the removed rule left in the workspace",
        )
        .toBe(0);
      // The record ties the removed rule to its copy in the new vault.
      const copy = await db.policyRuleV2.findFirstOrThrow({
        where: { workspaceId: made.id, name: "moved-allow", status: "draft" },
        include: { identities: true },
      });
      expect(copy.identities.map((i) => i.profileId)).toEqual([made.profileId]);
      expect(
        (
          await db.dataMoveOrigin.findMany({
            where: { kind: "rule", sourceId: allow.draftId },
          })
        ).map((r) => r.targetId),
      ).toEqual([copy.id]);

      const { deleteAgent } = await import("../agent-service");
      await deleteAgent(made.id, A2);
      expect({
        [A1]: await decideAll(WS, A1),
        [A3]: await decideAll(WS, A3),
        [A4]: await decideAll(made.id, A4),
      }).toEqual(before);
      await deleteAgent(made.id, A4);
      // Left behind, the rule would name no one now, and allow everyone.
      const after = {
        [A1]: await decideAll(WS, A1),
        [A3]: await decideAll(WS, A3),
      };
      expect(after[A1][gain], "what A1 may do at gain.example").toEqual(
        before[A1][gain],
      );
      expect(after).toEqual({ [A1]: before[A1], [A3]: before[A3] });
      // A longer limit than the default 5 s: this case seeds two groups, runs
      // a whole move, deletes two agents, and decides every request of the
      // list eleven times, each one a fresh read of the rules. Measured: 5.3 s
      // inside a whole run on a loaded machine, 2.5 s alone on the same one.
    },
    DECIDE_LOOP_TIMEOUT_MS,
  );

  it("two rules that share a priority and can decide one request differently refuse the organization, nothing written", async () => {
    await seedSameAccess();
    const ws: { scope: "workspace"; workspaceId: string } = {
      scope: "workspace",
      workspaceId: WS,
    };
    const block = await seedBlock(ws, "tie-block", [], { host: "tie.example" });
    const allow = await seedBlock(ws, "tie-allow", [], {
      action: "allow",
      host: "tie.example",
    });
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await applyOrg(lines);
    expect(await snapshot()).toBe(before);
    expect(run.exitCodeOf(summary)).toBe(1);
    const reason =
      "refused: rules that share a priority and can decide differently";
    // The rows that are live: the published ones.
    expect(lines).toContain(
      `org ${ORG}: ${reason}: ${[block.publishedId, allow.publishedId].sort().join(" ")}`,
    );
    // The report counts the refusal by its reason.
    expect(run.summaryLines(summary)).toContain(
      `refused, ${reason}: organizations 1, ids 2`,
    );
  });

  it("two organization rules that share a priority and can decide differently refuse the organization when a rule there names a moved agent, nothing written", async () => {
    await seedSameAccess();
    const org: { scope: "organization"; organizationId: string } = {
      scope: "organization",
      organizationId: ORG,
    };
    // An organization rule naming the workspace's agents. The move does
    // not change it. It refuses, and the tie is reported beside it.
    await seedBlock(org, "org-agents", [A1, A2], { priority: 5 });
    const block = await seedBlock(org, "tie-block", [], {
      host: "tie.example",
    });
    const allow = await seedBlock(org, "tie-allow", [], {
      action: "allow",
      host: "tie.example",
    });
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await applyOrg(lines);
    expect(await snapshot()).toBe(before);
    expect(run.exitCodeOf(summary)).toBe(1);
    expect(lines).toContain(
      `org ${ORG}: refused: rules that share a priority and can decide differently: ${[block.publishedId, allow.publishedId].sort().join(" ")}`,
    );
  });

  it("two rules that share a priority in a vault with an agent that has no profile row refuse the organization, nothing written", async () => {
    const profileId = await linkedProfile();
    await seedLinked({ profileId }, "api.vmove.example", 1);
    await agent(ROWLESS, WS_LINKED, new Date(Date.UTC(2026, 0, 3)));
    await seedLinked({ agentId: ROWLESS }, "api.vmove.example", 2);
    const vault: { scope: "workspace"; workspaceId: string } = {
      scope: "workspace",
      workspaceId: WS_LINKED,
    };
    // Ahead of the vault's access rows, so nothing but the tie refuses.
    const block = await seedBlock(vault, "tie-block", [], {
      host: "tie.example",
    });
    const allow = await seedBlock(vault, "tie-allow", [], {
      action: "allow",
      host: "tie.example",
    });
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await applyOrg(lines);
    expect(await snapshot()).toBe(before);
    expect(run.exitCodeOf(summary)).toBe(1);
    expect(lines).toContain(
      `org ${ORG}: refused: rules that share a priority and can decide differently: ${[block.publishedId, allow.publishedId].sort().join(" ")}`,
    );
    expect(
      await db.agentProfile.findUnique({ where: { agentId: ROWLESS } }),
    ).toBeNull();
  });

  it("a rule on every item of a level refuses a split, with the rule's ids, nothing written", async () => {
    await seedTwoGroups();
    const logicalId = randomUUID();
    const gen = await db.policyRuleV2.aggregate({
      where: { workspaceId: WS, status: "published" },
      _max: { generation: true },
    });
    const ids: string[] = [];
    for (const status of ["draft", "published"]) {
      const rule = await db.policyRuleV2.create({
        data: {
          scope: "workspace",
          workspaceId: WS,
          status,
          generation: status === "draft" ? 0 : (gen._max.generation ?? 1),
          logicalId,
          priority: 0,
          source: "custom",
          name: "every-secret",
          action: "allow",
          targets: { create: [{ kind: "secret", secretScope: "workspace" }] },
        },
      });
      ids.push(rule.id);
    }
    const before = await snapshot();
    const lines: string[] = [];
    const summary = await applyOrg(lines);
    expect(await snapshot()).toBe(before);
    expect(run.exitCodeOf(summary)).toBe(1);
    expect(lines).toContain(
      `org ${ORG}: not supported yet: a split with a rule on every item of a level: ${ids.sort().join(" ")}`,
    );
    expect(await madeVaults()).toEqual([]);
  });

  it("two rules that share a priority and decide alike do not stop the move", async () => {
    await seedSameAccess();
    const ws: { scope: "workspace"; workspaceId: string } = {
      scope: "workspace",
      workspaceId: WS,
    };
    await seedBlock(ws, "tie-1", [], { host: "tie.example" });
    await seedBlock(ws, "tie-2", [], { host: "tie.example" });
    const before = await decisions(ORG, WS, [A1, A2]);
    const summary = await applyOrg();
    expect(run.exitCodeOf(summary)).toBe(0);
    expect(summary.workspacesMoved).toBeGreaterThan(0);
    expect(await decisions(ORG, WS, [A1, A2])).toEqual(before);
  });

  it("an item the agents of two groups use merges the workspace into one vault: shared rows as they are, the rest ask, and a rerun writes nothing", async () => {
    await seedTwoGroups();
    // A2 also uses SECRET, which A1 and A3 use.
    await grants.setSecretGrant(SCOPE, A2, SECRET, null);
    const lines: string[] = [];
    const summary = await applyOrg(lines);
    expect(run.exitCodeOf(summary)).toBe(0);
    expect(summary.workspacesMerged).toBe(1);
    expect(summary.permissionsMadeAsk).toBeGreaterThan(0);
    expect(run.summaryLines(summary)).toContain(
      "workspaces merged into one vault: 1",
    );
    expect(await madeVaults()).toEqual([]);
    // Every agent is on the vault's profile, and no grant is on.
    expect(
      await db.agentProfile.count({ where: { agent: { workspaceId: WS } } }),
    ).toBe(3);
    expect(
      await db.policyRuleV2.count({
        where: {
          workspaceId: WS,
          status: "draft",
          source: "grant",
          enabled: true,
        },
      }),
    ).toBe(0);
    const rows = await db.policyRuleV2.findMany({
      where: { workspaceId: WS, status: "draft", source: "permission" },
      select: {
        action: true,
        requireApproval: true,
        targets: {
          select: {
            secretId: true,
            appConnectionId: true,
            appTools: true,
            method: true,
          },
        },
      },
      orderBy: { priority: "asc" },
    });
    const shape = rows.map((r) => {
      const t = r.targets[0];
      return [
        t?.secretId ?? t?.appConnectionId,
        t?.appTools.length ? "tools" : t?.method ? "method" : "all",
        r.action === "allow" && r.requireApproval ? "ask" : r.action,
      ];
    });
    // SECRET every agent held: allow. The rest only some held: ask.
    expect(shape).toContainEqual([SECRET, "all", "allow"]);
    expect(shape).toContainEqual([SECRET2, "all", "ask"]);
    expect(shape).toContainEqual([CONN, "all", "ask"]);
    expect(shape.filter((s) => s[2] === "block")).toEqual([]);
    // Within CONN2, the narrowed rows come before its catch-all.
    const conn2 = shape.filter((s) => s[0] === CONN2).map((s) => s[1]);
    expect(conn2.at(-1)).toBe("all");
    expect(conn2.slice(0, -1).every((k) => k !== "all")).toBe(true);
    const after = await snapshot();
    const again = await applyOrg();
    expect(await snapshot()).toBe(after);
    expect(again.organizations).toEqual([
      { organizationId: ORG, outcome: "nothing to move" },
    ]);
  });

  it("a rule naming a user refuses a split, and not a workspace that stays one vault", async () => {
    await seedTwoGroups();
    const rule = await seedBlock(
      { scope: "workspace", workspaceId: WS },
      "user",
      [],
    );
    await db.policyRuleIdentity.createMany({
      data: [rule.draftId, rule.publishedId].map((ruleId) => ({
        ruleId,
        userId: OWNER,
      })),
    });
    const before = await snapshot();
    const lines: string[] = [];
    await applyOrg(lines);
    expect(await snapshot()).toBe(before);
    // Both rows of the rule, the draft and the one that is live.
    expect(lines).toContain(
      `org ${ORG}: not supported yet: a split with a rule naming a user or a group: ${[rule.draftId, rule.publishedId].sort().join(" ")}`,
    );
    // The same rule in a workspace whose agents are one group: moved.
    await db.policyRuleV2.deleteMany({
      where: { workspaceId: WS, source: "grant" },
    });
    const { publishPolicy } = await import("../policy-service");
    await publishPolicy(SCOPE, OWNER);
    const summary = await applyOrg();
    expect(summary.organizations).toEqual([
      { organizationId: ORG, outcome: "moved" },
    ]);
    expect(summary.vaultsMade).toBe(0);
  });

  it("an item that works only in its workspace is not moved: the workspace is merged into one vault", async () => {
    await seedTwoGroups();
    const load = await import("./load");
    const tied = async () =>
      (await load.workspaceItems(db, ORG, WS))
        .filter((i) => i.tiedToWorkspace)
        .map((i) => i.id);
    expect(await tied()).toEqual([]);
    // A secret read from the workspace's external source.
    await db.secret.update({
      where: { id: SECRET2 },
      data: {
        valueSource: "onepassword",
        encryptedValue: null,
        opRef: "op://v/i/f",
      },
    });
    expect(await tied()).toEqual([SECRET2]);
    // A connection another one borrows its key from, and the borrower.
    const BORROWER = `${P}conn-borrower`;
    await db.appConnection.create({
      data: {
        id: BORROWER,
        provider: "gmail",
        scope: "workspace",
        status: "connected",
        workspaceId: WS,
        sourceConnectionId: CONN2,
      },
    });
    expect(await tied()).toEqual([SECRET2, CONN2, BORROWER]);
    const plan = await import("./plan");
    const planned = plan.planOrganization(await load.loadOrganization(db, ORG));
    expect(planned.refusals).toEqual([]);
    expect(planned.moves.find((m) => m.workspaceId === WS)?.merged).toBe(true);
    // App credentials of the workspace's own tie every connection to it.
    await db.appConnection.delete({ where: { id: BORROWER } });
    await db.appConfig.create({
      data: { scope: "workspace", workspaceId: WS, provider: "github" },
    });
    expect(await tied()).toEqual([SECRET2, CONN, CONN2]);
    await db.appConfig.deleteMany({ where: { workspaceId: WS } });
    expect(await tied()).toEqual([SECRET2]);
    // A connection made with app credentials, wherever those are held.
    const config = await db.appConfig.create({
      data: { scope: "organization", organizationId: ORG, provider: "gmail" },
    });
    await db.appConnection.update({
      where: { id: CONN },
      data: { appConfigId: config.id },
    });
    expect(await tied()).toEqual([SECRET2, CONN]);
    await db.appConfig.delete({ where: { id: config.id } });
    expect(await tied()).toEqual([SECRET2]);
  });

  it("the reads of a workspace's items and keys are held to its organization", async () => {
    await seedTwoGroups();
    const load = await import("./load");
    // Asked for as OTHER, ORG's workspace holds nothing. One assertion
    // for each read, so each fence fails on its own.
    const kinds = async (organizationId: string, kind: string) =>
      (await load.workspaceItems(db, organizationId, WS))
        .filter((i) => i.kind === kind)
        .map((i) => i.id);
    expect.soft(await kinds(OTHER, "secret"), "secrets").toEqual([]);
    expect
      .soft(await kinds(OTHER, "app_connection"), "connections")
      .toEqual([]);
    expect
      .soft(await load.workspaceApiKeyIds(db, OTHER, WS), "api keys")
      .toEqual([]);
    // Asked for as ORG, it holds its own.
    expect((await load.workspaceItems(db, ORG, WS)).map((i) => i.id)).toEqual([
      SECRET,
      SECRET2,
      CONN,
      CONN2,
    ]);
    expect(await load.workspaceApiKeyIds(db, ORG, WS)).toEqual([KEY]);
    // And OTHER's plan never names a row of ORG. Quoted, so an id that
    // starts another id does not count.
    const input = JSON.stringify(await load.loadOrganization(db, OTHER));
    for (const id of [WS, SECRET2, CONN2, KEY, A2]) {
      expect(input, id).not.toContain(`"${id}"`);
    }
    const apply = await import("./apply");
    const slugs = await db.$transaction((tx) =>
      apply.organizationSlugs(tx, ORG),
    );
    expect
      .soft([...slugs].sort(), "slugs")
      .toEqual([WS, WS_LINKED, WS_SPLIT].sort());
  });

  it("each write that fills a new vault is held to the organization", async () => {
    await seedTwoGroupsWithRules();
    const apply = await import("./apply");
    const { vaultAccessProfileCreate } =
      await import("../access-profile-service");
    // A vault in each organization to fill.
    await db.workspace.update({
      where: { id: WS_OTHER },
      data: { accessProfile: vaultAccessProfileCreate(OTHER) },
    });
    const profileOf = async (vaultId: string) =>
      (await db.accessProfileVault.findFirstOrThrow({ where: { vaultId } }))
        .profileId;
    const grantIds = (
      await db.policyRuleV2.findMany({
        where: {
          workspaceId: WS,
          status: "draft",
          source: "grant",
          identities: { some: { agentId: A2 } },
        },
        select: { id: true },
        orderBy: { id: "asc" },
      })
    ).map((r) => r.id);
    const everyone = await db.policyRuleV2.findFirstOrThrow({
      where: { workspaceId: WS, status: "draft", name: "everyone" },
    });
    const split = (over: Partial<VaultSplit>): VaultSplit => ({
      workspaceId: WS,
      number: 2,
      ref: `${WS}#2`,
      name: "unused",
      agentIds: [],
      representativeId: A2,
      permissions: [],
      ruleCopies: [],
      grantRuleIds: [],
      enabledGrantRuleIds: [],
      secretIds: [],
      connectionIds: [],
      sharedItemIds: [],
      ...over,
    });
    class Undo extends Error {}
    /** Fill `toVault` from WS as `organizationId`, then roll back. */
    const fill = async (
      organizationId: string,
      toVault: string,
      over: Partial<VaultSplit>,
    ) => {
      const profileId = await profileOf(toVault);
      await db.$transaction(async (tx) => {
        await apply.fillNewVault(
          tx,
          organizationId,
          WS,
          toVault,
          profileId,
          split(over),
          [],
        );
        throw new Undo();
      });
    };
    const writes: [string, Partial<VaultSplit>][] = [
      [
        "a rule copy",
        { ruleCopies: [{ fromRuleId: everyone.id, named: false }] },
      ],
      ["the grant rows", { grantRuleIds: grantIds }],
      ["a secret", { secretIds: [SECRET2] }],
      ["a connection", { connectionIds: [CONN2] }],
      ["an agent", { agentIds: [A2] }],
    ];
    const before = await snapshot();
    for (const [what, over] of writes) {
      // As another organization, the row of ORG's workspace is not found.
      // Soft, so each write's fence fails on its own.
      await expect
        .soft(fill(OTHER, WS_OTHER, over), what)
        .rejects.toBeInstanceOf(apply.PlanChangedError);
      // As its own organization the same write goes through, so the
      // refusal above is the fence and nothing else.
      await expect(fill(ORG, WS_LINKED, over), what).rejects.toBeInstanceOf(
        Undo,
      );
    }
    expect(await snapshot()).toBe(before);
  });

  it("removing the rules of agents that left is held to the organization", async () => {
    const rules = await seedTwoGroupsWithRules();
    const apply = await import("./apply");
    class Undo extends Error {}
    const left = () =>
      db.policyRuleV2.count({
        where: {
          id: { in: [rules.onlyA2.draftId, rules.onlyA2.publishedId] },
        },
      });
    // As another organization: the named draft rule is not found, and the
    // published row naming only A2 stays.
    await expect
      .soft(
        db.$transaction(async (tx) => {
          await apply.removeDepartedRules(
            tx,
            OTHER,
            WS,
            [rules.onlyA2.draftId],
            [],
          );
          throw new Undo();
        }),
        "the draft rule",
      )
      .rejects.toBeInstanceOf(apply.PlanChangedError);
    await db.$transaction((tx) =>
      apply.removeDepartedRules(tx, OTHER, WS, [], [A2]),
    );
    expect.soft(await left(), "the published row").toBe(2);
    if ((await left()) !== 2) return;
    // As its own organization both go, and the rule naming all three, and
    // the rule for everyone, stay.
    await db.$transaction((tx) =>
      apply.removeDepartedRules(tx, ORG, WS, [rules.onlyA2.draftId], [A2]),
    );
    expect(await left()).toBe(0);
    expect(
      await db.policyRuleV2.count({
        where: {
          id: {
            in: [
              rules.allThree.draftId,
              rules.allThree.publishedId,
              rules.everyone.draftId,
              rules.everyone.publishedId,
            ],
          },
        },
      }),
    ).toBe(4);
  });

  it("a new vault's name and slug never repeat one of its organization, and another organization's do not count", async () => {
    await seedTwoGroups();
    // ORG already has a vault named and slugged as A2's would be.
    await db.workspace.update({
      where: { id: WS_SPLIT },
      data: { name: BOT_NAME.toUpperCase(), slug: "research-bot" },
    });
    // OTHER holds the next name and slug: they must not be skipped.
    await db.workspace.update({
      where: { id: WS_OTHER },
      data: { name: `${BOT_NAME} 2`, slug: "research-bot-2" },
    });
    await applyOrg();
    const made = await madeVault();
    expect(made.vault.name).toBe(`${BOT_NAME} 2`);
    expect(made.vault.slug).toBe("research-bot-2");
  });

  // Last on purpose: it reads what every test above decided. It needs the
  // whole file to have run, so a run of one test by name fails here.
  it("the decided cases are the checked-in file the gateway's evaluator runs", async () => {
    // A test that failed recorded nothing, so the file would differ: name
    // those tests instead of printing hundreds of missing cases.
    expect(
      notPassed,
      "tests that did not pass, so their cases are missing",
    ).toEqual([]);
    const decided = moveCases?.file();
    expect(decided?.cases.length).toBeGreaterThan(0);
    if (decided === undefined) return;
    if (moveCasesWriteRequested()) {
      writeMoveCases(decided);
      return;
    }
    const checkedIn = readMoveCases();
    // The same cases, priority numbers left out (they differ between runs).
    expect(moveCaseContents(decided)).toEqual(moveCaseContents(checkedIn));
    // And the bytes the gateway reads decide the same here.
    const { evaluateNew } = await import("../policy-translation/evaluator");
    for (const c of checkedIn.cases) {
      expect(
        evaluateNew(checkedIn.ruleSets[c.ruleSet] ?? [], c.request),
        c.name,
      ).toEqual(c.expected);
    }
  });
});
