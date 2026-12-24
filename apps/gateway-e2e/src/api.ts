import { onTestFinished, vi } from "vitest";

import { E2E_PEPPER } from "./credentials.js";
import type { GatewayHandle } from "./gateway.js";
import type { Cx } from "./scenario.js";

/** The `authorization` header the api's stand-in sign-in check accepts. */
export const SIGNED_IN_PERSON = "Bearer e2e-the-signed-in-person";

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

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Ask the gateway what it would do with one GET by the scenario's session,
 * as the api asks it (`POST /internal/check`). Nothing is sent to `url`.
 * The gateway must have been started with the door open (`DOOR_ENV`).
 */
export const askCheck = async (
  cx: Cx,
  gatewayOrigin: string,
  url: string,
): Promise<{ status: number; text: string; body: Record<string, unknown> }> => {
  const res = await fetch(`${gatewayOrigin}/internal/check`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-gateway-secret": DOOR_SECRET,
    },
    body: JSON.stringify({
      organizationId: cx.ids.org,
      sessionId: cx.ids.session,
      method: "GET",
      url,
    }),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, text, body: isRecord(parsed) ? parsed : {} };
};

/** What this test found in the environment before it set a value. */
const setInThisTest = new Map<string, string | undefined>();

/**
 * Set an environment variable for the rest of this test only. It is put
 * back as it was when the test ends, so the next scenario of the file does
 * not talk to this one's database or gateway. Set twice, it is put back
 * once, to what the test found.
 */
export const setForThisTest = (name: string, value: string): void => {
  if (!setInThisTest.has(name)) {
    setInThisTest.set(name, process.env[name]);
    onTestFinished(() => {
      const before = setInThisTest.get(name);
      setInThisTest.delete(name);
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
      // The next scenario must not read this one's value from a module
      // that was loaded while it was set.
      vi.resetModules();
    });
  }
  process.env[name] = value;
};

/**
 * The api's services, imported afresh on the scenario's database and told
 * where the gateway is, for a scenario that calls them directly rather than
 * through the app. With `internalSecret` the services also hold the secret
 * of the gateway's door, the only way they reach the gateway (a flush after
 * a write, a decision on a held approval). The setting is read at module
 * load, so it is set before the modules are loaded afresh. Each setting is
 * put back as it was when the test ends (`setForThisTest`).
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
  setForThisTest("DATABASE_URL", cx.db.url);
  if (gatewayOrigin !== undefined) {
    setForThisTest("GATEWAY_INTERNAL_URL", gatewayOrigin);
  }
  if (internalSecret !== undefined) {
    setForThisTest("GATEWAY_INTERNAL_SECRET", internalSecret);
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
 * A module of the API's services, for a write made inside a transaction of
 * the scenario's own client. Such a module reads the database address when
 * it loads. That address is never used, since the transaction is the
 * scenario's, but it has to be there, and it is this scenario's.
 */
export const apiModule = async <T>(
  cx: Cx,
  load: () => Promise<T>,
): Promise<T> => {
  setForThisTest("DATABASE_URL", cx.db.url);
  return load();
};

/** The id of a vault's access profile. Every vault has one. */
export const vaultProfileOf = async (
  cx: Cx,
  vaultId: string,
): Promise<string> => {
  const { profileId } = await cx.db.prisma.accessProfileVault.findFirstOrThrow({
    where: { vaultId },
  });
  return profileId;
};

/** One call the code under test made with `fetch`, read whole. */
export interface RecordedCall {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** Where the api's own code lives: a call made from there is the api's. */
const API_SOURCE = "/packages/api/src/";

/**
 * Record every `fetch` the api's code makes from now, and still send it.
 * The suite's own calls (a flush by hand, a check, a sign-in) are sent and
 * not recorded, so a scene that counts the api's calls counts only those.
 * `stop` puts the real `fetch` back.
 */
export const recordFetch = () => {
  const calls: RecordedCall[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    // Read before the first await: the caller's frames are on the stack.
    const fromApi = new Error().stack?.includes(API_SOURCE) === true;
    const request = new Request(input, init);
    if (!fromApi) return realFetch(request);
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
        request.headers.get("authorization") === SIGNED_IN_PERSON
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
