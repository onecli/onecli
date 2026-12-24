/**
 * `GET /v1/credential-stubs/codex` over the REAL route on real PostgreSQL:
 * which ChatGPT account and plan the stub names, from the keys the vault's
 * sessions can be given. Keys are saved as a person pastes them, so the test
 * also covers what a save reads from the value.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: ReturnType<typeof import("../app").createApiApp>;
let createSecret: typeof import("../services/secret-service").createSecret;
let chatgptClaimsOf: typeof import("../lib/chatgpt-claims").chatgptClaimsOf;
let hooks: typeof import("../providers/hooks/service-link-hooks");

const P = "codexstub-";
const ORG = `${P}org`;
const VAULT = `${P}vault`;
const OTHER_ORG = `${P}other-org`;
const OTHER_VAULT = `${P}other-vault`;
const OWNER = `${P}owner`;
const API_KEY = `sk-proj-${"x".repeat(90)}`;

/** A pasted `auth.json`. */
const signIn = (account_id?: string, chatgpt_plan_type?: string) => {
  const claims = { "https://api.openai.com/auth": { chatgpt_plan_type } };
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      id_token: `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`,
      access_token: "at",
      refresh_token: "rt",
      account_id,
    },
  });
};

let saved = 0;
const save = async (
  value: string,
  scope: { workspaceId: string } | { organizationId: string } = {
    workspaceId: VAULT,
  },
) => {
  saved += 1;
  const { id } = await createSecret(scope, {
    name: `${P}key-${saved}`,
    type: "openai",
    value,
    hostPattern: "chatgpt.com",
  });
  return id;
};

const stubAnswer = z.object({ authMode: z.string(), content: z.string() });
const stubFile = z.object({
  tokens: z
    .object({ id_token: z.string(), account_id: z.string().optional() })
    .optional(),
});

/** The stub's kind, and the account and plan it names. */
const stub = async () => {
  const res = await app.request("/v1/credential-stubs/codex", {
    headers: { "x-workspace-id": VAULT },
  });
  expect(res.status).toBe(200);
  const { authMode, content } = stubAnswer.parse(await res.json());
  const { tokens } = stubFile.parse(JSON.parse(content));
  if (!tokens) return { authMode };
  const { accountId, planType } = chatgptClaimsOf(tokens.id_token);
  expect(tokens.account_id ?? null).toBe(accountId);
  return { authMode, accountId, planType };
};

const UNNAMED = { authMode: "oauth", accountId: null, planType: null };

const cleanup = async () => {
  const orgs = { in: [ORG, OTHER_ORG] };
  const vaults = { in: [VAULT, OTHER_VAULT] };
  await db.policyRuleV2.deleteMany({
    where: { OR: [{ organizationId: orgs }, { workspaceId: vaults }] },
  });
  await db.secret.deleteMany({
    where: { OR: [{ organizationId: orgs }, { workspaceId: vaults }] },
  });
  await db.organizationMember.deleteMany({ where: { organizationId: orgs } });
  await db.workspace.deleteMany({ where: { id: vaults } });
  await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
  await db.organization.deleteMany({ where: { id: orgs } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

describe.skipIf(!PROOF_URL)("the ChatGPT account Codex's stub names", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    ({ db } = await import("@onecli/db"));
    ({ createSecret } = await import("../services/secret-service"));
    ({ chatgptClaimsOf } = await import("../lib/chatgpt-claims"));
    hooks = await import("../providers/hooks/service-link-hooks");
    const { initSessionEnforcer } =
      await import("../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    const { membershipAccessCheck } =
      await import("../testing/membership-access-check.js");
    const { createApiApp } = await import("../app");
    app = createApiApp(
      {
        getSession: async () => ({ id: OWNER, email: `${OWNER}@example.com` }),
      },
      { hooks: { accessCheck: membershipAccessCheck } },
    );
  });

  // Every key of a vault, and of the organization, is allowed to the vault's
  // sessions: what keeps one out below is never a missing permission.
  beforeEach(async () => {
    await cleanup();
    const { vaultAccessProfileCreate } =
      await import("../services/access-profile-service");
    for (const [org, vault] of [
      [ORG, VAULT],
      [OTHER_ORG, OTHER_VAULT],
    ] as const) {
      await db.organization.create({ data: { id: org, name: org, slug: org } });
      await db.workspace.create({
        data: {
          id: vault,
          name: vault,
          organizationId: org,
          accessProfile: vaultAccessProfileCreate(org),
        },
      });
    }
    await db.user.create({
      data: {
        id: OWNER,
        email: `${OWNER}@example.com`,
        externalAuthId: OWNER,
        organizationMemberships: {
          create: {
            organizationId: ORG,
            userEmail: `${OWNER}@example.com`,
            role: "owner",
          },
        },
      },
    });
    const { profileId } = await db.accessProfileVault.findFirstOrThrow({
      where: { vaultId: VAULT },
    });
    await db.policyRuleV2.create({
      data: {
        scope: "organization",
        organizationId: ORG,
        status: "published",
        generation: 1,
        priority: 1,
        source: "custom",
        logicalId: `${P}rule`,
        name: "every key",
        action: "allow",
        identities: { create: [{ profileId }] },
        targets: {
          create: [
            { kind: "secret", secretScope: "workspace" },
            { kind: "secret", secretScope: "organization" },
          ],
        },
      },
    });
  });

  afterAll(async () => {
    await cleanup();
    await db.$disconnect();
  });

  it("is the vault's one sign-in's, with its plan", async () => {
    await save(signIn("acc_a", "plus"));
    expect(await stub()).toEqual({
      authMode: "oauth",
      accountId: "acc_a",
      planType: "plus",
    });
  });

  it("is none with no key", async () => {
    expect(await stub()).toEqual(UNNAMED);
  });

  it("is the one two sign-ins share, and no plan when theirs differ", async () => {
    await save(signIn("acc_a", "free"));
    await save(signIn("acc_a", "plus"));
    expect(await stub()).toEqual({ ...UNNAMED, accountId: "acc_a" });
  });

  it("is none when two sign-ins differ, or one does not say", async () => {
    await save(signIn("acc_a", "plus"));
    const other = await save(signIn("acc_b", "plus"));
    expect(await stub()).toEqual({ ...UNNAMED, planType: "plus" });
    await db.secret.delete({ where: { id: other } });
    await save(signIn());
    expect(await stub()).toEqual(UNNAMED);
  });

  /** Copies of a saved key, as rows: many are slow to save one by one. */
  const copy = async (id: string, count: number) => {
    const { metadata, ...row } = await db.secret.findUniqueOrThrow({
      where: { id },
      select: {
        type: true,
        hostPattern: true,
        workspaceId: true,
        encryptedValue: true,
        metadata: true,
      },
    });
    await db.secret.createMany({
      data: Array.from({ length: count }, () => {
        saved += 1;
        return { ...row, name: `${P}key-${saved}`, metadata: metadata ?? {} };
      }),
    });
  };

  it("is none when there are more sign-ins than were read", async () => {
    const id = await save(signIn("acc_a", "plus"));
    await copy(id, 98);
    expect(await stub()).toMatchObject({ accountId: "acc_a" });
    await copy(id, 1);
    expect(await stub()).toEqual(UNNAMED);
  });

  it("is the sign-in's behind any number of API keys", async () => {
    await copy(await save(API_KEY), 100);
    expect(await stub()).toEqual({ authMode: "api-key" });
    await save(signIn("acc_a", "plus"));
    expect(await stub()).toEqual({
      authMode: "oauth",
      accountId: "acc_a",
      planType: "plus",
    });
  });

  it("leaves out a paused and a deleted sign-in", async () => {
    await save(signIn("acc_a"));
    const paused = await save(signIn("acc_b"));
    const deleted = await save(signIn("acc_c"));
    await db.secret.update({
      where: { id: paused },
      data: { enabled: false },
    });
    await db.secret.update({
      where: { id: deleted },
      data: { deletedAt: new Date() },
    });
    expect(await stub()).toMatchObject({ accountId: "acc_a" });
  });

  it("leaves out a sign-in the vault's sessions are not allowed", async () => {
    await save(signIn("acc_a"));
    await db.policyRuleV2.deleteMany({
      where: { OR: [{ organizationId: ORG }, { workspaceId: VAULT }] },
    });
    expect(await stub()).toEqual(UNNAMED);
  });

  it("counts an organization's sign-in only when it is shared with the vault", async () => {
    const shared = await save(signIn("acc_org"), { organizationId: ORG });
    expect(await stub()).toEqual(UNNAMED);
    await save(signIn("acc_a"));
    expect(await stub()).toMatchObject({ accountId: "acc_a" });
    hooks.initServiceLinkHooks({ linkedServiceIds: async () => [shared] });
    try {
      expect(await stub()).toEqual(UNNAMED);
    } finally {
      hooks.initServiceLinkHooks(null);
    }
  });

  it("never names another organization's", async () => {
    await save(signIn("acc_foreign"), { workspaceId: OTHER_VAULT });
    const foreign = await save(signIn("acc_foreign"), {
      organizationId: OTHER_ORG,
    });
    // Not even when the build's answer wrongly names it.
    hooks.initServiceLinkHooks({ linkedServiceIds: async () => [foreign] });
    try {
      expect(await stub()).toEqual(UNNAMED);
    } finally {
      hooks.initServiceLinkHooks(null);
    }
  });

  it("gives the API-key stub when every key is one, old rows included", async () => {
    const old = await save(API_KEY);
    expect(await stub()).toEqual({ authMode: "api-key" });
    // A key saved before keys said how they authenticate is an API key, as
    // the gateway reads it.
    const { Prisma } = await import("@onecli/db");
    await db.secret.update({
      where: { id: old },
      data: { metadata: Prisma.DbNull },
    });
    expect(await stub()).toEqual({ authMode: "api-key" });
    await save(signIn("acc_a", "plus"));
    expect(await stub()).toEqual({
      authMode: "oauth",
      accountId: "acc_a",
      planType: "plus",
    });
  });
});
