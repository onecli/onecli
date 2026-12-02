import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { holdVaultLock } from "../testing/hold-vault-lock.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";
import { CAN_SEAL } from "../testing/crypto-stand-in.js";

/**
 * Fail closed for sensitive changes, on real PostgreSQL.
 *
 * Each moved action runs under `withAuditTx` exactly as its route calls it,
 * and its audit row is made to fail for real: the row names an organization
 * the actor is not a member of, so the ownership check refuses it inside the
 * transaction. The change must then be rolled back (not created, not
 * revoked, not changed), and the caller gets FORBIDDEN.
 *
 * Each case has its negative control: the same action under plain
 * `withAudit` with the same refused row commits the change, which is what
 * `withAuditTx` exists to prevent. A second control proves the happy path:
 * with an owned row, the change and its row both commit.
 *
 * Also here: a database error in the audit write (not a refusal) rolls back
 * too, and the gateway flush runs only after the commit.
 *
 * Moved actions covered: managing key create and revoke (`/v2/keys`), the
 * onecli login key (cli-auth confirm), policy rule create, update, delete,
 * reorder, default and publish, and grant set and remove (secret). The
 * join flow has its own proof under `private/services/`. Role changes, directory
 * tokens, member removal and the web org key are private or web code; each
 * has its own unit test.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let audit: typeof import("./audit-service");

const P = "s9tx-";
const ORG = `${P}org`;
const FOREIGN_ORG = `${P}foreign-org`;
const WS = `${P}ws`;
const OWNER = `${P}owner`;
const OUTSIDER = `${P}outsider`;
const AGENT = `${P}agent`;
const SECRET = `${P}secret`;
const email = (id: string) => `${id}@example.com`;

/** A row the ownership check refuses: the owner is no member of it. */
const refused = {
  organizationId: FOREIGN_ORG,
  userId: OWNER,
  userEmail: email(OWNER),
  action: "update" as const,
  service: "secret" as const,
  metadata: { probe: "refused" },
};

/** A row the check accepts. */
const owned = { ...refused, organizationId: ORG, metadata: { probe: "ok" } };

const orgScope = { organizationId: ORG } as const;
const grantScope = { workspaceId: WS, organizationId: ORG } as const;

const cleanup = async () => {
  await db.auditLog.deleteMany({ where: { userId: { startsWith: P } } });
  await db.policyRuleV2.deleteMany({
    where: { organizationId: { in: [ORG, FOREIGN_ORG] } },
  });
  await db.policyRuleV2.deleteMany({ where: { workspaceId: WS } });
  await db.cliAuthSession.deleteMany({ where: { code: { startsWith: P } } });
  await db.managingKey.deleteMany({ where: { userId: { startsWith: P } } });
  await db.secret.deleteMany({ where: { workspaceId: { startsWith: P } } });
  await db.agent.deleteMany({ where: { workspaceId: { startsWith: P } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: [ORG, FOREIGN_ORG] } },
  });
  await db.workspace.deleteMany({
    where: { organizationId: { in: [ORG, FOREIGN_ORG] } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: [ORG, FOREIGN_ORG] } },
  });
  await db.organization.deleteMany({
    where: { id: { in: [ORG, FOREIGN_ORG] } },
  });
  await db.user.deleteMany({ where: { id: { startsWith: P } } });
};

/** Every audit row this suite wrote. */
const auditRows = () =>
  db.auditLog.findMany({ where: { userId: { startsWith: P } } });

/** Runs `run(refused)`, expects FORBIDDEN, and no audit row. */
const expectRefused = async (run: () => Promise<unknown>) => {
  await expect(run()).rejects.toMatchObject({
    name: "ServiceError",
    code: "FORBIDDEN",
  });
  expect(await auditRows()).toEqual([]);
};

const fetchSpy = vi.fn<
  (url: string | URL | Request, init?: RequestInit) => Promise<Response>
>(async () => new Response("{}", { status: 404 }));

/** The gateway's door for the api: a flush goes through it or not at all. */
const DOOR_URL = "http://gateway.s9tx.invalid:10255";
const DOOR_ENV = ["GATEWAY_INTERNAL_URL", "GATEWAY_INTERNAL_SECRET"] as const;
const envBefore = new Map<string, string | undefined>();

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  process.env.CREDENTIAL_PEPPER_SECRET =
    "s9tx-proof-credential-pepper-0123456789ab";
  // Read at module load, so set before the imports below. Put back after.
  for (const name of DOOR_ENV) envBefore.set(name, process.env[name]);
  process.env.GATEWAY_INTERNAL_URL = DOOR_URL;
  process.env.GATEWAY_INTERNAL_SECRET = "s9tx-door".repeat(5);
  // The gateway cache flush is an outbound call: counted, never sent.
  vi.stubGlobal("fetch", fetchSpy);
  ({ db } = await import("@onecli/db"));
  audit = await import("./audit-service");
  const providers = await import("../providers");
  providers.initRuleActionGate({ assertAllowed: async () => {} });
  providers.initPolicyValidator({ validate: async () => {} });
  providers.initCrypto({
    ...CAN_SEAL,
    encrypt: async (v: string) => `enc:${v}`,
    decrypt: async (v: string) => v.replace(/^enc:/, ""),
  });
  await cleanup();
  for (const id of [OWNER, OUTSIDER]) {
    await db.user.create({
      data: { id, email: email(id), externalAuthId: `${id}-auth`, name: id },
    });
  }
  for (const [org, owner] of [
    [ORG, OWNER],
    [FOREIGN_ORG, OUTSIDER],
  ] as const) {
    await db.organization.create({ data: { id: org, name: org, slug: org } });
    await db.organizationMember.create({
      data: {
        organizationId: org,
        userId: owner,
        userEmail: email(owner),
        role: "owner",
      },
    });
  }
  const { vaultAccessProfileCreate } = await import("./access-profile-service");
  await db.workspace.create({
    data: {
      id: WS,
      name: WS,
      organizationId: ORG,
      createdByUserId: OWNER,
      accessProfile: vaultAccessProfileCreate(ORG),
    },
  });
  await db.agent.create({
    data: {
      id: AGENT,
      workspaceId: WS,
      name: "Agent",
      identifier: `${P}agent`,
    },
  });
  // On its vault's profile: an agent with no row has no access.
  const link = await db.accessProfileVault.findFirstOrThrow({
    where: { vaultId: WS, organizationId: ORG },
  });
  await db.agentProfile.create({
    data: { agentId: AGENT, profileId: link.profileId, organizationId: ORG },
  });
  await db.secret.create({
    data: {
      id: SECRET,
      workspaceId: WS,
      name: "Key",
      type: "generic",
      encryptedValue: "enc:value",
      hostPattern: "api.example.test",
    },
  });
});

beforeEach(async () => {
  if (!PROOF_URL) return;
  await db.auditLog.deleteMany({ where: { userId: { startsWith: P } } });
  fetchSpy.mockClear();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const [name, value] of envBefore) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  if (!PROOF_URL) return;
  await cleanup();
});

describe.skipIf(!PROOF_URL)("withAuditTx (real PostgreSQL)", () => {
  it("commits the change and its row together, and flushes only after", async () => {
    const { createManagingKey } = await import("./managing-key-service");
    let flushesInside = -1;
    const made = await audit.withAuditTx(
      async (tx) => {
        const key = await createManagingKey(
          {
            organizationId: ORG,
            userId: OWNER,
            name: `${P}happy`,
            permissions: ["manage"],
            expiresAt: null,
            createdVia: "dashboard",
          },
          tx,
        );
        flushesInside = fetchSpy.mock.calls.length;
        return key;
      },
      () => owned,
    );
    expect(await db.managingKey.count({ where: { id: made.key.id } })).toBe(1);
    expect(await auditRows()).toHaveLength(1);
    // No gateway flush ran inside the transaction. One ran after it: the
    // row's organization, through the gateway's door, by scope and no key.
    expect(flushesInside).toBe(0);
    expect(
      fetchSpy.mock.calls.map(([url, init]) => [
        String(url),
        init?.method,
        typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      ]),
    ).toEqual([
      [
        `${DOOR_URL}/internal/cache/invalidate`,
        "POST",
        { organizationId: ORG },
      ],
    ]);
  });

  it("rolls back when the audit write itself fails (a database error)", async () => {
    const { createManagingKey } = await import("./managing-key-service");
    await expect(
      audit.withAuditTx(
        (tx) =>
          createManagingKey(
            {
              organizationId: ORG,
              userId: OWNER,
              name: `${P}db-error`,
              permissions: ["manage"],
              expiresAt: null,
              createdVia: "dashboard",
            },
            tx,
          ),
        // A user id with no user row: the insert fails its foreign key.
        () => ({ ...owned, organizationId: undefined, userId: `${P}ghost` }),
      ),
    ).rejects.toThrow();
    expect(
      await db.managingKey.count({ where: { name: `${P}db-error` } }),
    ).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("managing key create: refused row, no key (control: withAudit keeps it)", async () => {
    const { createManagingKey } = await import("./managing-key-service");
    const input = (name: string) => ({
      organizationId: ORG,
      userId: OWNER,
      name,
      permissions: ["manage" as const],
      expiresAt: null,
      createdVia: "dashboard" as const,
    });
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => createManagingKey(input(`${P}refused`), tx),
        () => refused,
      ),
    );
    expect(await db.managingKey.count({ where: { name: `${P}refused` } })).toBe(
      0,
    );
    await audit.withAudit(
      () => createManagingKey(input(`${P}ctl`)),
      () => refused,
    );
    expect(await db.managingKey.count({ where: { name: `${P}ctl` } })).toBe(1);
  });

  it("managing key revoke: refused row, key still live (control: withAudit revokes)", async () => {
    const { createManagingKey, revokeManagingKey } =
      await import("./managing-key-service");
    const { key } = await createManagingKey({
      organizationId: ORG,
      userId: OWNER,
      name: `${P}to-revoke`,
      permissions: ["manage"],
      expiresAt: null,
      createdVia: "dashboard",
    });
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => revokeManagingKey(ORG, OWNER, key.id, tx),
        () => refused,
      ),
    );
    const live = await db.managingKey.findUniqueOrThrow({
      where: { id: key.id },
    });
    expect(live.revokedAt).toBeNull();
    await audit.withAudit(
      () => revokeManagingKey(ORG, OWNER, key.id),
      () => refused,
    );
    const revoked = await db.managingKey.findUniqueOrThrow({
      where: { id: key.id },
    });
    expect(revoked.revokedAt).not.toBeNull();
  });

  it("onecli login key: refused row, no key and the session stays pending", async () => {
    const { confirmCliAuthSession } = await import("./cli-auth-service");
    const code = `${P}code`;
    await db.cliAuthSession.create({
      data: { code, expiresAt: new Date(Date.now() + 60_000) },
    });
    const confirm = { code, organizationId: ORG, userId: OWNER };
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => confirmCliAuthSession(confirm, tx),
        () => refused,
      ),
    );
    expect(
      await db.cliAuthSession.findUniqueOrThrow({ where: { code } }),
    ).toMatchObject({ status: "pending", managingKeyId: null });
    expect(
      await db.managingKey.count({
        where: { userId: OWNER, createdVia: "cli_login" },
      }),
    ).toBe(0);
    await audit.withAudit(
      () => confirmCliAuthSession(confirm),
      () => refused,
    );
    expect(
      await db.cliAuthSession.findUniqueOrThrow({ where: { code } }),
    ).toMatchObject({ status: "confirmed" });
  });

  it("policy rule create, update, reorder, default, delete and publish roll back", async () => {
    const policy = await import("./policy-service");
    const rule = (name: string) => ({
      name,
      action: "block" as const,
      targets: [
        { kind: "network" as const, hostPattern: `${name}.example.test` },
      ],
    });
    const drafts = () =>
      db.policyRuleV2.findMany({
        where: { organizationId: ORG, status: "draft", isDefault: false },
        orderBy: { priority: "asc" },
      });
    const generations = async () =>
      (
        await db.policyRuleV2.aggregate({
          where: { organizationId: ORG, status: "published" },
          _max: { generation: true },
        })
      )._max.generation;

    // Create.
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => policy.createPolicyRule(orgScope, rule("refused"), OWNER, tx),
        () => refused,
      ),
    );
    expect(await drafts()).toEqual([]);
    // Control: under withAudit the same create commits.
    const a = await audit.withAudit(
      () => policy.createPolicyRule(orgScope, rule("alpha"), OWNER),
      () => refused,
    );
    const b = await policy.createPolicyRule(orgScope, rule("beta"), OWNER);
    const generation = await generations();

    // Update.
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) =>
          policy.updatePolicyRule(
            orgScope,
            a.id,
            { name: "renamed" },
            OWNER,
            tx,
          ),
        () => refused,
      ),
    );
    expect((await drafts()).map((r) => r.name)).toEqual(["alpha", "beta"]);

    // Reorder.
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => policy.reorderPolicyRules(orgScope, [b.id, a.id], OWNER, tx),
        () => refused,
      ),
    );
    expect((await drafts()).map((r) => r.name)).toEqual(["alpha", "beta"]);

    // Default action.
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => policy.setPolicyDefaultAction(orgScope, "block", OWNER, tx),
        () => refused,
      ),
    );
    expect((await policy.getPolicyDefault(orgScope, "draft")).action).toBe(
      "allow",
    );

    // Delete.
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => policy.deletePolicyRule(orgScope, a.id, OWNER, tx),
        () => refused,
      ),
    );
    expect(await drafts()).toHaveLength(2);

    // Publish.
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => policy.publishPolicy(orgScope, OWNER, tx),
        () => refused,
      ),
    );
    // Nothing above published a new generation.
    expect(await generations()).toBe(generation);

    // Control for the rest: under withAudit the delete commits.
    await audit.withAudit(
      () => policy.deletePolicyRule(orgScope, a.id, OWNER),
      () => refused,
    );
    expect((await drafts()).map((r) => r.name)).toEqual(["beta"]);
  });

  it("keeps Prisma's five seconds unless a caller passes other limits", async () => {
    // A grant write takes its vault's lock. Another writer holds it, so
    // the write waits inside its own transaction for longer than the
    // default limit.
    const grants = await import("./grants-service");
    const { VAULT_POLICY_TX_OPTIONS } = await import("./permission-service");
    const attached = async () =>
      (await grants.getAgentGrants(grantScope, AGENT)).secrets.map(
        (s) => s.secretId,
      );
    const row = { ...owned, workspaceId: WS };
    const set = (tx: Parameters<Parameters<typeof audit.withAuditTx>[0]>[0]) =>
      grants.setSecretGrant(grantScope, AGENT, SECRET, OWNER, tx);

    // With no limits passed: rolled back, no grant and no audit row.
    const first = await holdVaultLock(db, WS, 7_000);
    await expect(audit.withAuditTx(set, () => row)).rejects.toThrow();
    await first.released;
    expect(await attached()).toEqual([]);
    expect(await auditRows()).toEqual([]);

    // With the vault policy limits, as the grant routes and the "Always
    // allow" click pass them: committed, with its row.
    const second = await holdVaultLock(db, WS, 7_000);
    await audit.withAuditTx(set, () => row, VAULT_POLICY_TX_OPTIONS);
    await second.released;
    expect(await attached()).toEqual([SECRET]);
    expect(await auditRows()).toHaveLength(1);
    await grants.removeSecretGrant(grantScope, AGENT, SECRET, OWNER);
  }, 60_000);

  it("grant set and remove roll back (control: withAudit attaches)", async () => {
    const grants = await import("./grants-service");
    const attached = async () =>
      (await grants.getAgentGrants(grantScope, AGENT)).secrets.map(
        (s) => s.secretId,
      );
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => grants.setSecretGrant(grantScope, AGENT, SECRET, OWNER, tx),
        () => refused,
      ),
    );
    expect(await attached()).toEqual([]);
    await audit.withAudit(
      () => grants.setSecretGrant(grantScope, AGENT, SECRET, OWNER),
      () => refused,
    );
    expect(await attached()).toEqual([SECRET]);
    await expectRefused(() =>
      audit.withAuditTx(
        (tx) => grants.removeSecretGrant(grantScope, AGENT, SECRET, OWNER, tx),
        () => refused,
      ),
    );
    expect(await attached()).toEqual([SECRET]);
    // The happy path, inside the transaction, reads its own write back.
    const removed = await audit.withAuditTx(
      (tx) => grants.removeSecretGrant(grantScope, AGENT, SECRET, OWNER, tx),
      () => ({ ...owned, workspaceId: WS }),
    );
    expect(removed.grants.secrets).toEqual([]);
    expect(await attached()).toEqual([]);
  });
});
