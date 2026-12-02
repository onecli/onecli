import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof";

const PROOF_URL = proofDatabaseUrl();
const P = "testkeyproof-";
const state = vi.hoisted(() => ({ fail: false, warnings: [] as string[] }));

vi.mock("./secret-service", async (importOriginal) => {
  const real = await importOriginal<typeof import("./secret-service")>();
  return {
    ...real,
    buildSecretCreate: (...args: Parameters<typeof real.buildSecretCreate>) => {
      if (state.fail) throw new Error("seed encryption unavailable");
      return real.buildSecretCreate(...args);
    },
  };
});
vi.mock("../lib/logger", async () => {
  const { default: pino } = await import("pino");
  return {
    logger: pino(
      { level: "trace" },
      { write: (line: string) => void state.warnings.push(line) },
    ),
  };
});

type Db = typeof import("@onecli/db").db;
let db: Db;
let orgs: typeof import("./organization-service");
let permissions: typeof import("./permission-service");
let crypto: ReturnType<typeof import("../providers").getCrypto>;
let seq = 0;

const makeUser = async () => {
  const id = `${P}${++seq}`;
  return db.user.create({
    data: { id, email: `${id}@example.com`, externalAuthId: `${id}-auth` },
  });
};

const clean = async () => {
  const members = await db.organizationMember.findMany({
    where: { userId: { startsWith: P } },
    select: { organizationId: true },
  });
  const ids = members.map((m) => m.organizationId);
  const scope = { organizationId: { in: ids } };
  await db.auditLog.deleteMany({ where: scope });
  await db.policyRuleV2.deleteMany({
    where: { OR: [scope, { workspace: scope }] },
  });
  await db.secret.deleteMany({ where: { workspace: scope } });
  await db.accessProfile.deleteMany({ where: scope });
  await db.workspace.deleteMany({ where: scope });
  await db.organizationMember.deleteMany({ where: scope });
  await db.organization.deleteMany({ where: { id: { in: ids } } });
  await db.user.deleteMany({ where: { id: { startsWith: P } } });
};

describe.skipIf(!PROOF_URL)(
  "a new organization's Test key (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString(
        "base64",
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200 })),
      );
      ({ db } = await import("@onecli/db"));
      const { ensureEditionDefaults } = await import("../edition-defaults");
      ensureEditionDefaults();
      orgs = await import("./organization-service");
      permissions = await import("./permission-service");
      crypto = (await import("../providers")).getCrypto();
    });
    beforeEach(async () => {
      state.fail = false;
      state.warnings.length = 0;
      await clean();
    });
    afterAll(async () => {
      await clean();
      vi.unstubAllGlobals();
      await db.$disconnect();
    });

    const assertSeed = async (
      organizationId: string,
      vaultId: string,
      userId: string,
    ) => {
      const rows = await db.secret.findMany({
        where: { workspaceId: vaultId, workspace: { organizationId } },
      });
      expect(rows).toHaveLength(1);
      const item = rows[0];
      if (!item) throw new Error("no seeded item");
      expect(item).toMatchObject({
        name: "Test key",
        type: "generic",
        hostPattern: "httpbin.org",
        injectionConfig: {
          headerName: "Authorization",
          valueFormat: "Bearer {value}",
        },
        currentVersion: 1,
      });
      const { ciphertextOwner } = await import("../lib/ciphertext-owners");
      if (!item.encryptedValue) throw new Error("no seeded value");
      const value = await crypto.decrypt(
        item.encryptedValue,
        ciphertextOwner("secret", organizationId, item.id),
      );
      expect(value).toMatch(/^onecli-test-[a-f0-9]{32}$/);
      const versions = await db.itemVersion.findMany({
        where: { secretId: item.id, organizationId },
      });
      expect(versions).toHaveLength(1);
      const version = versions[0];
      if (!version?.encryptedValue) throw new Error("no first version");
      expect(
        await crypto.decrypt(
          version.encryptedValue,
          ciphertextOwner("itemVersion", organizationId, version.id),
        ),
      ).toBe(value);
      const permission = permissions.itemPermissionsFrom(
        { table: "secret", id: item.id },
        await permissions.loadVaultPermissionRules(organizationId, vaultId),
      );
      expect(permission).toMatchObject({ item: "allow" });
      const audit = await db.auditLog.findMany({
        where: {
          organizationId,
          workspaceId: vaultId,
          service: "secret",
          action: "create",
        },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        userId,
        metadata: { itemId: item.id, name: "Test key", seeded: true },
      });
      expect(JSON.stringify(audit) + state.warnings.join("\n")).not.toContain(
        value,
      );
    };

    it("seeds a real key with a version, published allow permission and an audit after fresh ensure", async () => {
      const user = await makeUser();
      const made = await orgs.ensureUserOrganization(user.id, user.email);
      expect(made.created).toBe(true);
      await assertSeed(made.organization.id, made.workspace.id, user.id);
      await orgs.ensureUserOrganization(user.id, user.email);
      await assertSeed(made.organization.id, made.workspace.id, user.id);
    });

    it("also seeds direct bootstrap, but not a joining member's Personal vault", async () => {
      const owner = await makeUser();
      const made = await orgs.bootstrapOrganization(owner.id, owner.email);
      await assertSeed(made.organization.id, made.workspace.id, owner.id);
      const member = await makeUser();
      await db.$transaction((tx) =>
        orgs.provisionMemberWithWorkspace(
          made.organization.id,
          member.id,
          member.email,
          "member",
          tx,
        ),
      );
      const vault = await db.workspace.findFirstOrThrow({
        where: {
          organizationId: made.organization.id,
          personalUserId: member.id,
        },
      });
      expect(await db.secret.count({ where: { workspaceId: vault.id } })).toBe(
        0,
      );
    });

    it("a failing seed is logged and never fails sign-up or retries on converge", async () => {
      state.fail = true;
      const user = await makeUser();
      const made = await orgs.ensureUserOrganization(user.id, user.email);
      expect(made.created).toBe(true);
      expect(
        await db.organizationMember.count({
          where: { userId: user.id, organizationId: made.organization.id },
        }),
      ).toBe(1);
      expect(
        await db.secret.count({ where: { workspaceId: made.workspace.id } }),
      ).toBe(0);
      expect(state.warnings.join("\n")).toContain(
        "new-org test key seed failed",
      );
      state.fail = false;
      await orgs.ensureUserOrganization(user.id, user.email);
      expect(
        await db.secret.count({ where: { workspaceId: made.workspace.id } }),
      ).toBe(0);
    });
  },
);
