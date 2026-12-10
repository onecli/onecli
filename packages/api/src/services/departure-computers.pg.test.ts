import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  backendPid,
  proofDatabaseUrl,
  waitForBlockedBy,
} from "../testing/pg-proof.js";
import { useOwnPool } from "../testing/pg-own-pool.js";

/**
 * What a departure does to the leaver's computers, against REAL PostgreSQL,
 * on a build with no teams feature installed: the removal is shared code,
 * so its proof is too.
 *
 * A person who leaves an organization (they are removed, or they delete
 * their account) loses their computers there: each is removed, its auth
 * keys are revoked and the agent sessions it started end, with one system
 * audit row a computer. Nothing else moves. The fixture plants one of each
 * thing that must stay: another member's computer, the leaver's computer in
 * another organization, and an identity the leaver made for a vault.
 *
 * Env-gated like the other proof suites (`testing/pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let release: () => Promise<void> = async () => {};
/**
 * Connections held at once, at most, by one case here: 1 (the case's own
 * transaction holding the person's lock) + 1 (the removal parked on it)
 * + 1 (the query that watches it).
 */
const HELD_AT_ONCE = 1 + 1 + 1;
/** This file's pool: what is held at once, and one for the reads around. */
const POOL = HELD_AT_ONCE + 1;
let removeMember: typeof import("./team-service.js").removeMember;
let deleteAccount: typeof import("./account-deletion-service.js").deleteAccount;

const P = "departcomp-";
const ORG = `${P}org`;
/** The leaver's own organization, where nobody else is. */
const OTHER_ORG = `${P}other-org`;
const OWNER = `${P}owner`;
const LEAVER = `${P}leaver`;
const PEER = `${P}peer`;
/** The owner's vault in ORG, which stays when the leaver goes. */
const VAULT = `${P}vault`;
/** The leaver's vault in their own organization. */
const ELSEWHERE = `${P}elsewhere`;
const ORG_IDS = [ORG, OTHER_ORG];
const email = (who: string) => `${who}@example.com`;

/** Every row this suite can have written, in foreign-key order. */
const purge = async () => {
  await db.auditLog.deleteMany({
    where: {
      OR: [{ organizationId: { in: ORG_IDS } }, { userId: { startsWith: P } }],
    },
  });
  await db.agentSession.deleteMany({
    where: { organizationId: { in: ORG_IDS } },
  });
  await db.identity.deleteMany({ where: { organizationId: { in: ORG_IDS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORG_IDS } },
  });
  await db.workspace.deleteMany({ where: { organizationId: { in: ORG_IDS } } });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORG_IDS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORG_IDS } } });
  await db.user.deleteMany({ where: { id: { startsWith: P } } });
};

const makeVault = async (
  id: string,
  organizationId: string,
  createdBy: string,
) => {
  const { createVaultInTx } = await import("./access-profile-service.js");
  await db.$transaction((tx) =>
    createVaultInTx(tx, organizationId, {
      id,
      name: id,
      slug: id,
      createdByUserId: createdBy,
      createdByUserEmail: email(createdBy),
    }),
  );
};

/**
 * An identity with one live auth key and one live session it started on
 * `vaultId`. `owner` says what it is: a person's computer, or a vault's
 * identity that `madeBy` made.
 */
const identity = async (
  name: string,
  vaultId: string,
  owner: { userId: string } | { madeBy: string },
) => {
  const organizationId = vaultId === ELSEWHERE ? OTHER_ORG : ORG;
  await db.identity.create({
    data: {
      id: `${P}c-${name}`,
      organizationId,
      name,
      ...("userId" in owner
        ? { userId: owner.userId }
        : { vaultId, createdByUserId: owner.madeBy }),
    },
  });
  await db.identityAuthKey.create({
    data: {
      id: `${P}ak-${name}`,
      organizationId,
      identityId: `${P}c-${name}`,
      tokenId: `${P}ak-${name}-token`,
      secretHash: `${P}ak-${name}-hash`,
      name: "onecli login on a terminal",
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  await db.agentSession.create({
    data: {
      id: `${P}cs-${name}`,
      organizationId,
      vaultId,
      name,
      tokenId: `${P}cs-${name}-token`,
      secretHash: `${P}cs-${name}-hash`,
      startedVia: "identity",
      startedByIdentityId: `${P}c-${name}`,
      startedByAuthKeyId: `${P}ak-${name}`,
    },
  });
};

const seed = async () => {
  for (const who of [OWNER, LEAVER, PEER]) {
    await db.user.create({
      data: { id: who, email: email(who), externalAuthId: `${who}-auth` },
    });
  }
  const members: [string, string, string][] = [
    [ORG, OWNER, "owner"],
    [ORG, LEAVER, "member"],
    [ORG, PEER, "member"],
    [OTHER_ORG, LEAVER, "owner"],
  ];
  for (const id of ORG_IDS) {
    await db.organization.create({ data: { id, name: id, slug: id } });
  }
  for (const [organizationId, userId, role] of members) {
    await db.organizationMember.create({
      data: { organizationId, userId, userEmail: email(userId), role },
    });
  }
  await makeVault(VAULT, ORG, OWNER);
  await makeVault(ELSEWHERE, OTHER_ORG, LEAVER);

  await identity("leaver-mbp", VAULT, { userId: LEAVER });
  await identity("leaver-imac", VAULT, { userId: LEAVER });
  // What must stay.
  await identity("leaver-elsewhere", ELSEWHERE, { userId: LEAVER });
  await identity("peer-mbp", VAULT, { userId: PEER });
  await identity("vault-ci", VAULT, { madeBy: LEAVER });
};

const identities = async () =>
  (
    await db.identity.findMany({
      where: { id: { startsWith: `${P}c-` } },
      select: { name: true, deletedAt: true },
      orderBy: { name: "asc" },
    })
  ).map((row) => `${row.name} ${row.deletedAt ? "removed" : "live"}`);

const liveAuthKeys = async () =>
  (
    await db.identityAuthKey.findMany({
      where: { id: { startsWith: `${P}ak-` }, revokedAt: null },
      select: { id: true },
      orderBy: { id: "asc" },
    })
  ).map((row) => row.id.slice(`${P}ak-`.length));

const liveSessions = async () =>
  (
    await db.agentSession.findMany({
      where: { id: { startsWith: `${P}cs-` }, endedAt: null },
      select: { name: true },
      orderBy: { name: "asc" },
    })
  ).map((row) => row.name);

/** The audit rows of removed computers, by computer name. */
const computerRows = async () =>
  (
    await db.auditLog.findMany({
      where: {
        organizationId: { in: ORG_IDS },
        resource: "identity",
        action: "delete",
      },
      select: {
        organizationId: true,
        workspaceId: true,
        userId: true,
        actorKind: true,
        systemActor: true,
        metadata: true,
      },
    })
  ).sort((a, b) =>
    JSON.stringify(a.metadata).localeCompare(JSON.stringify(b.metadata)),
  );

const removedRow = (name: string) => ({
  organizationId: ORG,
  workspaceId: null,
  userId: null,
  actorKind: "system",
  systemActor: "departure",
  metadata: {
    identityId: `${P}c-${name}`,
    name,
    kind: "computer",
    userId: LEAVER,
    by: "system",
    reason: "member_removed",
  },
});

describe.skipIf(!PROOF_URL)(
  "a leaver's computers go with them (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      ({ db, release } = await useOwnPool(PROOF_URL ?? "", POOL));
      const { ensureEditionDefaults } = await import("../edition-defaults.js");
      ensureEditionDefaults();
      ({ removeMember } = await import("./team-service.js"));
      ({ deleteAccount } = await import("./account-deletion-service.js"));
    });

    beforeEach(async () => {
      await purge();
      await seed();
    });

    afterAll(async () => {
      try {
        if (db) await purge();
      } finally {
        await release();
      }
    });

    it("removing a member removes their computers in that organization, and nothing else", async () => {
      await removeMember(ORG, LEAVER, { revokeIdentity: false });

      expect(await identities()).toEqual([
        "leaver-elsewhere live",
        "leaver-imac removed",
        "leaver-mbp removed",
        "peer-mbp live",
        // An identity they made for a vault is the vault's, not theirs.
        "vault-ci live",
      ]);
      expect(await liveAuthKeys()).toEqual([
        "leaver-elsewhere",
        "peer-mbp",
        "vault-ci",
      ]);
      expect(await liveSessions()).toEqual([
        "leaver-elsewhere",
        "peer-mbp",
        "vault-ci",
      ]);
      // One system row a computer, naming the organization and no person.
      expect(await computerRows()).toEqual([
        removedRow("leaver-imac"),
        removedRow("leaver-mbp"),
      ]);
    });

    it("deleting the account leaves no computer of theirs, and ends what each started", async () => {
      await deleteAccount({ userId: LEAVER, userEmail: email(LEAVER) });

      // Their computers' rows go with the account, here and in their own
      // organization, which went too.
      expect(await identities()).toEqual(["peer-mbp live", "vault-ci live"]);
      expect(await liveAuthKeys()).toEqual(["peer-mbp", "vault-ci"]);
      expect(await liveSessions()).toEqual(["peer-mbp", "vault-ci"]);
      // What their computers started on a vault that stayed is ended, not
      // left behind with no starter.
      expect(
        await db.agentSession.count({
          where: {
            id: { in: [`${P}cs-leaver-mbp`, `${P}cs-leaver-imac`] },
            endedAt: { not: null },
          },
        }),
      ).toBe(2);
      // The record of each removal stays after the account is gone.
      expect(await computerRows()).toEqual([
        removedRow("leaver-imac"),
        removedRow("leaver-mbp"),
      ]);
    });

    it("a removal waits for a sign-in of the leaver that is under way, so its computer is removed too", async () => {
      let removed: Promise<unknown> | undefined;
      // A sign-in holds the person's computers lock while it makes one.
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`computers:${ORG}:${LEAVER}`}, 0))`;
        const holder = await backendPid(tx);
        removed = removeMember(ORG, LEAVER, { revokeIdentity: false });
        await waitForBlockedBy(db, holder);
        await tx.identity.create({
          data: {
            id: `${P}c-leaver-new`,
            organizationId: ORG,
            userId: LEAVER,
            name: "leaver-new",
          },
        });
      });
      await removed;

      expect(await identities()).toContain("leaver-new removed");
    });
  },
);
