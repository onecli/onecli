import { afterAll, describe, expect, it, vi } from "vitest";
import type { ApiHooks } from "../hooks";
import type { CryptoService } from "../lib/crypto-types";
import { TEST_OWNER } from "../testing/ciphertext-owner";
import { allowColdImport } from "../testing/cold-import";
import { CAN_SEAL } from "../testing/crypto-stand-in";

// Each env tuple loads `edition-defaults` again after `vi.resetModules()`.
allowColdImport();

/**
 * What `ensureEditionDefaults()` wires into each provider slot, on the REAL
 * seams (not the slot factory, which has its own unit tests): the choke
 * points the build fills (rule-action gate, session check, access check) and the secret-crypto backend. The build's hooks are stand-ins
 * here; which real pieces a build passes is pinned beside them, in the
 * build's own test.
 *
 * Each case names an env tuple. `edition-defaults` pulls in a very large
 * module graph, so one module generation is loaded per distinct tuple and
 * reused: these cases only compare object identity after boot wiring, which
 * a shared generation keeps valid. Cases that mutate a slot restore it in a
 * `finally`, and the self-host boot cases take a fresh generation.
 */

type Env = {
  edition: "cloud" | "onprem";
  key?: string;
  /** Run `ensureEditionDefaults()` after the import (the booted process). */
  ensure?: boolean;
  /** Pass an envelope backend, as a build with one does. */
  envelope?: boolean;
  /** Pass the stand-in hooks below, as a build with them does. */
  hooks?: boolean;
  /** The write format setting. Unset when absent: the default format. */
  format?: string;
  /** The old keys setting. Unset when absent. */
  oldKeys?: string;
};

const ENV_NAMES = [
  "SECRET_ENCRYPTION_KEY",
  "SECRET_ENCRYPTION_FORMAT",
  "SECRET_ENCRYPTION_KEYS_OLD",
] as const;

const SAVED = Object.fromEntries(
  ENV_NAMES.map((name) => [name, process.env[name]]),
);

const applyEnv = (env: Env) => {
  process.env.SECRET_ENCRYPTION_KEY = env.key ?? "";
  // The default write format, whatever the shell running the tests holds,
  // unless the test names one.
  delete process.env.SECRET_ENCRYPTION_FORMAT;
  if (env.format !== undefined) {
    process.env.SECRET_ENCRYPTION_FORMAT = env.format;
  }
  delete process.env.SECRET_ENCRYPTION_KEYS_OLD;
  if (env.oldKeys !== undefined) {
    process.env.SECRET_ENCRYPTION_KEYS_OLD = env.oldKeys;
  }
};

const importGeneration = async (env: Env) => {
  vi.resetModules();
  applyEnv(env);
  // The build's answers for this arm, in this generation, as its start path
  // installs them. The open-source build (no private code) runs the same cases.
  (await import("../testing/build-capabilities")).installTestCapabilities(
    env.edition === "cloud",
  );
  // One module generation for everything, so identity comparisons are valid.
  const generation = {
    providers: await import("./index"),
    crypto: await import("./crypto"),
    accessCheck: await import("./access-check"),
    defaults: await import("../edition-defaults"),
    caps: await import("../lib/build-capabilities"),
    teamHooks: await import("./hooks/team-hooks"),
    instance: await import("../routes/instance"),
    local: await import("../lib/crypto"),
  };
  if (env.ensure)
    generation.defaults.ensureEditionDefaults({
      ...(env.envelope ? { envelopeCrypto: fakeEnvelope } : {}),
      ...(env.hooks ? standIns : {}),
    });
  return generation;
};

type Generation = Awaited<ReturnType<typeof importGeneration>>;
const generations = new Map<string, Promise<Generation>>();

/** The memoized generation for this env tuple (env re-applied every call,
 * since some reads happen at call time). */
const loadWith = (env: Env): Promise<Generation> => {
  const key = JSON.stringify([
    env.edition,
    env.key ?? "",
    env.ensure ?? false,
    env.envelope ?? false,
    env.hooks ?? false,
    env.format ?? null,
    env.oldKeys ?? null,
  ]);
  let generation = generations.get(key);
  if (!generation) {
    generation = importGeneration(env);
    generations.set(key, generation);
  }
  applyEnv(env);
  return generation;
};

afterAll(() => {
  for (const name of ENV_NAMES) {
    const value = SAVED[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.resetModules();
});

/** Whether the build's features (role checks among them) are on, read
 * through the build's answers, as the shared code reads them. */
const rolesOn = (caps: Generation["caps"]) =>
  caps.buildCapability("allFeaturesOn");
/** The installed access check. */
const checkOf = (g: Generation) => g.accessCheck.getAccessCheck();

/** What `/v1/instance` answers for `entitled` in this generation. */
const entitledOf = async (g: Generation) => {
  const res = await g.instance.instanceRoutes().request("/");
  return ((await res.json()) as { entitled: boolean }).entitled;
};

const KEY = Buffer.alloc(32, 7).toString("base64");

/** Stands in for the envelope backend a build may pass. Never called. */
const fakeEnvelope: CryptoService = {
  ...CAN_SEAL,
  encrypt: async () => "edk:iv:tag:ciphertext",
  decrypt: async () => "",
};

/** Stands in for the team hooks a build may pass. Compared by identity only. */
const standInTeamHooks = {
  beforeAddingSeat: async () => {},
  afterMemberJoined: async () => {},
  membersWithManagedRoles: async () => [],
  vaultMembers: async () => new Map(),
  afterMemberRemoved: async () => "skipped" as const,
};

/** Stand-ins for hooks a build may pass. Compared by identity only. */
const standIns = {
  ruleActionGate: { assertAllowed: async () => {} },
  sessionCheck: async () => null,
  accessCheck: {
    roleOf: async () => "owner" as const,
    canUseVault: async () => true,
    anotherOwnerOf: async () => null,
    seesOrgRules: async () => false,
  },
} satisfies ApiHooks;

// The choke points: one call site (`getRuleActionGate()` /
// `getSessionEnforcer()`) resolves to what the build passed after
// `ensureEditionDefaults()`, to the permissive onprem default with zero
// setup, and fails loudly on cloud when the boot wiring was skipped or the
// build passed nothing for it.
describe("edition resolution at the real seams", () => {
  it("onprem: permissive defaults with zero setup — the gate allows, no session check", async () => {
    const generation = await loadWith({ edition: "onprem" });
    const { providers } = generation;
    // No init, no ensureEditionDefaults — the self-hosted process shape.
    await expect(
      providers
        .getRuleActionGate()
        .assertAllowed({ organizationId: "org-1" }, ["manual_approval"]),
    ).resolves.toBeUndefined();
    expect(providers.getSessionEnforcer()).toBeNull();
    // And the access check is the default: a person is the owner of their
    // own organization.
    expect(checkOf(generation)).toBe(
      generation.accessCheck.ownerOfOwnOrganization,
    );
  });

  it("cloud: a read before ensureEditionDefaults() is a loud wiring error, never a silent onprem fallback", async () => {
    const { providers } = await loadWith({ edition: "cloud" });
    expect(() => providers.getRuleActionGate()).toThrow(
      /ruleActionGate.*ensureEditionDefaults/s,
    );
  });

  it("cloud: after ensureEditionDefaults(), call sites get what the build passed", async () => {
    const { providers } = await loadWith({
      edition: "cloud",
      ensure: true,
      hooks: true,
    });
    expect(providers.getRuleActionGate()).toBe(standIns.ruleActionGate);
    expect(providers.getSessionEnforcer()).toBe(standIns.sessionCheck);
  });

  it("cloud: a slot the build passed nothing for still fails loudly when read", async () => {
    const generation = await loadWith({ edition: "cloud", ensure: true });
    const { providers } = generation;
    expect(() => providers.getRuleActionGate()).toThrow(
      /ruleActionGate.*did not inject/s,
    );
    // The hosted edition never falls back to the default access check.
    expect(() => checkOf(generation)).toThrow(/accessCheck.*did not inject/s);
  });

  // The access check's boot wiring, pinned in both arms: deleting either
  // `setDefaultAccessCheck` or `initAccessCheck` in edition-defaults.ts
  // would leave a build with teams answering "owner" for every member, so
  // the wiring itself must be under test, not just the slot's arms.
  it("cloud: the access check resolves to the build's", async () => {
    const generation = await loadWith({
      edition: "cloud",
      ensure: true,
      hooks: true,
    });
    expect(checkOf(generation)).toBe(standIns.accessCheck);
  });

  it("self-host build with an access check: the check, the team hooks and the build's features installed", async () => {
    // Fresh generation: boot wiring runs once per generation.
    const generation = await importGeneration({ edition: "onprem" });
    const { providers, defaults, caps, teamHooks } = generation;
    expect(rolesOn(caps)).toBe(false);
    expect(await entitledOf(generation)).toBe(false);
    defaults.ensureEditionDefaults({
      ...standIns,
      teamHooks: standInTeamHooks,
    });
    expect(checkOf(generation)).toBe(standIns.accessCheck);
    expect(teamHooks.getTeamHooks()).toBe(standInTeamHooks);
    expect(rolesOn(caps)).toBe(true);
    expect(await entitledOf(generation)).toBe(true);
    // The rule gate's self-host default now allows group rules.
    await expect(
      providers
        .getRuleActionGate()
        .assertAllowed({ organizationId: "org-1" }, [
          "identity_directory_group",
        ]),
    ).resolves.toBeUndefined();
  });

  it("self-host build with no access check: the default check, group rules refused", async () => {
    const generation = await importGeneration({ edition: "onprem" });
    const { providers, defaults, caps, teamHooks } = generation;
    // Team hooks alone do not turn roles on, and are not installed.
    defaults.ensureEditionDefaults({ teamHooks: standInTeamHooks });
    expect(checkOf(generation)).toBe(
      generation.accessCheck.ownerOfOwnOrganization,
    );
    expect(teamHooks.getTeamHooks()).not.toBe(standInTeamHooks);
    expect(rolesOn(caps)).toBe(false);
    expect(await entitledOf(generation)).toBe(false);
    await expect(
      providers
        .getRuleActionGate()
        .assertAllowed({ organizationId: "org-1" }, [
          "identity_directory_group",
        ]),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Not available on this deployment.",
    });
  });

  it("cloud: roles are on with or without the build's hooks", async () => {
    const generation = await loadWith({ edition: "cloud", ensure: true });
    expect(rolesOn(generation.caps)).toBe(true);
    expect(await entitledOf(generation)).toBe(true);
  });

  // Which organization services a vault may use, and the "vault was made"
  // step: the same on every edition. A build's answer is installed, a
  // build may answer one and leave the other, and no answer is "none".
  for (const edition of ["cloud", "onprem"] as const) {
    it(`${edition}: the service link hooks are the build's, and nothing without them`, async () => {
      const client = {} as never;
      const ask = {
        organizationId: "org-1",
        vaultId: "vault-1",
        table: "secret" as const,
        ids: ["service-1"],
      };
      const made = { organizationId: "org-1", vaultId: "vault-1" };

      const bare = await importGeneration({ edition });
      const bareLinks = await import("./hooks/service-link-hooks");
      bare.defaults.ensureEditionDefaults({});
      expect(
        await bareLinks.getServiceLinkHooks().linkedServiceIds(client, ask),
      ).toEqual([]);
      await expect(
        bareLinks.getServiceLinkHooks().vaultMade(client, made),
      ).resolves.toBeUndefined();

      const built = await importGeneration({ edition });
      const builtLinks = await import("./hooks/service-link-hooks");
      const linkedServiceIds = vi.fn(async () => ["service-1"]);
      built.defaults.ensureEditionDefaults({
        serviceLinks: { linkedServiceIds },
      });
      expect(
        await builtLinks.getServiceLinkHooks().linkedServiceIds(client, ask),
      ).toEqual(["service-1"]);
      expect(linkedServiceIds).toHaveBeenCalledWith(client, ask);
      // The half the build left out keeps its default.
      await expect(
        builtLinks.getServiceLinkHooks().vaultMade(client, made),
      ).resolves.toBeUndefined();
    });
  }

  // The cells a build adds to the re-encrypt pass: the same on every
  // edition. A build's list is installed, and no list is no extra cell.
  for (const edition of ["cloud", "onprem"] as const) {
    it(`${edition}: the re-encrypt cells are the build's, and none without them`, async () => {
      const bare = await importGeneration({ edition });
      const bareHooks = await import("./hooks/rewrap-hooks");
      bare.defaults.ensureEditionDefaults({});
      expect(bareHooks.getRewrapHooks().cells).toEqual([]);

      const built = await importGeneration({ edition });
      const builtHooks = await import("./hooks/rewrap-hooks");
      const rewrap = {
        cells: [
          {
            owner: { table: "stand_in_rows", column: "sealed" },
            liveTable: "stand_in_rows",
            liveColumn: "sealed",
            ownedThrough: "organization" as const,
          },
        ],
      };
      built.defaults.ensureEditionDefaults({ rewrap });
      expect(builtHooks.getRewrapHooks()).toBe(rewrap);
    });
  }

  // Audit retention: the build's answer on the hosted edition only. A
  // self-host keeps one day even when the build passes an answer.
  for (const edition of ["cloud", "onprem"] as const) {
    it(`${edition}: audit retention is the build's only where plans exist`, async () => {
      const bare = await importGeneration({ edition });
      const bareHooks = await import("./hooks/audit-retention");
      bare.defaults.ensureEditionDefaults({});
      expect(await bareHooks.getAuditRetentionHooks().auditLogDays("o")).toBe(
        1,
      );

      const built = await importGeneration({ edition });
      const builtHooks = await import("./hooks/audit-retention");
      built.defaults.ensureEditionDefaults({
        auditRetention: { auditLogDays: async () => 90 },
      });
      expect(await builtHooks.getAuditRetentionHooks().auditLogDays("o")).toBe(
        edition === "cloud" ? 90 : 1,
      );
    });
  }

  it("tests/hosts can still override, and null-reset returns to the edition default", async () => {
    const { providers } = await loadWith({
      edition: "cloud",
      ensure: true,
      hooks: true,
    });
    const fake = { assertAllowed: vi.fn(async () => {}) };
    try {
      providers.initRuleActionGate(fake);
      expect(providers.getRuleActionGate()).toBe(fake);
    } finally {
      providers.initRuleActionGate(null);
    }
    expect(providers.getRuleActionGate()).toBe(standIns.ruleActionGate);
  });
});

/**
 * Which secret-crypto backend is installed. The rule must match the gateway's
 * `wiring::create_crypto_service` exactly: an explicit SECRET_ENCRYPTION_KEY
 * selects local AES, otherwise (cloud) the envelope backend the build passes
 * in. The gateway decrypts
 * only the format its own backend writes, so when the two disagree every
 * credential the API saves (an OAuth reconnect, a refreshed token) is
 * unreadable at injection time — the request goes out with no credential and
 * the agent sees "access revoked".
 */
describe("secret crypto selection (parity with the gateway)", () => {
  const cryptoFor = async (env: {
    edition: "cloud" | "onprem";
    key: string;
    envelope?: boolean;
  }) => {
    const generation = await loadWith({ ...env, ensure: true });
    return {
      crypto: generation.crypto.getCrypto(),
      local: generation.local,
    };
  };

  it("cloud without SECRET_ENCRYPTION_KEY → the build's envelope backend", async () => {
    const { crypto } = await cryptoFor({
      edition: "cloud",
      key: "",
      envelope: true,
    });
    expect(crypto).toBe(fakeEnvelope);
  });

  it("cloud without the key and without an envelope backend refuses, naming the key", async () => {
    const { crypto } = await cryptoFor({ edition: "cloud", key: "" });
    await expect(crypto.encrypt("x", TEST_OWNER)).rejects.toThrow(
      /SECRET_ENCRYPTION_KEY is not set/,
    );
  });

  it("cloud WITH the key ignores an envelope backend, like the gateway", async () => {
    const { crypto, local } = await cryptoFor({
      edition: "cloud",
      key: KEY,
      envelope: true,
    });
    expect(crypto).toBe(local.cryptoService);
  });

  it("cloud WITH SECRET_ENCRYPTION_KEY → local AES, like the gateway", async () => {
    const { crypto, local } = await cryptoFor({ edition: "cloud", key: KEY });
    expect(crypto).toBe(local.cryptoService);
    // The local v2 format is the one the gateway's local backend writes too.
    expect(await crypto.encrypt("x", TEST_OWNER)).toMatch(
      /^v2\.l[0-9a-f]{8}\./,
    );
  });

  it("onprem → local AES", async () => {
    const { crypto, local } = await cryptoFor({ edition: "onprem", key: KEY });
    expect(crypto).toBe(local.cryptoService);
  });
});

/**
 * The check a host runs once at startup. It refuses exactly the deployments
 * the selection above leaves without a working backend, as the gateway's own
 * startup check does, so neither side starts and then fails on every secret.
 */
describe("the startup check for secret crypto (parity with the gateway)", () => {
  const checkFor = async (env: { edition: "cloud" | "onprem"; key: string }) =>
    (await loadWith({ ...env, ensure: true })).defaults.assertSecretCrypto;

  it("refuses when there is no key and no envelope backend, naming the key", async () => {
    for (const edition of ["cloud", "onprem"] as const) {
      const assertSecretCrypto = await checkFor({ edition, key: "" });
      expect(() => assertSecretCrypto(), edition).toThrow(
        /SECRET_ENCRYPTION_KEY is not set/,
      );
      expect(() => assertSecretCrypto({}), edition).toThrow(
        /SECRET_ENCRYPTION_KEY is not set/,
      );
    }
  });

  it("cloud without the key starts when the build passes an envelope backend", async () => {
    const assertSecretCrypto = await checkFor({ edition: "cloud", key: "" });
    expect(() =>
      assertSecretCrypto({ envelopeCrypto: fakeEnvelope }),
    ).not.toThrow();
  });

  it("onprem without the key refuses even with an envelope backend: only cloud uses one", async () => {
    const assertSecretCrypto = await checkFor({ edition: "onprem", key: "" });
    expect(() => assertSecretCrypto({ envelopeCrypto: fakeEnvelope })).toThrow(
      /SECRET_ENCRYPTION_KEY is not set/,
    );
  });

  it("refuses a bad old keys setting by place, on every edition, as the gateway does", async () => {
    const old = Buffer.alloc(32, 2).toString("base64");
    for (const edition of ["cloud", "onprem"] as const) {
      const ok = (
        await loadWith({ edition, key: KEY, oldKeys: old, ensure: true })
      ).defaults.assertSecretCrypto;
      expect(() => ok(), edition).not.toThrow();

      const same = (
        await loadWith({
          edition,
          key: KEY,
          oldKeys: `${old},${KEY}`,
          ensure: true,
        })
      ).defaults.assertSecretCrypto;
      expect(() => same(), edition).toThrow(
        "SECRET_ENCRYPTION_KEYS_OLD: the 2nd entry is the same as SECRET_ENCRYPTION_KEY",
      );
    }
    // Set with no current key: refused, even with an envelope backend.
    const keyless = (
      await loadWith({ edition: "cloud", key: "", oldKeys: old, ensure: true })
    ).defaults.assertSecretCrypto;
    expect(() => keyless({ envelopeCrypto: fakeEnvelope })).toThrow(
      /^SECRET_ENCRYPTION_KEYS_OLD is set, but SECRET_ENCRYPTION_KEY is not/,
    );
  });

  it("a key is enough on every edition", async () => {
    for (const edition of ["cloud", "onprem"] as const) {
      const assertSecretCrypto = await checkFor({ edition, key: KEY });
      expect(() => assertSecretCrypto(), edition).not.toThrow();
    }
  });

  it("runs the envelope backend's own start check, on every start path", async () => {
    const refusing = {
      ...fakeEnvelope,
      assertReady: () => {
        throw new Error("the envelope backend's key settings are bad");
      },
    };
    const refusal = /the envelope backend's key settings are bad/;
    // Fresh modules each time: these tests run the start path themselves,
    // which must not mark a generation other tests share.
    const cloud = await importGeneration({ edition: "cloud", key: "" });
    expect(() =>
      cloud.defaults.assertSecretCrypto({ envelopeCrypto: refusing }),
    ).toThrow(refusal);
    expect(() =>
      cloud.defaults.ensureEditionDefaults({ envelopeCrypto: refusing }),
    ).toThrow(refusal);
    // Refused again: a caller that catches and retries gets no further.
    expect(() =>
      cloud.defaults.ensureEditionDefaults({ envelopeCrypto: refusing }),
    ).toThrow(refusal);

    // Not asked where the backend is not the one in use: a local key, or an
    // edition that never takes an envelope backend.
    const withKey = await importGeneration({ edition: "cloud", key: KEY });
    expect(() =>
      withKey.defaults.assertSecretCrypto({ envelopeCrypto: refusing }),
    ).not.toThrow();
    expect(() =>
      withKey.defaults.ensureEditionDefaults({ envelopeCrypto: refusing }),
    ).not.toThrow();
    const selfHost = await importGeneration({ edition: "onprem", key: KEY });
    expect(() =>
      selfHost.defaults.ensureEditionDefaults({ envelopeCrypto: refusing }),
    ).not.toThrow();
  });

  it("refuses a bad write format on every start path, on every edition", async () => {
    for (const edition of ["cloud", "onprem"] as const) {
      const { defaults } = await importGeneration({
        edition,
        key: KEY,
        format: "V2",
      });
      const refusal = /SECRET_ENCRYPTION_FORMAT must be "v2" or "v1"/;
      // The API server's check, and the one every server start path runs.
      expect(() => defaults.assertSecretCrypto(), edition).toThrow(refusal);
      expect(() => defaults.ensureEditionDefaults(), edition).toThrow(refusal);
      // Refused again: a caller that catches and retries gets no further.
      expect(() => defaults.ensureEditionDefaults(), edition).toThrow(refusal);
    }
  });

  it("starts with either write format", async () => {
    for (const format of ["v2", "v1"]) {
      const { defaults } = await importGeneration({
        edition: "onprem",
        key: KEY,
        format,
      });
      expect(() => defaults.assertSecretCrypto(), format).not.toThrow();
      expect(() => defaults.ensureEditionDefaults(), format).not.toThrow();
    }
  });
});
