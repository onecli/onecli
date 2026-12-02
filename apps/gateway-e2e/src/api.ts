import { onTestFinished, vi } from "vitest";

import { E2E_PEPPER } from "./credentials.js";
import type { GatewayHandle } from "./gateway.js";
import type { Cx } from "./scenario.js";

/** The `authorization` header the api's stand-in session check accepts. */
export const PERSON_SESSION = "Bearer e2e-session-of-the-person";

/**
 * A secret for the gateway's door for the api, for a scenario that opens it.
 * Built here, 40 characters (the gateway's floor is 32), so no key-shaped
 * literal sits in the file. No gateway gets it by default: a scenario gives
 * it to its own gateway with `DOOR_ENV` and to the api's services with
 * `useApiServices`.
 */
export const DOOR_SECRET = "e2e-door".repeat(5);

/** Spawn env for a gateway whose door for the api is open. */
export const DOOR_ENV = { GATEWAY_INTERNAL_SECRET: DOOR_SECRET } as const;

/**
 * The api's services, imported afresh on the scenario's database and told
 * where the gateway is, for a scenario that calls them directly rather than
 * through the app. With `internalSecret` the services also hold the secret
 * of the gateway's door, the only way they reach the gateway (a flush after
 * a write, a decision on a held approval). The setting is read at module
 * load, so it is set before the modules are loaded afresh, and it is put
 * back as it was when the test ends.
 *
 * Each scenario clones its own database, and the api's db client binds to
 * DATABASE_URL on first import and is cached on globalThis,
 * so both the cached client and the module graph are dropped first. The
 * edition's rule-action gate and policy validator pass everything: what is
 * under test is the gateway's reading of the rows the services write.
 */
export const useApiServices = async (
  cx: Cx,
  gatewayOrigin?: string,
  internalSecret?: string,
): Promise<void> => {
  process.env.DATABASE_URL = cx.db.url;
  if (gatewayOrigin !== undefined)
    process.env.GATEWAY_INTERNAL_URL = gatewayOrigin;
  if (internalSecret !== undefined) {
    const before = process.env.GATEWAY_INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_SECRET = internalSecret;
    onTestFinished(() => {
      if (before === undefined) delete process.env.GATEWAY_INTERNAL_SECRET;
      else process.env.GATEWAY_INTERNAL_SECRET = before;
      // The next scenario must not read this one's secret from a module
      // that was loaded while it was set.
      vi.resetModules();
    });
  }
  const cached = globalThis as { prisma?: { $disconnect(): Promise<void> } };
  await cached.prisma?.$disconnect();
  delete cached.prisma;
  vi.resetModules();
  const providers = await import("@onecli/api/providers");
  providers.initRuleActionGate({ assertAllowed: async () => {} });
  providers.initPolicyValidator({ validate: async () => {} });
};

/**
 * Put an agent on its vault's access profile, giving the vault the profile
 * every vault made by the api has when it has none yet. Returns the
 * profile's id.
 */
export const putAgentOnVaultProfile = async (
  cx: Cx,
  vaultId: string,
  agentId: string,
): Promise<string> => {
  const { vaultAccessProfileCreate } =
    await import("@onecli/api/services/access-profile-service");
  // `seedWorld` already puts the scenario's agent on its vault's profile.
  const held = await cx.db.prisma.agentProfile.findUnique({
    where: { agentId },
  });
  if (held) return held.profileId;
  const linked = await cx.db.prisma.accessProfileVault.findFirst({
    where: { vaultId },
  });
  if (!linked) {
    await cx.db.prisma.workspace.update({
      where: { id: vaultId },
      data: { accessProfile: vaultAccessProfileCreate(cx.ids.org) },
    });
  }
  const { profileId } = await cx.db.prisma.accessProfileVault.findFirstOrThrow({
    where: { vaultId },
  });
  await cx.db.prisma.agentProfile.create({
    data: { agentId, profileId, organizationId: cx.ids.org },
  });
  return profileId;
};

/** One call the code under test made with `fetch`, read whole. */
export interface RecordedCall {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/**
 * Record every `fetch` this process makes from now, and still send it.
 * `stop` puts the real `fetch` back.
 */
export const recordFetch = () => {
  const calls: RecordedCall[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push({
      url: request.url,
      headers: Object.fromEntries(request.headers.entries()),
      body: await request.clone().text(),
    });
    return realFetch(request);
  };
  return {
    calls,
    stop: () => {
      globalThis.fetch = realFetch;
    },
  };
};

/**
 * The real api app in this process, on the scenario's database, told where
 * the gateway is and the secret for its door. The seeded user is the one
 * signed-in person, an owner of every organization they are a member of.
 *
 * The api's db client binds to DATABASE_URL on first import and is cached on
 * globalThis, and its env is read at module load, so it is imported afresh
 * here. `restore` puts the env and the module cache back.
 */
export const startApiApp = async (
  cx: Cx,
  gw: GatewayHandle,
  options: {
    internalSecret: string;
    selfUrl?: string;
    env?: Record<string, string>;
  },
) => {
  const saved = { ...process.env };
  Object.assign(process.env, {
    DATABASE_URL: cx.db.url,
    GATEWAY_INTERNAL_URL: gw.origin,
    GATEWAY_INTERNAL_SECRET: options.internalSecret,
    CREDENTIAL_PEPPER_SECRET: E2E_PEPPER,
    ...options.env,
  });
  const cached = globalThis as { prisma?: { $disconnect(): Promise<void> } };
  await cached.prisma?.$disconnect();
  delete cached.prisma;
  vi.resetModules();

  const { createApiApp } = await import("@onecli/api");
  const { db } = await import("@onecli/db");
  const memberOf = async (userId: string, organizationId: string) =>
    (await db.organizationMember.count({
      where: { userId, organizationId, status: { not: "suspended" } },
    })) > 0;
  const app = createApiApp(
    {
      getSession: async (request) =>
        request.headers.get("authorization") === PERSON_SESSION
          ? { id: cx.ids.user, email: `${cx.ids.nonce}@e2e.invalid` }
          : null,
    },
    {
      ...(options.selfUrl === undefined ? {} : { selfUrl: options.selfUrl }),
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

  return {
    app,
    restore: async () => {
      await db.$disconnect();
      delete cached.prisma;
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key];
      }
      Object.assign(process.env, saved);
      vi.resetModules();
    },
  };
};
