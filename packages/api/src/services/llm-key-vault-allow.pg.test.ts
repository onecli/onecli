import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  backendPid,
  deferred,
  proofDatabaseUrl,
  waitForBlockedBy,
} from "../testing/pg-proof.js";
import { CAN_SEAL } from "../testing/crypto-stand-in.js";
import { useOwnPool } from "../testing/pg-own-pool.js";
import { whileRefusingAuditRows } from "../testing/pg-refuse-audit-rows.js";

/**
 * A vault's first LLM key on REAL PostgreSQL: a vault that can reach no key
 * has the first one added allowed on it.
 *
 * Asserted through the real permission writer and the real credential
 * resolver (`resolveVaultLlmCredential`, the gateway's own predicate), never
 * a re-derivation: "allowed" here means exactly what the gateway will mean
 * at request time, which is the whole point of the feature.
 *
 * The laws, each with its planted negative control:
 *  - A GENERIC secret is never allowed by itself (the fail-closed default
 *    must survive the convenience).
 *  - A key added later is allowed only when the vault reaches NO key: a
 *    second key widens nothing.
 *  - The org/vault fence holds: a foreign vault's key is allowed on
 *    nothing, and a key here never reaches another vault.
 *  - Two keys added at once: one is allowed, never both.
 *
 * Env-gated like the other proof suites; see load-rules.pg.test.ts.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type VaultAllow = typeof import("./llm-key-vault-allow");
type Permissions = typeof import("./permission-service");
type LlmCredential = typeof import("./llm-credential-service");
type Secrets = typeof import("./secret-service");

let db: Db;
let release: () => Promise<void> = async () => {};
/**
 * Connections held at once, at most, by one case here: 1 (the case's own
 * transaction holding the vault's lock) + 2 (the adds parked on it) + 1
 * (the query that watches them).
 */
const HELD_AT_ONCE = 1 + 2 + 1;
/** This file's pool: what is held at once, and one for the reads around. */
const POOL = HELD_AT_ONCE + 1;
let vaultAllow: VaultAllow;
let perm: Permissions;
let llm: LlmCredential;
let secretService: Secrets;

const P = "laa-";
const ORG = `${P}org`;
const WORKSPACE = `${P}ws`;
const OTHER_ORG = `${P}other-org`;
const OTHER_WORKSPACE = `${P}other-ws`;
const ANTHROPIC = `${P}anthropic`;
const OPENAI = `${P}openai`;
const GENERIC = `${P}generic`;
/** Planted cross-tenant control: another org's key, never allowed here. */
const FOREIGN_KEY = `${P}foreign-key`;
/** The organization's owner: every real organization has one. */
const OWNER = `${P}owner`;

const reset = async () => {
  await db.auditLog.deleteMany({ where: { workspaceId: { startsWith: P } } });
  await db.organizationMember.deleteMany({
    where: { organizationId: { startsWith: P } },
  });
  await db.user.deleteMany({ where: { id: { startsWith: P } } });
  await db.policyRuleV2.deleteMany({
    where: {
      OR: [
        { workspaceId: { startsWith: P } },
        { organizationId: { startsWith: P } },
      ],
    },
  });
  await db.secret.deleteMany({
    where: { OR: [{ id: { startsWith: P } }, { workspaceId: WORKSPACE }] },
  });
  await db.workspace.deleteMany({ where: { id: { startsWith: P } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { startsWith: P } },
  });
  await db.organization.deleteMany({ where: { id: { startsWith: P } } });
};

const makeSecret = (
  id: string,
  type: string,
  over: Record<string, unknown> = {},
) =>
  db.secret.create({
    data: {
      id,
      name: id,
      type,
      hostPattern: type === "openai" ? "api.openai.com" : "api.anthropic.com",
      scope: "workspace",
      workspaceId: WORKSPACE,
      valueSource: "inline",
      // A readable value, so the resolver answers as it would in production.
      encryptedValue: `enc:${id}`,
      ...over,
    },
  });

/** The keys a vault allows, read back as the gateway reads its rules. */
const allowed = async (workspaceId = WORKSPACE, organizationId = ORG) =>
  (await perm.loadVaultPermissionRules(organizationId, workspaceId))
    .filter((rule) => perm.levelOfRule(rule) === "allow")
    .flatMap((rule) =>
      rule.targets.flatMap((t) => (t.secretId ? [t.secretId] : [])),
    )
    .sort();

/** What the GATEWAY would resolve for a session on the vault: the claim
 * that matters. */
const resolved = async (workspaceId = WORKSPACE, organizationId = ORG) =>
  (await llm.resolveVaultLlmCredential(workspaceId, organizationId))
    ?.secretId ?? null;

/** Someone allows a key on the vault, and it is live. */
const allowByHand = (secretId: string) =>
  perm.withVaultPolicyTx(WORKSPACE, null, (tx) =>
    perm.writeServicePermissionsInTx(
      tx,
      ORG,
      WORKSPACE,
      { table: "secret", id: secretId },
      perm.KEY_DEFAULT,
      null,
    ),
  );

beforeAll(async () => {
  if (!PROOF_URL) return;
  ({ db, release } = await useOwnPool(PROOF_URL, POOL));
  vaultAllow = await import("./llm-key-vault-allow");
  perm = await import("./permission-service");
  llm = await import("./llm-credential-service");
  secretService = await import("./secret-service");
  // createSecret encrypts through the crypto provider; the local AES arm is
  // what a self-host runs, so the end-to-end tests exercise a real value.
  const providers = await import("../providers");
  providers.initCrypto({
    ...CAN_SEAL,
    encrypt: async (v: string) => `enc:${v}`,
    decrypt: async (v: string) => v.replace(/^enc:/, ""),
  });
  await reset();

  for (const id of [ORG, OTHER_ORG]) {
    await db.organization.create({ data: { id, name: id, slug: id } });
  }
  await db.user.create({
    data: {
      id: OWNER,
      email: `${OWNER}@example.com`,
      name: "Owner",
      externalAuthId: OWNER,
    },
  });
  await db.organizationMember.create({
    data: {
      organizationId: ORG,
      userId: OWNER,
      userEmail: `${OWNER}@example.com`,
      role: "owner",
    },
  });
  const { vaultAccessProfileCreate } = await import("./access-profile-service");
  await db.workspace.create({
    data: {
      id: WORKSPACE,
      name: WORKSPACE,
      organizationId: ORG,
      accessProfile: vaultAccessProfileCreate(ORG),
    },
  });
  await db.workspace.create({
    data: {
      id: OTHER_WORKSPACE,
      name: OTHER_WORKSPACE,
      organizationId: OTHER_ORG,
      accessProfile: vaultAccessProfileCreate(OTHER_ORG),
    },
  });
});

afterAll(async () => {
  if (!PROOF_URL) return;
  try {
    await reset();
  } finally {
    await release();
  }
});

beforeEach(async () => {
  const providers = await import("../providers");
  providers.initRuleActionGate({ assertAllowed: async () => {} });
  providers.initPolicyValidator({ validate: async () => {} });
  if (!PROOF_URL) return;
  await db.auditLog.deleteMany({ where: { workspaceId: { startsWith: P } } });
  await db.policyRuleV2.deleteMany({
    where: {
      OR: [
        { workspaceId: { startsWith: P } },
        { organizationId: { startsWith: P } },
      ],
    },
  });
  await db.secret.deleteMany({
    where: { OR: [{ id: { startsWith: P } }, { workspaceId: WORKSPACE }] },
  });
});

describe.skipIf(!PROOF_URL)(
  "a vault's first LLM key over real PostgreSQL",
  () => {
    it("the first key is allowed on the vault, and the gateway agrees", async () => {
      await makeSecret(ANTHROPIC, "anthropic");
      expect(await resolved()).toBeNull();

      const answer = await vaultAllow.allowLlmKeyOnKeylessVault(
        WORKSPACE,
        ANTHROPIC,
        null,
      );

      expect(answer).toEqual({ allowed: true });
      expect(await allowed()).toEqual([ANTHROPIC]);
      // The claim that matters: not "a row exists" but "the gateway
      // resolves a credential".
      expect(await resolved()).toBe(ANTHROPIC);
    });

    it("a key added later is not allowed on a vault that reaches one already", async () => {
      await makeSecret(ANTHROPIC, "anthropic");
      await makeSecret(OPENAI, "openai");
      // Someone allowed one key on the vault.
      await allowByHand(ANTHROPIC);

      const answer = await vaultAllow.allowLlmKeyOnKeylessVault(
        WORKSPACE,
        OPENAI,
        null,
      );

      expect(answer).toEqual({ allowed: false });
      // The deliberate choice survives untouched: no silent widening.
      expect(await allowed()).toEqual([ANTHROPIC]);
      expect(await resolved()).toBe(ANTHROPIC);
    });

    it("a generic secret created later is allowed nowhere", async () => {
      await makeSecret(GENERIC, "generic", { hostPattern: "api.example.com" });

      const answer = await vaultAllow.allowLlmKeyOnKeylessVault(
        WORKSPACE,
        GENERIC,
        null,
      );

      expect(answer).toEqual({ allowed: false });
      expect(await allowed()).toEqual([]);
    });

    it("the tenant fence holds: a foreign org's key is allowed on nothing", async () => {
      // The cross-tenant control. The key is read inside the vault, so a
      // key belonging to another org must be invisible here, not merely
      // not allowed.
      await db.secret.create({
        data: {
          id: FOREIGN_KEY,
          name: FOREIGN_KEY,
          type: "anthropic",
          hostPattern: "api.anthropic.com",
          scope: "workspace",
          workspaceId: OTHER_WORKSPACE,
          valueSource: "inline",
          encryptedValue: "enc:foreign",
        },
      });

      const later = await vaultAllow.allowLlmKeyOnKeylessVault(
        WORKSPACE,
        FOREIGN_KEY,
        null,
      );

      expect(later).toEqual({ allowed: false });
      expect(await allowed()).toEqual([]);
      expect(await resolved()).toBeNull();
      // And nothing was written on the key's own vault either.
      expect(await allowed(OTHER_WORKSPACE, OTHER_ORG)).toEqual([]);
    });

    // ── End-to-end, through the real creation service ──────────────────────
    //
    // The hook lives in the SERVICE, not the route, so the guarantee holds
    // for every caller of the create service. This asserts the user-visible
    // outcome at that seam: after the ordinary create call, does the
    // gateway resolve a credential?

    it("createSecret makes a vault that was waiting for a key able to run", async () => {
      // The onboarding order, end to end: the vault reaches no key, then
      // the first key arrives and it does.
      expect(await resolved()).toBeNull();

      const secret = await secretService.createSecret(
        { workspaceId: WORKSPACE },
        {
          name: "Anthropic API Key",
          type: "anthropic",
          value: "sk-ant-e2e",
          hostPattern: "api.anthropic.com",
        },
      );

      expect(secret.allowedOnVault).toBe(true);
      expect(await resolved()).toBe(secret.id);
    });

    it("records an audit row for the permission it set, with no secret value", async () => {
      // Every other permission write is audited; an automatic one must be
      // findable too ("who allowed that key on this vault?"). Ids and
      // names only.
      const userId = `${P}user`;
      await db.user.create({
        data: {
          id: userId,
          email: `${userId}@example.com`,
          name: "Auditor",
          externalAuthId: userId,
        },
      });
      await makeSecret(ANTHROPIC, "anthropic");
      // A real caller is a member of the workspace's organization; the
      // audit ownership check refuses a row in the name of anyone else.
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId,
          userEmail: `${userId}@example.com`,
          role: "member",
        },
      });
      try {
        await vaultAllow.allowLlmKeyOnKeylessVault(
          WORKSPACE,
          ANTHROPIC,
          userId,
        );

        const rows = await db.auditLog.findMany({
          where: { workspaceId: WORKSPACE, resource: "policy" },
        });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.userId).toBe(userId);
        expect(rows[0]?.actorKind).toBe("user");
        expect(JSON.stringify(rows[0]?.metadata)).toContain(ANTHROPIC);
        // The credential value never reaches the log.
        expect(JSON.stringify(rows[0]?.metadata)).not.toContain("enc:");
      } finally {
        await db.auditLog.deleteMany({ where: { workspaceId: WORKSPACE } });
        await db.organizationMember.deleteMany({ where: { userId } });
        await db.user.deleteMany({ where: { id: userId } });
      }
    });

    it("with no person behind it, the allow is recorded as the system's, in the same transaction", async () => {
      await makeSecret(ANTHROPIC, "anthropic");
      expect(
        await vaultAllow.allowLlmKeyOnKeylessVault(WORKSPACE, ANTHROPIC, null),
      ).toEqual({ allowed: true });
      const rows = await db.auditLog.findMany({
        where: { workspaceId: WORKSPACE, resource: "policy" },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorKind: "system",
        systemActor: vaultAllow.LLM_KEY_ALLOW_ACTOR,
        // Nobody acted, so the row names no person.
        userId: null,
        userEmail: null,
        action: "update",
      });
      expect(JSON.stringify(rows[0]?.metadata)).toContain(ANTHROPIC);
      expect(JSON.stringify(rows[0]?.metadata)).not.toContain("enc:");
    });

    it("in an organization with no member, the system's allow is still recorded", async () => {
      const key = `${P}memberless-key`;
      await makeSecret(key, "anthropic", { workspaceId: OTHER_WORKSPACE });
      try {
        expect(
          await vaultAllow.allowLlmKeyOnKeylessVault(
            OTHER_WORKSPACE,
            key,
            null,
          ),
        ).toEqual({ allowed: true });
        expect(
          await db.auditLog.findMany({
            where: { workspaceId: OTHER_WORKSPACE },
            select: { actorKind: true, userId: true, organizationId: true },
          }),
        ).toEqual([
          { actorKind: "system", userId: null, organizationId: OTHER_ORG },
        ]);
      } finally {
        await db.auditLog.deleteMany({
          where: { workspaceId: OTHER_WORKSPACE },
        });
        await db.secret.deleteMany({ where: { id: key } });
      }
    });

    it("where no row can be written, the key is not allowed", async () => {
      await makeSecret(ANTHROPIC, "anthropic");
      await whileRefusingAuditRows(
        db,
        "llmallow_refuse_audit",
        `NEW.vault_id = '${WORKSPACE}'`,
        async () => {
          expect(
            await vaultAllow.allowLlmKeyOnKeylessVault(
              WORKSPACE,
              ANTHROPIC,
              null,
            ),
          ).toEqual({ allowed: false });
        },
      );
      expect(await allowed(WORKSPACE, ORG)).toEqual([]);
      expect(await resolved(WORKSPACE, ORG)).toBeNull();
      expect(
        await db.auditLog.count({ where: { workspaceId: WORKSPACE } }),
      ).toBe(0);
    });

    it("an ORG-scoped key created later widens nothing: planted control", async () => {
      // An org key is in no vault, so allowing it by itself would quietly
      // widen every vault it is shared with. `createSecret` is called with
      // an org scope and no workspace, and the allow must not run at all.
      const secret = await secretService.createSecret(
        { organizationId: ORG },
        {
          name: "Org Anthropic Key",
          type: "anthropic",
          value: "sk-ant-org",
          hostPattern: "api.anthropic.com",
        },
      );

      expect(secret.allowedOnVault).toBe(false);
      expect(await allowed()).toEqual([]);
      expect(await resolved()).toBeNull();
      await db.secret.deleteMany({ where: { id: secret.id } });
    });

    it("ANOTHER vault is never touched by a key here", async () => {
      // The second half of the fence: the allow is bounded by the vault,
      // so another vault that reaches no key stays that way.
      await makeSecret(ANTHROPIC, "anthropic");

      const answer = await vaultAllow.allowLlmKeyOnKeylessVault(
        WORKSPACE,
        ANTHROPIC,
        null,
      );

      expect(answer).toEqual({ allowed: true });
      expect(await allowed(OTHER_WORKSPACE, OTHER_ORG)).toEqual([]);
      expect(await resolved(OTHER_WORKSPACE, OTHER_ORG)).toBeNull();
    });

    it("two keys added to an empty vault at once: one is allowed, the other is not", async () => {
      // "The vault reaches no key" must be asked under the vault's lock.
      // Asked before it, both adds read an empty vault and both are
      // allowed. The case holds the vault's lock itself, so both adds are
      // past their first read and parked on the lock before either writes.
      await makeSecret(ANTHROPIC, "anthropic");
      await makeSecret(OPENAI, "openai");
      const { lockScope } = await import("./policy-service");
      const held = deferred();
      const mayCommit = deferred();
      let pid = 0;
      const holder = db.$transaction(async (tx) => {
        pid = await backendPid(tx);
        await lockScope(tx, { scope: "workspace", workspaceId: WORKSPACE });
        held.release();
        await mayCommit.promise;
      });
      await held.promise;

      const adds = Promise.all(
        [ANTHROPIC, OPENAI].map((id) =>
          vaultAllow.allowLlmKeyOnKeylessVault(WORKSPACE, id, null),
        ),
      );
      try {
        await waitForBlockedBy(db, pid, { count: 2 });
      } finally {
        mayCommit.release();
        await holder;
      }
      const answers = await adds;

      expect(answers.filter((a) => a.allowed)).toHaveLength(1);
      const live = await allowed();
      expect(live).toHaveLength(1);
      // The gateway resolves the one that was allowed, and only that one
      // has a rule.
      expect(await resolved()).toBe(live[0]);
    });
  },
);
