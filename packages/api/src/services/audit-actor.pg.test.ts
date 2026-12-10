import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * An audit row's one actor, on real PostgreSQL.
 *
 *   - a system row names no person, whatever its caller passes: both system
 *     writers put NULL in the user columns, and every platform job writes
 *     through one of the two;
 *   - a system row is written when its organization exists and the vault it
 *     names is in it, even when the organization has no active member. A
 *     vault of another organization, or an organization that is not there,
 *     is refused;
 *   - an identity's row names the identity and no person. It is written only
 *     when the identity is live, in the row's organization, and the vault
 *     named is in the identity's organization (its own vault, for a vault's
 *     identity). A row with no scope is refused.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let audit: typeof import("./audit-service");

const P = "auact-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const EMPTY_ORG = `${P}empty-org`;
const VAULT = `${P}vault`;
const SECOND_VAULT = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
const EMPTY_VAULT = `${P}empty-vault`;
const OWNER = `${P}owner`;
const VAULT_IDENTITY = `${P}identity-vault`;
const COMPUTER = `${P}identity-computer`;
const DELETED_IDENTITY = `${P}identity-deleted`;
const OTHER_IDENTITY = `${P}identity-other`;
const ACTOR = "audit-actor-proof";

const ORGS = [ORG, OTHER_ORG, EMPTY_ORG];

const rows = () =>
  db.auditLog.findMany({
    where: { organizationId: { in: ORGS } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      organizationId: true,
      workspaceId: true,
      userId: true,
      userEmail: true,
      actorKind: true,
      systemActor: true,
      identityId: true,
    },
  });

const cleanup = async () => {
  await db.auditLog.deleteMany({
    where: {
      OR: [
        { organizationId: { in: ORGS } },
        { workspaceId: { startsWith: P } },
      ],
    },
  });
  await db.identity.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.workspace.deleteMany({ where: { id: { startsWith: P } } });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: { startsWith: P } } });
};

const seed = async () => {
  await db.user.create({
    data: {
      id: OWNER,
      email: `${OWNER}@example.com`,
      externalAuthId: `${OWNER}-auth`,
    },
  });
  for (const [organizationId, vaultIds] of [
    [ORG, [VAULT, SECOND_VAULT]],
    [OTHER_ORG, [OTHER_VAULT]],
    // No member at all: a system row must still be written here.
    [EMPTY_ORG, [EMPTY_VAULT]],
  ] as const) {
    await db.organization.create({
      data: { id: organizationId, name: organizationId, slug: organizationId },
    });
    for (const id of vaultIds) {
      await db.workspace.create({ data: { id, name: id, organizationId } });
    }
  }
  await db.organizationMember.create({
    data: {
      organizationId: ORG,
      userId: OWNER,
      userEmail: `${OWNER}@example.com`,
      role: "owner",
    },
  });
  await db.identity.createMany({
    data: [
      { id: VAULT_IDENTITY, organizationId: ORG, vaultId: VAULT, name: "ci" },
      { id: COMPUTER, organizationId: ORG, userId: OWNER, name: "laptop" },
      {
        id: DELETED_IDENTITY,
        organizationId: ORG,
        vaultId: VAULT,
        name: "gone",
        deletedAt: new Date(),
      },
      {
        id: OTHER_IDENTITY,
        organizationId: OTHER_ORG,
        vaultId: OTHER_VAULT,
        name: "theirs",
      },
    ],
  });
};

const event = {
  action: "delete",
  resource: "agent-session",
  status: "success",
  metadata: { probe: true },
} as const;

const NO_PERSON = { userId: null, userEmail: null };

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  ({ db } = await import("@onecli/db"));
  audit = await import("./audit-service");
});

beforeEach(async () => {
  if (!PROOF_URL) return;
  await cleanup();
  await seed();
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await cleanup();
  await db.$disconnect();
});

describe.skipIf(!PROOF_URL)("an audit row's actor (real PostgreSQL)", () => {
  describe("the system", () => {
    it("writes a row that names the system actor and no person", async () => {
      await audit.writeSystemAuditRowOrThrow(
        db,
        { ...event, organizationId: ORG, workspaceId: VAULT },
        ACTOR,
      );

      expect(await rows()).toEqual([
        {
          organizationId: ORG,
          workspaceId: VAULT,
          ...NO_PERSON,
          actorKind: "system",
          systemActor: ACTOR,
          identityId: null,
        },
      ]);
    });

    it("names no person even when a caller's row carries one", async () => {
      // What a caller of the release before passed. The spread hides the
      // two fields from the type check, as a caller's own spread would.
      const withPerson = {
        ...event,
        organizationId: ORG,
        userId: OWNER,
        userEmail: `${OWNER}@example.com`,
      };
      await audit.writeSystemAuditRowOrThrow(db, withPerson, ACTOR);
      await audit.writeSystemAuditRows(
        db,
        withPerson,
        [{ workspaceId: VAULT, metadata: { probe: true } }],
        ACTOR,
      );

      expect(await rows()).toEqual([
        expect.objectContaining({ ...NO_PERSON, actorKind: "system" }),
        expect.objectContaining({ ...NO_PERSON, actorKind: "system" }),
      ]);
    });

    it("writes its row in an organization with no active member", async () => {
      await db.organizationMember.updateMany({
        where: { organizationId: ORG },
        data: { status: "suspended" },
      });

      await audit.writeSystemAuditRowOrThrow(
        db,
        { ...event, organizationId: ORG, workspaceId: VAULT },
        ACTOR,
      );
      await audit.writeSystemAuditRowOrThrow(
        db,
        { ...event, organizationId: EMPTY_ORG },
        ACTOR,
      );
      const many = await audit.writeSystemAuditRows(
        db,
        { ...event, organizationId: EMPTY_ORG },
        [{ workspaceId: EMPTY_VAULT, metadata: { probe: true } }],
        ACTOR,
      );

      expect(many).toBe(1);
      expect(
        (await rows())
          .map((row) => `${row.organizationId} ${row.workspaceId}`)
          .sort(),
      ).toEqual(
        [
          `${ORG} ${VAULT}`,
          `${EMPTY_ORG} null`,
          `${EMPTY_ORG} ${EMPTY_VAULT}`,
        ].sort(),
      );
    });

    it.each([
      ["a vault of another organization", ORG, OTHER_VAULT],
      ["an organization that is not there", `${P}no-such-org`, undefined],
    ])(
      "refuses a row that names %s",
      async (_, organizationId, workspaceId) => {
        await expect(
          audit.writeSystemAuditRowOrThrow(
            db,
            { ...event, organizationId, workspaceId },
            ACTOR,
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        expect(await rows()).toEqual([]);
      },
    );

    it("leaves out, of many rows, the one whose vault is not in the organization, and keeps one that names no vault", async () => {
      const written = await audit.writeSystemAuditRows(
        db,
        { ...event, organizationId: ORG },
        [
          { workspaceId: VAULT, metadata: { n: 1 } },
          { workspaceId: OTHER_VAULT, metadata: { n: 2 } },
          { workspaceId: SECOND_VAULT, metadata: { n: 3 } },
          { workspaceId: null, metadata: { n: 4 } },
          // An empty id names no vault there is: left out, never read as none.
          { workspaceId: "", metadata: { n: 5 } },
        ],
        ACTOR,
      );

      expect(written).toBe(3);
      expect(
        (await rows()).map((row) => row.workspaceId ?? "none").sort(),
      ).toEqual([VAULT, SECOND_VAULT, "none"].sort());
    });
  });

  describe("an identity", () => {
    it.each([
      ["a vault's identity, on its vault", VAULT_IDENTITY, ORG, VAULT],
      ["a computer, on a vault of its organization", COMPUTER, ORG, VAULT],
      ["a computer, on its organization", COMPUTER, ORG, undefined],
      ["an identity, on its vault alone", VAULT_IDENTITY, undefined, VAULT],
    ])(
      "writes the row of %s, with no person",
      async (_, identityId, organizationId, workspaceId) => {
        await audit.writeAuditRowOrThrow(db, {
          ...event,
          identityId,
          organizationId,
          workspaceId,
        });

        const written = await db.auditLog.findMany({
          where: { identityId },
          select: {
            userId: true,
            userEmail: true,
            actorKind: true,
            systemActor: true,
          },
        });
        expect(written).toEqual([
          { ...NO_PERSON, actorKind: "identity", systemActor: null },
        ]);
      },
    );

    it.each([
      ["another organization", VAULT_IDENTITY, OTHER_ORG, undefined],
      ["another organization's vault", VAULT_IDENTITY, ORG, OTHER_VAULT],
      ["another organization's vault alone", COMPUTER, undefined, OTHER_VAULT],
      [
        "another vault of its organization, as a vault's identity",
        VAULT_IDENTITY,
        ORG,
        SECOND_VAULT,
      ],
      ["its vault, once deleted", DELETED_IDENTITY, ORG, VAULT],
      ["no organization and no vault", COMPUTER, undefined, undefined],
      ["its vault, as an identity that is not there", `${P}none`, ORG, VAULT],
      ["this organization, as another's identity", OTHER_IDENTITY, ORG, VAULT],
    ])(
      "refuses a row that names %s",
      async (_, identityId, organizationId, workspaceId) => {
        await expect(
          audit.writeAuditRowOrThrow(db, {
            ...event,
            identityId,
            organizationId,
            workspaceId,
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        expect(await db.auditLog.count({ where: { identityId } })).toBe(0);
      },
    );

    it("rolls back the write around a refused row", async () => {
      const run = audit.withAuditTx(
        (tx) =>
          tx.identity.update({
            where: { id: VAULT_IDENTITY },
            data: { name: "renamed" },
          }),
        () => ({
          ...event,
          identityId: VAULT_IDENTITY,
          organizationId: OTHER_ORG,
        }),
      );

      await expect(run).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(
        await db.identity.findUnique({
          where: { id: VAULT_IDENTITY },
          select: { name: true },
        }),
      ).toEqual({ name: "ci" });
    });
  });
});
