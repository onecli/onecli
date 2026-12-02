import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Two vaults of one organization may share a name, on REAL PostgreSQL.
 *
 * The unique key on (organization, slug) stays, because the CLI finds a vault
 * by its slug. So every case here checks two things: the write is accepted,
 * and the slugs still differ, each finding its own vault.
 *
 * The lost race for a slug is forced for real: the random tail is pinned to
 * one a planted vault already holds, so PostgreSQL itself refuses the first
 * write and the retry is what lands.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
let workspaceService: typeof import("./workspace-service");

const P = "vsame-";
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

/** A vault planted with a chosen slug, or with none, past the service. */
const plantVault = async (
  organizationId: string,
  name: string,
  slug: string | null,
) => {
  seq += 1;
  const id = `${P}planted-${seq}`;
  await db.workspace.create({ data: { id, name, slug, organizationId } });
  return id;
};

const bySlug = async (organizationId: string, slug: string) =>
  db.workspace.findUnique({
    where: { organizationId_slug: { organizationId, slug } },
    select: { id: true, name: true },
  });

/** `Math.random()` values whose base-36 text starts with these six characters. */
const randomFor = (tail: string) => (parseInt(tail, 36) + 0.5) / 36 ** 6;

const reset = async () => {
  const users = await db.user.findMany({
    where: { id: { startsWith: P } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);
  const planted = await db.organization.findMany({
    where: { id: { startsWith: P } },
    select: { id: true },
  });
  const orgIds = planted.map((o) => o.id);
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
  workspaceService = await import("./workspace-service");
  await reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await reset();
  await db.$disconnect();
});

describe.skipIf(!PROOF_URL)("two vaults with one name", () => {
  it("a second vault made with a taken name is accepted, with its own slug", async () => {
    const user = await makeUser("make");
    const org = await makeOrg("make", user.id, user.email);

    const first = await workspaceService.createOrgWorkspace(org, user.id, {
      name: "Team keys",
    });
    const second = await workspaceService.createOrgWorkspace(org, user.id, {
      name: "Team keys",
    });

    expect(first.slug).toBe("team-keys");
    expect(second.name).toBe("Team keys");
    expect(second.slug).toMatch(/^team-keys-[a-z0-9]{6}$/);
    // Each slug finds its own vault, and only that one.
    expect((await bySlug(org, first.slug!))?.id).toBe(first.id);
    expect((await bySlug(org, second.slug!))?.id).toBe(second.id);
    expect(
      await db.workspace.count({
        where: { organizationId: org, name: "Team keys" },
      }),
    ).toBe(2);
  });

  it("a rename to a taken name is accepted, with its own slug", async () => {
    const user = await makeUser("ren");
    const org = await makeOrg("ren", user.id, user.email);
    const ops = await workspaceService.createOrgWorkspace(org, user.id, {
      name: "Ops",
    });
    const other = await workspaceService.createOrgWorkspace(org, user.id, {
      name: "Staging",
    });

    const renamed = await workspaceService.updateOrgWorkspace(org, other.id, {
      name: "Ops",
    });

    expect(renamed.name).toBe("Ops");
    expect(renamed.slug).toMatch(/^ops-[a-z0-9]{6}$/);
    expect((await bySlug(org, "ops"))?.id).toBe(ops.id);
    expect((await bySlug(org, renamed.slug!))?.id).toBe(other.id);
    // The old slug is free again.
    expect(await bySlug(org, "staging")).toBeNull();
  });

  it("the same name in another organization gets the plain slug", async () => {
    const user = await makeUser("two");
    const orgA = await makeOrg("two-a", user.id, user.email);
    const orgB = await makeOrg("two-b", user.id, user.email);

    const a = await workspaceService.createOrgWorkspace(orgA, user.id, {
      name: "Shared name",
    });
    const b = await workspaceService.createOrgWorkspace(orgB, user.id, {
      name: "Shared name",
    });
    const moved = await workspaceService.createOrgWorkspace(orgB, user.id, {
      name: "Elsewhere",
    });
    await workspaceService.createOrgWorkspace(orgA, user.id, { name: "Free" });
    const renamed = await workspaceService.updateOrgWorkspace(orgB, moved.id, {
      name: "Free",
    });

    expect(a.slug).toBe("shared-name");
    expect(b.slug).toBe("shared-name");
    expect(renamed.slug).toBe("free");
  });

  it("a rename with no clash gives the plain slug, as before", async () => {
    const user = await makeUser("plain");
    const org = await makeOrg("plain", user.id, user.email);
    const vault = await workspaceService.createOrgWorkspace(org, user.id, {
      name: "Before",
    });

    const renamed = await workspaceService.updateOrgWorkspace(org, vault.id, {
      name: "  After that  ",
    });

    expect(renamed).toMatchObject({ name: "After that", slug: "after-that" });
  });

  it("a rename that only changes case or a symbol keeps the vault's slug", async () => {
    const user = await makeUser("keep");
    const org = await makeOrg("keep", user.id, user.email);
    const plain = await workspaceService.createOrgWorkspace(org, user.id, {
      name: "Ops",
    });
    const tailed = await workspaceService.createOrgWorkspace(org, user.id, {
      name: "Ops",
    });
    expect(tailed.slug).toMatch(/^ops-[a-z0-9]{6}$/);

    const plainAgain = await workspaceService.updateOrgWorkspace(
      org,
      plain.id,
      {
        name: "OPS!",
      },
    );
    const tailedAgain = await workspaceService.updateOrgWorkspace(
      org,
      tailed.id,
      { name: "ops" },
    );

    expect(plainAgain).toMatchObject({ name: "OPS!", slug: "ops" });
    expect(tailedAgain).toMatchObject({ name: "ops", slug: tailed.slug });
  });

  it("a write that loses the race for a slug lands with a fresh one", async () => {
    const user = await makeUser("race");
    const org = await makeOrg("race", user.id, user.email);
    await plantVault(org, "Ops", "ops");
    const holder = await plantVault(org, "Ops", "ops-aaaaaa");
    const target = await plantVault(org, "Other", "other");

    // The first tail is the one the planted vault holds: PostgreSQL refuses
    // that write. The second tail is free.
    const random = vi
      .spyOn(Math, "random")
      .mockReturnValueOnce(randomFor("aaaaaa"))
      .mockReturnValueOnce(randomFor("bbbbbb"));
    const made = await workspaceService.createOrgWorkspace(org, user.id, {
      name: "Ops",
    });
    expect(made.slug).toBe("ops-bbbbbb");

    random
      .mockReturnValueOnce(randomFor("aaaaaa"))
      .mockReturnValueOnce(randomFor("cccccc"));
    const renamed = await workspaceService.updateOrgWorkspace(org, target, {
      name: "Ops",
    });
    expect(renamed.slug).toBe("ops-cccccc");

    expect((await bySlug(org, "ops-aaaaaa"))?.id).toBe(holder);
  });

  it("a write that loses the race twice is a conflict, and writes nothing", async () => {
    const user = await makeUser("twice");
    const org = await makeOrg("twice", user.id, user.email);
    await plantVault(org, "Ops", "ops");
    await plantVault(org, "Ops", "ops-aaaaaa");
    const target = await plantVault(org, "Other", "other");
    const before = await db.workspace.count({ where: { organizationId: org } });

    vi.spyOn(Math, "random").mockReturnValue(randomFor("aaaaaa"));

    await expect(
      workspaceService.createOrgWorkspace(org, user.id, { name: "Ops" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      workspaceService.updateOrgWorkspace(org, target, { name: "Ops" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await db.workspace.count({ where: { organizationId: org } })).toBe(
      before,
    );
    expect((await bySlug(org, "other"))?.name).toBe("Other");
  });
});

/**
 * The slug column may be empty, and the unique key lets any number of
 * vaults with no slug live in one organization. Such a vault holds no slug,
 * so it never counts as the holder of one, and a rename gives it a slug by
 * the same rule as any other vault.
 */
describe.skipIf(!PROOF_URL)("a vault with no slug", () => {
  const slugOf = async (id: string) =>
    (
      await db.workspace.findUniqueOrThrow({
        where: { id },
        select: { slug: true },
      })
    ).slug;

  it("two vaults with no slug and one name live in one organization", async () => {
    const user = await makeUser("none-two");
    const org = await makeOrg("none-two", user.id, user.email);
    const a = await plantVault(org, "Same", null);
    const b = await plantVault(org, "Same", null);

    expect(await slugOf(a)).toBeNull();
    expect(await slugOf(b)).toBeNull();
  });

  it("a rename with no clash gives it the plain slug of the new name", async () => {
    const user = await makeUser("none-plain");
    const org = await makeOrg("none-plain", user.id, user.email);
    const a = await plantVault(org, "Old", null);
    const other = await plantVault(org, "Old", null);

    const renamed = await workspaceService.updateOrgWorkspace(org, a, {
      name: "New Name",
    });

    expect(renamed).toMatchObject({ name: "New Name", slug: "new-name" });
    expect(await slugOf(other)).toBeNull();
  });

  it("a rename to its own name gives it the plain slug", async () => {
    const user = await makeUser("none-own");
    const org = await makeOrg("none-own", user.id, user.email);
    const a = await plantVault(org, "Ops", null);

    const renamed = await workspaceService.updateOrgWorkspace(org, a, {
      name: "Ops",
    });

    expect(renamed).toMatchObject({ name: "Ops", slug: "ops" });
  });

  it("a rename to a name whose slug is held gives it a tail", async () => {
    const user = await makeUser("none-held");
    const org = await makeOrg("none-held", user.id, user.email);
    const holder = await plantVault(org, "Ops", "ops");
    const a = await plantVault(org, "Other", null);

    const renamed = await workspaceService.updateOrgWorkspace(org, a, {
      name: "Ops",
    });

    expect(renamed.slug).toMatch(/^ops-[a-z0-9]{6}$/);
    expect((await bySlug(org, "ops"))?.id).toBe(holder);
    expect((await bySlug(org, renamed.slug!))?.id).toBe(a);
  });

  it("an update with no name leaves the slug empty", async () => {
    const user = await makeUser("none-same");
    const org = await makeOrg("none-same", user.id, user.email);
    const a = await plantVault(org, "Ops", null);

    const same = await workspaceService.updateOrgWorkspace(org, a, {});

    expect(same).toMatchObject({ name: "Ops", slug: null });
  });

  it("a new vault with the name of a vault with no slug gets the plain slug", async () => {
    const user = await makeUser("none-beside");
    const org = await makeOrg("none-beside", user.id, user.email);
    const a = await plantVault(org, "Ops", null);

    const made = await workspaceService.createOrgWorkspace(org, user.id, {
      name: "Ops",
    });

    expect(made.slug).toBe("ops");
    expect(await slugOf(a)).toBeNull();
  });

  it("two vaults with no slug renamed to one name: the second gets a tail", async () => {
    const user = await makeUser("none-both");
    const org = await makeOrg("none-both", user.id, user.email);
    const a = await plantVault(org, "X", null);
    const b = await plantVault(org, "Y", null);

    const first = await workspaceService.updateOrgWorkspace(org, a, {
      name: "Ops",
    });
    const second = await workspaceService.updateOrgWorkspace(org, b, {
      name: "Ops",
    });

    expect(first.slug).toBe("ops");
    expect(second.slug).toMatch(/^ops-[a-z0-9]{6}$/);
  });
});
