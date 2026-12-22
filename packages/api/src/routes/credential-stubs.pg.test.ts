/**
 * `GET /v1/credential-stubs/codex` over the REAL route on real PostgreSQL:
 * which ChatGPT account and plan the Codex stub carries, from the keys the
 * vault holds. It carries one only when every key the gateway could inject
 * agrees on it, and the placeholder otherwise.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: ReturnType<typeof import("../app").createApiApp>;

const P = "codexstub-";
const ORG = `${P}org`;
const VAULT = `${P}ws`;
const OTHER_ORG = `${P}other-org`;
const OTHER_VAULT = `${P}other-ws`;
const OWNER = `${P}owner`;
const PLACEHOLDER = "onecli-managed";

const oauth = (accountId: string | null, planType: string | null = null) => ({
  authMode: "oauth",
  accountId,
  planType,
});

let made = 0;
const key = async (
  metadata: Record<string, string | null>,
  over: {
    id?: string;
    workspaceId?: string;
    enabled?: boolean;
    deletedAt?: Date;
  } = {},
) => {
  made += 1;
  await db.secret.create({
    data: {
      id: `${P}${made}`,
      name: `${P}${made}`,
      type: "openai",
      hostPattern: "chatgpt.com",
      workspaceId: VAULT,
      encryptedValue: "sealed",
      metadata,
      ...over,
    },
  });
};

/** The answer's auth mode, and what the stub's two account fields and plan say. */
const stub = async () => {
  const res = await app.request("/v1/credential-stubs/codex", {
    headers: { "x-workspace-id": VAULT },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { authMode: string; content: string };
  const { tokens } = JSON.parse(body.content) as {
    tokens?: Record<string, string>;
  };
  if (!tokens) return { authMode: body.authMode };
  const claims = JSON.parse(
    Buffer.from(tokens.id_token!.split(".")[1]!, "base64url").toString(),
  ) as { "https://api.openai.com/auth": Record<string, string> };
  const auth = claims["https://api.openai.com/auth"];
  expect(auth.chatgpt_account_id).toBe(tokens.account_id);
  return {
    authMode: body.authMode,
    account: tokens.account_id,
    plan: auth.chatgpt_plan_type,
  };
};

const cleanup = async () => {
  const orgs = { in: [ORG, OTHER_ORG] };
  const vaults = { in: [VAULT, OTHER_VAULT] };
  await db.secret.deleteMany({ where: { workspaceId: vaults } });
  await db.organizationMember.deleteMany({ where: { organizationId: orgs } });
  await db.workspace.deleteMany({ where: { id: vaults } });
  await db.organization.deleteMany({ where: { id: orgs } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  ({ db } = await import("@onecli/db"));
  const { initSessionEnforcer } =
    await import("../providers/session-enforcer.js");
  initSessionEnforcer(async () => null);
  const { createApiApp } = await import("../app");
  const memberOf = async (userId: string, organizationId: string) =>
    (await db.organizationMember.count({
      where: { userId, organizationId },
    })) > 0;
  app = createApiApp(
    {
      getSession: async () => ({ id: OWNER, email: `${OWNER}@example.com` }),
    },
    {
      hooks: {
        accessCheck: {
          roleOf: async (userId, organizationId) =>
            (await memberOf(userId, organizationId)) ? "owner" : null,
          canUseVault: (userId, vault) =>
            memberOf(userId, vault.organizationId),
          anotherOwnerOf: async () => null,
          seesOrgRules: async () => false,
        },
      },
    },
  );

  await cleanup();
  for (const [org, vault] of [
    [ORG, VAULT],
    [OTHER_ORG, OTHER_VAULT],
  ] as const) {
    await db.organization.create({ data: { id: org, name: org, slug: org } });
    await db.workspace.create({
      data: { id: vault, name: vault, organizationId: org },
    });
  }
  await db.user.create({
    data: {
      id: OWNER,
      email: `${OWNER}@example.com`,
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
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await cleanup();
  await db.$disconnect();
});

describe.skipIf(!PROOF_URL)("the Codex stub's ChatGPT account", () => {
  beforeEach(async () => {
    await db.secret.deleteMany({
      where: { workspaceId: { in: [VAULT, OTHER_VAULT] } },
    });
  });

  it("is the vault's one account, with its plan", async () => {
    await key(oauth("acc_a", "plus"));
    expect(await stub()).toEqual({
      authMode: "oauth",
      account: "acc_a",
      plan: "plus",
    });
  });

  it("is the account two keys share, with no plan when theirs differ", async () => {
    await key(oauth("acc_a", "plus"));
    await key(oauth("acc_a", "pro"));
    expect(await stub()).toEqual({ authMode: "oauth", account: "acc_a" });
  });

  it("is the placeholder when two accounts differ", async () => {
    await key(oauth("acc_a"));
    await key(oauth("acc_b"));
    expect(await stub()).toMatchObject({ account: PLACEHOLDER });
  });

  it("is the placeholder when one of the keys has no account id", async () => {
    await key(oauth("acc_a"));
    await key(oauth(null));
    expect(await stub()).toMatchObject({ account: PLACEHOLDER });
  });

  it("is the placeholder with no key at all", async () => {
    expect(await stub()).toEqual({ authMode: "oauth", account: PLACEHOLDER });
  });

  // The route reads 100 keys at a time. The odd one out sits past the first
  // page, then past an exactly full second one.
  it.each([100, 200])("counts a key that follows %i others", async (others) => {
    await db.secret.createMany({
      data: Array.from({ length: others }, (_, i) => ({
        id: `${P}page-${String(i).padStart(3, "0")}`,
        name: `${P}page-${i}`,
        type: "openai",
        hostPattern: "chatgpt.com",
        workspaceId: VAULT,
        encryptedValue: "sealed",
        metadata: oauth("acc_a"),
      })),
    });
    expect(await stub()).toMatchObject({ account: "acc_a" });
    await key(oauth("acc_b"), { id: `${P}page-zzz` });
    expect(await stub()).toMatchObject({ account: PLACEHOLDER });
  });

  it("does not count a paused or a deleted account", async () => {
    await key(oauth("acc_a"));
    await key(oauth("acc_b"), { enabled: false });
    await key(oauth("acc_c"), { deletedAt: new Date() });
    expect(await stub()).toMatchObject({ account: "acc_a" });
  });

  it("does not count an API key beside the account", async () => {
    await key(oauth("acc_a"));
    await key({ authMode: "api-key" });
    expect(await stub()).toMatchObject({ account: "acc_a" });
  });

  it("answers the API-key stub when every key is one", async () => {
    await key({ authMode: "api-key" });
    expect(await stub()).toEqual({ authMode: "api-key" });
  });

  it("never reads another organization's account", async () => {
    await key(oauth("acc_other"), { workspaceId: OTHER_VAULT });
    expect(await stub()).toMatchObject({ account: PLACEHOLDER });
    await key(oauth("acc_a"));
    expect(await stub()).toMatchObject({ account: "acc_a" });
  });
});
