import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Every vault is born with its access profile, on REAL PostgreSQL.
 *
 * Each shared create path is driven for real, then the new vault is checked:
 * it has exactly one link, the link names exactly one profile, and the link,
 * the profile and the vault all carry the same organization. A path that
 * forgets the profile leaves a vault with no link, and its test fails.
 *
 * Paths: createWorkspace, createOrgWorkspace, the fresh bootstrap
 * (bootstrapOrganization and the fresh arm of ensureUserOrganization), the
 * crashed-bootstrap repair, provisionMemberWithWorkspace (what a new member
 * joins through) and the gateway enforce fixture seed.
 *
 * The same paths tell the build a vault was made, in the transaction that
 * makes it: the second block.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
let orgService: typeof import("./organization-service");
let workspaceService: typeof import("./workspace-service");

const P = "vprof-";
let seq = 0;

const makeUser = async (label: string) => {
  seq += 1;
  const id = `${P}${label}-${seq}`;
  const email = `${id}@example.invalid`;
  await db.user.create({
    data: { id, email, externalAuthId: `${P}ext-${label}-${seq}`, name: null },
  });
  return { id, email };
};

const makeOrg = async (label: string, ownerId: string, ownerEmail: string) => {
  seq += 1;
  const id = `${P}${label}-org-${seq}`;
  await db.organization.create({
    data: {
      id,
      name: id,
      slug: id,
      members: {
        create: { userId: ownerId, userEmail: ownerEmail, role: "owner" },
      },
    },
  });
  return id;
};

/**
 * The law for one vault: one link, one profile, one organization. Returns
 * nothing; fails the test on any break.
 */
const expectVaultHasProfile = async (vaultId: string) => {
  const vault = await db.workspace.findUniqueOrThrow({
    where: { id: vaultId },
    select: { organizationId: true },
  });
  const links = await db.accessProfileVault.findMany({
    where: { vaultId },
    select: {
      organizationId: true,
      profile: { select: { organizationId: true } },
    },
  });
  expect(links, `vault ${vaultId} has no access profile`).toHaveLength(1);
  const [link] = links;
  expect(link?.organizationId).toBe(vault.organizationId);
  expect(link?.profile.organizationId).toBe(vault.organizationId);
};

/** Every vault of the suite's organizations, each with the law above. */
const expectEveryVaultHasProfile = async (organizationId: string) => {
  const vaults = await db.workspace.findMany({
    where: { organizationId },
    select: { id: true },
  });
  expect(vaults.length).toBeGreaterThan(0);
  for (const v of vaults) await expectVaultHasProfile(v.id);
};

const reset = async () => {
  const users = await db.user.findMany({
    where: { id: { startsWith: P } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);
  const memberships = await db.organizationMember.findMany({
    where: { userId: { in: userIds } },
    select: { organizationId: true },
  });
  const planted = await db.organization.findMany({
    where: { OR: [{ id: { startsWith: P } }, { slug: { startsWith: P } }] },
    select: { id: true },
  });
  const orgIds = [
    ...new Set([
      ...memberships.map((m) => m.organizationId),
      ...planted.map((o) => o.id),
    ]),
  ];
  const where = { organizationId: { in: orgIds } };
  await db.auditLog.deleteMany({ where });
  await db.organizationMember.deleteMany({
    where: { OR: [where, { userId: { in: userIds } }] },
  });
  await db.policyRuleV2.deleteMany({ where: { workspace: where } });
  await db.workspace.deleteMany({ where });
  await db.organization.deleteMany({ where: { id: { in: orgIds } } });
  await db.user.deleteMany({ where: { id: { in: userIds } } });
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  ({ db } = await import("@onecli/db"));
  const { ensureEditionDefaults } = await import("../edition-defaults");
  ensureEditionDefaults();
  orgService = await import("./organization-service");
  workspaceService = await import("./workspace-service");
  await reset();
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await reset();
  await db.$disconnect();
});

describe.skipIf(!PROOF_URL)(
  "every vault is created with its access profile",
  () => {
    it("createWorkspace", async () => {
      const user = await makeUser("cw");
      const org = await makeOrg("cw", user.id, user.email);
      const vault = await workspaceService.createWorkspace(
        user.id,
        user.email,
        "Created",
        org,
      );
      await expectVaultHasProfile(vault.id);
    });

    it("createOrgWorkspace", async () => {
      const user = await makeUser("cow");
      const org = await makeOrg("cow", user.id, user.email);
      const vault = await workspaceService.createOrgWorkspace(org, user.id, {
        name: "Org vault",
      });
      await expectVaultHasProfile(vault.id);
    });

    it("bootstrapOrganization (the nested org create)", async () => {
      const user = await makeUser("boot");
      const { workspace } = await orgService.bootstrapOrganization(
        user.id,
        user.email,
      );
      await expectVaultHasProfile(workspace.id);
    });

    it("ensureUserOrganization, the fresh arm", async () => {
      const user = await makeUser("fresh");
      const result = await orgService.ensureUserOrganization(
        user.id,
        user.email,
      );
      expect(result.created).toBe(true);
      await expectVaultHasProfile(result.workspace.id);
    });

    it("ensureUserOrganization, the crashed-bootstrap repair", async () => {
      const user = await makeUser("repair");
      // The partial state the repair arm exists for: an owner membership whose
      // organization has no vault.
      const org = await makeOrg("repair", user.id, user.email);
      const result = await orgService.ensureUserOrganization(
        user.id,
        user.email,
      );
      expect(result.organization.id).toBe(org);
      await expectVaultHasProfile(result.workspace.id);
    });

    it("provisionMemberWithWorkspace, in one transaction as its callers run it", async () => {
      const owner = await makeUser("owner");
      const joiner = await makeUser("joiner");
      const org = await makeOrg("join", owner.id, owner.email);
      await db.$transaction((tx) =>
        orgService.provisionMemberWithWorkspace(
          org,
          joiner.id,
          joiner.email,
          "member",
          tx,
        ),
      );
      const vault = await db.workspace.findFirstOrThrow({
        where: { organizationId: org, createdByUserId: joiner.id },
        select: { id: true },
      });
      await expectVaultHasProfile(vault.id);
    });

    it("the gateway enforce fixture seed", async () => {
      const {
        FIXTURE,
        seedGatewayEnforceFixtures,
        resetGatewayEnforceFixtures,
      } = await import("../testing/gateway-enforce-seed");
      await seedGatewayEnforceFixtures();
      try {
        await expectEveryVaultHasProfile(FIXTURE.org);
      } finally {
        await resetGatewayEnforceFixtures();
      }
    });
  },
);

describe.skipIf(!PROOF_URL)(
  "every place that makes a vault tells the build, in the same transaction",
  () => {
    interface Made {
      organizationId: string;
      vaultId: string;
      /** What the hook saw through its transaction client. */
      vaultsSeen: number;
      linksSeen: number;
      /** What a second connection saw at that moment. */
      vaultsOutside: number;
    }
    const made: Made[] = [];
    let fail = false;
    let hooks: typeof import("../providers/hooks/item-link-hooks");

    beforeAll(async () => {
      hooks = await import("../providers/hooks/item-link-hooks");
    });

    beforeEach(() => {
      made.length = 0;
      fail = false;
      hooks.initItemLinkHooks({
        vaultMade: async (tx, { organizationId, vaultId }) => {
          const where = { id: vaultId, organizationId };
          made.push({
            organizationId,
            vaultId,
            vaultsSeen: await tx.workspace.count({ where }),
            linksSeen: await tx.accessProfileVault.count({
              where: { vaultId, organizationId },
            }),
            vaultsOutside: await db.workspace.count({ where }),
          });
          if (fail) throw new Error("the build refused this vault");
        },
      });
    });

    afterEach(() => hooks.initItemLinkHooks(null));

    /** Each path makes one vault for `user`. `org` is empty when the path
     * makes the organization too. */
    const paths: {
      name: string;
      needsOrg: boolean;
      /** An owner membership with no vault: the state the repair is for. */
      ownerOfOrg?: boolean;
      run: (
        user: { id: string; email: string },
        org: string,
      ) => Promise<unknown>;
    }[] = [
      {
        name: "createWorkspace",
        needsOrg: true,
        run: (user, org) =>
          workspaceService.createWorkspace(user.id, user.email, "Made", org),
      },
      {
        name: "createOrgWorkspace",
        needsOrg: true,
        run: (user, org) =>
          workspaceService.createOrgWorkspace(org, user.id, { name: "Made" }),
      },
      {
        name: "bootstrapOrganization",
        needsOrg: false,
        run: (user) => orgService.bootstrapOrganization(user.id, user.email),
      },
      {
        name: "ensureUserOrganization, the fresh arm",
        needsOrg: false,
        run: (user) => orgService.ensureUserOrganization(user.id, user.email),
      },
      {
        name: "ensureUserOrganization, the repair",
        needsOrg: true,
        ownerOfOrg: true,
        run: (user) => orgService.ensureUserOrganization(user.id, user.email),
      },
      {
        name: "provisionMemberWithWorkspace",
        needsOrg: true,
        run: (user, org) =>
          db.$transaction((tx) =>
            orgService.provisionMemberWithWorkspace(
              org,
              user.id,
              user.email,
              "member",
              tx,
            ),
          ),
      },
    ];

    // A new organization's slug ends with the first 8 characters of its
    // owner's id, so each user here gets a label of two digits of its own.
    let labels = 0;
    const nextLabel = () => String((labels += 1)).padStart(2, "0");

    const arrange = async (path: (typeof paths)[number]) => {
      const user = await makeUser(nextLabel());
      if (!path.needsOrg) return { user, org: "" };
      if (path.ownerOfOrg) {
        return { user, org: await makeOrg("made", user.id, user.email) };
      }
      const owner = await makeUser(nextLabel());
      return { user, org: await makeOrg("made", owner.id, owner.email) };
    };

    const vaultsOf = (userId: string) =>
      db.workspace.findMany({
        where: { createdByUserId: userId },
        select: { id: true, organizationId: true },
      });

    for (const path of paths) {
      it(`${path.name}: told once, with the vault and its organization, before the commit`, async () => {
        const { user, org } = await arrange(path);
        await path.run(user, org);
        const vaults = await vaultsOf(user.id);
        expect(vaults).toHaveLength(1);
        expect(made).toEqual([
          {
            organizationId: vaults[0]?.organizationId,
            vaultId: vaults[0]?.id,
            // Inside the transaction the vault and its profile are there.
            vaultsSeen: 1,
            linksSeen: 1,
            // And nobody else can see the vault yet.
            vaultsOutside: 0,
          },
        ]);
        if (org) expect(made[0]?.organizationId).toBe(org);
      });

      it(`${path.name}: a build that refuses leaves no vault`, async () => {
        const { user, org } = await arrange(path);
        fail = true;
        await expect(path.run(user, org)).rejects.toThrow(
          "the build refused this vault",
        );
        expect(made).toHaveLength(1);
        expect(await vaultsOf(user.id)).toEqual([]);
        expect(
          await db.accessProfileVault.count({
            where: { vaultId: made[0]?.vaultId },
          }),
        ).toBe(0);
        // What the path writes with the vault went with it.
        const memberships = await db.organizationMember.count({
          where: { userId: user.id },
        });
        expect(memberships).toBe(path.ownerOfOrg ? 1 : 0);
        // A path that makes the organization leaves no organization.
        if (!path.needsOrg) {
          expect(
            await db.organization.count({
              where: { id: made[0]?.organizationId },
            }),
          ).toBe(0);
        }
      });
    }

    it("with no build answer, nothing is asked and every path still works", async () => {
      hooks.initItemLinkHooks(null);
      for (const path of paths) {
        const { user, org } = await arrange(path);
        await path.run(user, org);
        expect(await vaultsOf(user.id), path.name).toHaveLength(1);
      }
      expect(made).toEqual([]);
    });
  },
);

describe.skipIf(!PROOF_URL)(
  "deleting a vault deletes its access profile",
  () => {
    it("deleteOrgWorkspace leaves no profile behind, and other vaults keep theirs", async () => {
      const user = await makeUser("del");
      const org = await makeOrg("del", user.id, user.email);
      const kept = await workspaceService.createOrgWorkspace(org, user.id, {
        name: "Kept vault",
      });
      const gone = await workspaceService.createOrgWorkspace(org, user.id, {
        name: "Gone vault",
      });
      const goneLink = await db.accessProfileVault.findUniqueOrThrow({
        where: { vaultId: gone.id },
        select: { profileId: true },
      });
      await workspaceService.deleteOrgWorkspace(org, gone.id);
      expect(
        await db.accessProfile.count({ where: { id: goneLink.profileId } }),
      ).toBe(0);
      await expectVaultHasProfile(kept.id);
    });
  },
);
