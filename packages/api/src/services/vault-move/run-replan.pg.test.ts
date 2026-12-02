import { randomUUID } from "node:crypto";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * The run's second plan, on REAL PostgreSQL: what happens to an
 * organization that changed between its printed plan and its locks, and
 * the check of the source ciphertexts under those locks.
 *
 * The run cannot be stopped between its plan and its apply, so the apply
 * is wrapped here: before the real apply runs, a step set by the test
 * changes the organization. The real apply then plans again under its
 * locks and finds the difference itself.
 *
 * The run passes no list of copied values yet, so no run can make the real
 * apply report a changed ciphertext. For the run's handling of that report
 * the wrapper throws the apply's own error. The check itself is tested on
 * the real apply, with a list passed by hand.
 */

interface Wrapper {
  /** Runs once, just before the next real apply. */
  beforeApply: (() => Promise<void>) | null;
  /** How many next applies report a changed ciphertext instead of running. */
  ciphertextReports: number;
  /** Per apply the run made: how many copied values it passed. */
  copiedValuesPassed: number[];
}

const wrapper = vi.hoisted(
  (): Wrapper => ({
    beforeApply: null,
    ciphertextReports: 0,
    copiedValuesPassed: [],
  }),
);

vi.mock("./apply", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./apply")>();
  return {
    ...actual,
    applyOrganizationPlan: async (
      ...args: Parameters<typeof actual.applyOrganizationPlan>
    ): ReturnType<typeof actual.applyOrganizationPlan> => {
      wrapper.copiedValuesPassed.push(args[2]?.length ?? 0);
      if (wrapper.ciphertextReports > 0) {
        wrapper.ciphertextReports -= 1;
        throw new actual.CiphertextChangedError(["reported-by-the-test"]);
      }
      const step = wrapper.beforeApply;
      wrapper.beforeApply = null;
      if (step) await step();
      return actual.applyOrganizationPlan(...args);
    },
  };
});

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;

const P = "vmreplan-";
const ORG = `${P}org`;
const OTHER = `${P}other`;
const WS = `${P}ws`;
const WS_OTHER = `${P}ws-other`;
const A1 = `${P}a1`;
const SECRET = `${P}secret`;
const SECRET_ORG = `${P}secret-org`;
const SECRET_OTHER_WS = `${P}secret-other-ws`;
const SECRET_OTHER_ORG = `${P}secret-other-org`;
const OWNER = `${P}owner`;
const SEALED = "sealed";
const ORGS = [ORG, OTHER];

const reset = async () => {
  const organizationId = { in: ORGS };
  const inOrgs = { workspace: { organizationId } };
  await db.auditLog.deleteMany({
    where: { OR: [{ organizationId }, { userId: OWNER }] },
  });
  await db.dataMoveOrigin.deleteMany({ where: { organizationId } });
  await db.policyRuleV2.deleteMany({ where: inOrgs });
  await db.agentProfile.deleteMany({ where: { organizationId } });
  await db.agent.deleteMany({ where: inOrgs });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { organizationId } });
  await db.accessProfile.deleteMany({ where: { organizationId } });
  await db.organizationMember.deleteMany({ where: { organizationId } });
  await db.organization.deleteMany({ where: { id: organizationId } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

/** What the move writes for ORG: all zero while it wrote nothing. */
const written = async () => ({
  agentProfiles: await db.agentProfile.count({
    where: { organizationId: ORG },
  }),
  profiles: await db.accessProfile.count({ where: { organizationId: ORG } }),
  records: await db.dataMoveOrigin.count({ where: { organizationId: ORG } }),
  audit: await db.auditLog.count({ where: { organizationId: ORG } }),
});
const NOTHING = { agentProfiles: 0, profiles: 0, records: 0, audit: 0 };

describe.skipIf(!PROOF_URL)(
  "the vault data move's second plan and its ciphertext check (real PostgreSQL)",
  () => {
    type Apply = typeof import("./apply");
    type Load = typeof import("./load");
    type Plan = typeof import("./plan");
    type Run = typeof import("./run");
    type Resealed = import("./reseal").Resealed;
    let apply: Apply;
    let load: Load;
    let plan: Plan;
    let run: Run;

    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
      apply = await import("./apply");
      load = await import("./load");
      plan = await import("./plan");
      run = await import("./run");
    });

    afterAll(async () => {
      // Leave the build as it was found: no stand-in hook for a later file.
      (
        await import("../../providers/hooks/vault-move-hooks")
      ).initVaultMoveHooks(null);
      await reset();
      await db.$disconnect();
    });

    beforeEach(async () => {
      wrapper.beforeApply = null;
      wrapper.ciphertextReports = 0;
      wrapper.copiedValuesPassed = [];
      // Every case starts on a build that cannot give a vault an item.
      (
        await import("../../providers/hooks/vault-move-hooks")
      ).initVaultMoveHooks(null);
      const providers = await import("../../providers");
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      await reset();
      await db.user.create({
        data: {
          id: OWNER,
          email: `${OWNER}@example.com`,
          externalAuthId: OWNER,
        },
      });
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId: OWNER,
          userEmail: `${OWNER}@example.com`,
          role: "owner",
        },
      });
      await db.workspace.create({
        data: { id: WS, name: WS, slug: WS, organizationId: ORG },
      });
      await db.workspace.create({
        data: {
          id: WS_OTHER,
          name: WS_OTHER,
          slug: WS_OTHER,
          organizationId: OTHER,
        },
      });
      await db.agent.create({
        data: {
          id: A1,
          workspaceId: WS,
          name: A1,
          identifier: A1,
        },
      });
      await db.secret.create({
        data: {
          id: SECRET,
          name: SECRET,
          type: "generic",
          hostPattern: "api.vmreplan.example",
          scope: "workspace",
          workspaceId: WS,
          encryptedValue: SEALED,
        },
      });
    });

    const organizationSecret = (id: string, organizationId: string) =>
      db.secret.create({
        data: {
          id,
          name: id,
          type: "generic",
          hostPattern: "org.vmreplan.example",
          scope: "organization",
          organizationId,
          encryptedValue: SEALED,
        },
      });

    const runOnce = async () => {
      const lines: string[] = [];
      const summary = await run.runVaultMove({
        apply: true,
        print: (line) => lines.push(line),
        organizationIds: [ORG],
      });
      return { lines, summary };
    };

    const PLANNED_AGAIN = `org ${ORG}: changed since its plan, planned again`;
    const REASON = "not supported yet: organization credentials";

    it("an organization that turns into a refused one after its plan is refused, with its reason in the end table, and nothing is written", async () => {
      // On a build that can give a vault an organization's item, and is
      // not asked to: only there does such an item refuse. A stand-in for
      // its hook, which this case never lets run.
      (
        await import("../../providers/hooks/vault-move-hooks")
      ).initVaultMoveHooks({
        vaultAccessTable: null,
        linkItems: async () => {
          throw new Error("the stand-in hook was called");
        },
      });
      // The first plan has work and no refusal.
      const first = plan.planOrganization(await load.loadOrganization(db, ORG));
      expect(first.refusals).toEqual([]);
      expect(plan.planHasWork(first)).toBe(true);

      wrapper.beforeApply = async () => {
        await organizationSecret(SECRET_ORG, ORG);
      };
      const { lines, summary } = await runOnce();

      expect(lines).toContain(PLANNED_AGAIN);
      // The second plan's refusal is printed after that line.
      expect(
        lines.indexOf(`org ${ORG}: ${REASON}: ${SECRET_ORG}`),
      ).toBeGreaterThan(lines.indexOf(PLANNED_AGAIN));
      expect(summary.organizations).toEqual([
        { organizationId: ORG, outcome: "refused" },
      ]);
      expect(summary.refusedByReason).toEqual({ [REASON]: 1 });
      expect(summary.refusedIdsByReason).toEqual({ [REASON]: 1 });
      const table = run.summaryLines(summary);
      expect(table).toContain("organizations refused: 1");
      expect(table).toContain(`refused, ${REASON}: organizations 1, ids 1`);
      expect(run.exitCodeOf(summary)).toBe(1);
      expect(await written()).toEqual(NOTHING);
    });

    it("a build that cannot share items: an organization that gains an item after its plan is planned again, moved, and the item is named and left as it is", async () => {
      const UNUSED =
        "organization items left unused (this build cannot share them)";
      wrapper.beforeApply = async () => {
        await organizationSecret(SECRET_ORG, ORG);
      };
      const { lines, summary } = await runOnce();

      // The plan made before the item was there is turned away, and the
      // second one names the item.
      expect(lines.filter((l) => l === PLANNED_AGAIN)).toHaveLength(1);
      expect(
        lines.indexOf(`org ${ORG}: ${UNUSED}: ${SECRET_ORG}`),
      ).toBeGreaterThan(lines.indexOf(PLANNED_AGAIN));
      expect(summary.organizations).toEqual([
        { organizationId: ORG, outcome: "moved" },
      ]);
      expect(summary.refusedByReason).toEqual({});
      expect(run.exitCodeOf(summary)).toBe(0);
      expect(summary.organizationItemsLeftUnused).toBe(1);
      expect(run.summaryLines(summary)).toContain(`${UNUSED}: 1`);
      expect(await db.agentProfile.count({ where: { agentId: A1 } })).toBe(1);
      // The item is the organization's still, in no vault.
      expect(
        await db.secret.findUniqueOrThrow({
          where: { id: SECRET_ORG },
          select: { scope: true, organizationId: true, workspaceId: true },
        }),
      ).toEqual({
        scope: "organization",
        organizationId: ORG,
        workspaceId: null,
      });
      expect(
        await db.itemVaultLink.count({ where: { organizationId: ORG } }),
      ).toBe(0);
    });

    it("a changed ciphertext reported once: the organization is planned again and moved", async () => {
      wrapper.ciphertextReports = 1;
      const { lines, summary } = await runOnce();
      // Two tries, and the run passes no copied value to either. A run
      // that starts passing some must read and seal them again before the
      // second try, and this test must then check that it did.
      expect(wrapper.copiedValuesPassed).toEqual([0, 0]);
      expect(lines.filter((l) => l === PLANNED_AGAIN)).toHaveLength(1);
      expect(summary.organizations).toEqual([
        { organizationId: ORG, outcome: "moved" },
      ]);
      expect(run.exitCodeOf(summary)).toBe(0);
      expect(
        await db.agentProfile.count({ where: { agentId: A1 } }),
        "the agent has its profile row",
      ).toBe(1);
    });

    it("a changed ciphertext reported on both tries: the organization is skipped and nothing is written", async () => {
      wrapper.ciphertextReports = 2;
      const { lines, summary } = await runOnce();
      expect(lines.filter((l) => l === PLANNED_AGAIN)).toHaveLength(1);
      expect(summary.organizations).toEqual([
        { organizationId: ORG, outcome: "skipped: changed twice" },
      ]);
      expect(run.summaryLines(summary)).toContain(
        "organizations skipped: changed twice: 1",
      );
      expect(run.exitCodeOf(summary)).toBe(1);
      expect(await written()).toEqual(NOTHING);
    });

    const copyOf = (id: string, readCiphertext: string): Resealed => ({
      from: { table: "secrets", column: "encrypted_value", id },
      to: { table: "secrets", column: "encrypted_value", id: `${id}-copy` },
      readCiphertext,
      sealed: "sealed-again",
    });
    const planNow = async () =>
      plan.planOrganization(await load.loadOrganization(db, ORG));

    it("the apply stops when a source value is not what was read, and writes nothing", async () => {
      const current = await planNow();
      await expect(
        apply.applyOrganizationPlan(current, randomUUID(), [
          copyOf(SECRET, `${SEALED} `),
        ]),
      ).rejects.toMatchObject({
        constructor: apply.CiphertextChangedError,
        ids: [SECRET],
      });
      expect(await written()).toEqual(NOTHING);
    });

    it("the apply reads a source value inside its organization only", async () => {
      // Two rows of another organization, each holding exactly the bytes
      // the list says were read: one in its workspace, one at its
      // organization scope. Neither is found, so each counts as changed.
      await db.secret.create({
        data: {
          id: SECRET_OTHER_WS,
          name: SECRET_OTHER_WS,
          type: "generic",
          hostPattern: "api.vmreplan.example",
          scope: "workspace",
          workspaceId: WS_OTHER,
          encryptedValue: SEALED,
        },
      });
      await organizationSecret(SECRET_OTHER_ORG, OTHER);
      const current = await planNow();
      for (const id of [SECRET_OTHER_WS, SECRET_OTHER_ORG]) {
        await expect
          .soft(
            apply.applyOrganizationPlan(current, randomUUID(), [
              copyOf(id, SEALED),
            ]),
            id,
          )
          .rejects.toMatchObject({
            constructor: apply.CiphertextChangedError,
            ids: [id],
          });
      }
      expect(await written()).toEqual(NOTHING);
    });

    it("the apply goes through when every source value is what was read", async () => {
      const current = await planNow();
      await apply.applyOrganizationPlan(current, randomUUID(), [
        copyOf(SECRET, SEALED),
      ]);
      expect(await db.agentProfile.count({ where: { agentId: A1 } })).toBe(1);
    });
  },
);
