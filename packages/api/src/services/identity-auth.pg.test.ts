import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * An identity's key on REAL PostgreSQL, of both families: a machine's auth
 * key (`oc_auth_`) and a device's device key (`oc_device_`). When it
 * checks out, and that every way it fails answers the same null at the
 * same cost.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

const P = "idauth-";
const ORG = `${P}org`;
const VAULT = `${P}vault`;
const USER = `${P}user`;
const VAULT_IDENTITY = `${P}vault-identity`;
const DEVICE = `${P}device`;
const NOW = new Date("2026-12-09T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const CURRENT_PEPPER = "pg-proof-credential-pepper-0123456789ab";
const OLD_PEPPER = "pg-proof-earlier-pepper-0123456789abcd";

// Counted, so "one compare each" is read off the real function.
vi.mock("../lib/credentials", async (original) => {
  const actual = await original<typeof import("../lib/credentials.js")>();
  return { ...actual, matchCredential: vi.fn(actual.matchCredential) };
});

let db: Db;
let credentials: typeof import("../lib/credentials.js");
let identityAuth: typeof import("./identity-auth.js");

interface KeyMore {
  expiresAt?: Date;
  revokedAt?: Date;
  secretHash?: string;
  family?: "authKey" | "device";
  permissions?: string[];
}

/** A key of an identity, with its token: an auth key unless `family`
 *  says device. */
const authKey = async (identityId: string, more: KeyMore = {}) => {
  const made = credentials.makeCredential(more.family ?? "authKey");
  const row = await db.identityAuthKey.create({
    data: {
      organizationId: ORG,
      identityId,
      tokenId: made.tokenId,
      secretHash: more.secretHash ?? made.secretHash,
      name: `key-${made.tokenId}`,
      expiresAt: more.expiresAt ?? new Date(NOW.getTime() + DAY),
      revokedAt: more.revokedAt ?? null,
      permissions: more.permissions ?? [],
    },
    select: { id: true },
  });
  return { id: row.id, token: made.token };
};

/** A device key of the device, `manage` unless told otherwise. */
const deviceKey = (more: Omit<KeyMore, "family"> = {}) =>
  authKey(DEVICE, { permissions: ["manage"], ...more, family: "device" });

const standing = (token: string) =>
  identityAuth.identityKeyStanding(token, NOW);

/** The background writes of a check, once they have landed. */
const settled = async <T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
) =>
  vi.waitFor(async () => {
    const value = await read();
    if (!done(value)) throw new Error("not written yet");
    return value;
  });

const reset = async () => {
  await db.identity.deleteMany({ where: { organizationId: ORG } });
  await db.workspace.deleteMany({ where: { id: VAULT } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
};

describe.skipIf(!PROOF_URL)("an identity's auth key (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET = CURRENT_PEPPER;
    process.env.CREDENTIAL_PEPPER_SECRET_OLD = OLD_PEPPER;
    ({ db } = await import("@onecli/db"));
    credentials = await import("../lib/credentials.js");
    identityAuth = await import("./identity-auth.js");
    await reset();
  });

  afterAll(async () => {
    if (db) await reset();
    await db?.$disconnect();
  });

  beforeEach(async () => {
    await reset();
    vi.mocked(credentials.matchCredential).mockClear();
    await db.user.create({
      data: { id: USER, email: `${USER}@x.test`, externalAuthId: USER },
    });
    await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
    await db.organizationMember.create({
      data: {
        organizationId: ORG,
        userId: USER,
        userEmail: `${USER}@x.test`,
        role: "member",
      },
    });
    await db.workspace.create({
      data: { id: VAULT, name: VAULT, slug: VAULT, organizationId: ORG },
    });
    await db.identity.createMany({
      data: [
        {
          id: VAULT_IDENTITY,
          organizationId: ORG,
          vaultId: VAULT,
          name: "ci-runner",
        },
        { id: DEVICE, organizationId: ORG, userId: USER, name: "laptop" },
      ],
    });
  });

  it("answers a machine with its vault, and a device with its person and its rights", async () => {
    const ofVault = await authKey(VAULT_IDENTITY);
    const ofDevice = await deviceKey();

    expect(await standing(ofVault.token)).toEqual({
      is: "works",
      principal: {
        kind: "machine",
        vaultId: VAULT,
        identityId: VAULT_IDENTITY,
        authKeyId: ofVault.id,
        organizationId: ORG,
        name: "ci-runner",
        permissions: [],
      },
    });
    expect(await standing(ofDevice.token)).toEqual({
      is: "works",
      principal: {
        kind: "device",
        userId: USER,
        identityId: DEVICE,
        authKeyId: ofDevice.id,
        organizationId: ORG,
        name: "laptop",
        permissions: ["manage"],
      },
    });
  });

  it("gives a use-only device key no rights, and a device key manage", async () => {
    const useOnly = await deviceKey({ permissions: [] });
    const manages = await deviceKey();
    const rights = async (token: string) => {
      const got = await standing(token);
      return got?.is === "works" ? got.principal.permissions : null;
    };
    expect(await rights(useOnly.token)).toEqual([]);
    expect(await rights(manages.token)).toEqual(["manage"]);
  });

  it.each([["approve"], ["not-a-right"]])(
    "refuses to store a device key with %s",
    async (word) => {
      await expect(
        deviceKey({ permissions: ["manage", word] }),
      ).rejects.toThrow(/identity_auth_keys_known_permissions_check/);
    },
  );

  it("never lets a key of one family stand for an identity of the other", async () => {
    // An auth key on a device, and a device key on a machine.
    const authOnDevice = await authKey(DEVICE);
    const deviceOnMachine = await authKey(VAULT_IDENTITY, {
      family: "device",
      permissions: ["manage"],
    });
    expect(await standing(authOnDevice.token)).toBeNull();
    expect(await standing(deviceOnMachine.token)).toBeNull();
    // Control: each family on its own owner works.
    expect((await standing((await deviceKey()).token))?.is).toBe("works");
    expect((await standing((await authKey(VAULT_IDENTITY)).token))?.is).toBe(
      "works",
    );
  });

  it("lets two live keys of one identity work at once", async () => {
    const first = await authKey(VAULT_IDENTITY);
    const second = await authKey(VAULT_IDENTITY);

    expect((await standing(first.token))?.is).toBe("works");
    expect((await standing(second.token))?.is).toBe("works");
  });

  describe("every way a key fails", () => {
    const wrongSecret = (token: string) =>
      `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;

    it.each([
      [
        "an id no key has",
        async () => credentials.makeCredential("authKey").token,
      ],
      [
        "a wrong secret",
        async () => wrongSecret((await authKey(VAULT_IDENTITY)).token),
      ],
      [
        "a revoked key",
        async () => (await authKey(VAULT_IDENTITY, { revokedAt: NOW })).token,
      ],
      [
        "a key that ran out this instant",
        async () => (await authKey(VAULT_IDENTITY, { expiresAt: NOW })).token,
      ],
      [
        "a deleted identity",
        async () => {
          const { token } = await authKey(VAULT_IDENTITY);
          await db.identity.update({
            where: { id: VAULT_IDENTITY },
            data: { deletedAt: NOW },
          });
          return token;
        },
      ],
      [
        "a deleted identity that is paused too",
        async () => {
          const { token } = await authKey(VAULT_IDENTITY);
          await db.identity.update({
            where: { id: VAULT_IDENTITY },
            data: { deletedAt: NOW, disabledAt: NOW },
          });
          return token;
        },
      ],
      [
        "a device whose person is suspended",
        async () => {
          const { token } = await deviceKey();
          await db.organizationMember.updateMany({
            where: { organizationId: ORG, userId: USER },
            data: { status: "suspended" },
          });
          return token;
        },
      ],
      [
        "a device whose person left the organization",
        async () => {
          const { token } = await deviceKey();
          await db.organizationMember.deleteMany({
            where: { organizationId: ORG, userId: USER },
          });
          return token;
        },
      ],
      [
        "a paused device whose person left: dead, not paused",
        async () => {
          const { token } = await deviceKey();
          await db.identity.update({
            where: { id: DEVICE },
            data: { disabledAt: NOW },
          });
          await db.organizationMember.deleteMany({
            where: { organizationId: ORG, userId: USER },
          });
          return token;
        },
      ],
      [
        "a revoked device key",
        async () => (await deviceKey({ revokedAt: NOW })).token,
      ],
      [
        "a device key that ran out this instant",
        async () => (await deviceKey({ expiresAt: NOW })).token,
      ],
      [
        "a managing key's shape",
        async () => credentials.makeCredential("key").token,
      ],
      [
        "an agent session token's shape",
        async () => credentials.makeCredential("agentSession").token,
      ],
      ["no token", async () => ""],
    ])("answers null for %s", async (_, make) => {
      expect(await standing(await make())).toBeNull();
    });

    // Planted: a row of this table that a token of another family would
    // match by its id and its hash. Only the family check refuses it.
    it.each(["key", "agentSession"] as const)(
      "answers null for a %s token even when an auth key row holds its id and hash",
      async (kind) => {
        const other = credentials.makeCredential(kind);
        await db.identityAuthKey.create({
          data: {
            organizationId: ORG,
            identityId: VAULT_IDENTITY,
            tokenId: other.tokenId,
            secretHash: other.secretHash,
            name: `planted-${kind}`,
            expiresAt: new Date(NOW.getTime() + DAY),
          },
        });
        expect(await standing(other.token)).toBeNull();
        // Control: the same plant with an auth key's own token works, so
        // the row above was refused for its family and nothing else.
        const own = credentials.makeCredential("authKey");
        await db.identityAuthKey.create({
          data: {
            organizationId: ORG,
            identityId: VAULT_IDENTITY,
            tokenId: own.tokenId,
            secretHash: own.secretHash,
            name: `control-${kind}`,
            expiresAt: new Date(NOW.getTime() + DAY),
          },
        });
        expect((await standing(own.token))?.is).toBe("works");
      },
    );

    it("costs one compare for a wrong id and one for a wrong secret", async () => {
      const { token } = await authKey(VAULT_IDENTITY);
      const compare = vi.mocked(credentials.matchCredential);

      compare.mockClear();
      await standing(credentials.makeCredential("authKey").token);
      expect(compare).toHaveBeenCalledTimes(1);
      // No row: compared against the hash no token has.
      expect(compare.mock.calls[0]?.[1]).toBe(credentials.NO_ROW_HASH);

      compare.mockClear();
      await standing(wrongSecret(token));
      expect(compare).toHaveBeenCalledTimes(1);

      compare.mockClear();
      await standing(token);
      expect(compare).toHaveBeenCalledTimes(1);
    });

    it("records no use by checking: only a call that let the key in does", async () => {
      const revoked = await authKey(VAULT_IDENTITY, { revokedAt: NOW });
      const checked = await authKey(VAULT_IDENTITY);
      expect(await standing(revoked.token)).toBeNull();
      expect((await standing(checked.token))?.is).toBe("works");
      // A key let in right after: its write lands. The two checked keys'
      // writes, had they started, would have landed before it.
      const admitted = await authKey(VAULT_IDENTITY);
      identityAuth.recordAuthKeyUse(
        { authKeyId: admitted.id, identityId: VAULT_IDENTITY },
        NOW,
      );
      await settled(
        () =>
          db.identityAuthKey.findUniqueOrThrow({ where: { id: admitted.id } }),
        (row) => row.lastUsedAt !== null,
      );
      expect(
        await db.identityAuthKey.findMany({
          where: { id: { in: [revoked.id, checked.id] } },
          select: { lastUsedAt: true },
        }),
      ).toEqual([{ lastUsedAt: null }, { lastUsedAt: null }]);
    });
  });

  describe("a paused identity", () => {
    it("tells the holder of a right key, and nobody else", async () => {
      const { token } = await authKey(VAULT_IDENTITY);
      await db.identity.update({
        where: { id: VAULT_IDENTITY },
        data: { disabledAt: NOW },
      });

      expect(await standing(token)).toEqual({ is: "paused" });
      const last = token.endsWith("A") ? "B" : "A";
      expect(await standing(`${token.slice(0, -1)}${last}`)).toBeNull();
    });

    it("tells a paused device's key it is paused", async () => {
      const { token } = await deviceKey();
      await db.identity.update({
        where: { id: DEVICE },
        data: { disabledAt: NOW },
      });
      expect(await standing(token)).toEqual({ is: "paused" });
    });

    it("works again when it is turned on, with the same key", async () => {
      const { token } = await authKey(VAULT_IDENTITY);
      await db.identity.update({
        where: { id: VAULT_IDENTITY },
        data: { disabledAt: NOW },
      });
      expect(await standing(token)).toEqual({ is: "paused" });

      await db.identity.update({
        where: { id: VAULT_IDENTITY },
        data: { disabledAt: null },
      });
      expect((await standing(token))?.is).toBe("works");
    });
  });

  describe("what a use records", () => {
    it("writes when the key and its identity were used, once a minute at most", async () => {
      const { id } = await authKey(VAULT_IDENTITY);
      const used = () =>
        Promise.all([
          db.identityAuthKey.findUniqueOrThrow({
            where: { id },
            select: { lastUsedAt: true },
          }),
          db.identity.findUniqueOrThrow({
            where: { id: VAULT_IDENTITY },
            select: { lastUsedAt: true },
          }),
        ]);

      const use = (at: Date) =>
        identityAuth.recordAuthKeyUse(
          { authKeyId: id, identityId: VAULT_IDENTITY },
          at,
        );
      use(NOW);
      expect(
        await settled(used, (rows) => rows.every((row) => row.lastUsedAt)),
      ).toEqual([{ lastUsedAt: NOW }, { lastUsedAt: NOW }]);

      // Half a minute later: not written. A minute and a second: written.
      // The two writes are separate and not awaited, so wait for both.
      const soon = new Date(NOW.getTime() + 30_000);
      const later = new Date(NOW.getTime() + 61_000);
      use(soon);
      use(later);
      expect(
        await settled(used, (rows) =>
          rows.every((row) => row.lastUsedAt?.getTime() === later.getTime()),
        ),
      ).toEqual([{ lastUsedAt: later }, { lastUsedAt: later }]);
    });

    it("moves a key hashed under an old pepper to the current one", async () => {
      const made = credentials.makeCredential("authKey");
      const oldHash = credentials.hashWithPepper(
        made.token,
        credentials.derivePepper(OLD_PEPPER),
      );
      const row = await db.identityAuthKey.create({
        data: {
          organizationId: ORG,
          identityId: VAULT_IDENTITY,
          tokenId: made.tokenId,
          secretHash: oldHash,
          name: "old-pepper",
          expiresAt: new Date(NOW.getTime() + DAY),
        },
        select: { id: true },
      });

      expect((await standing(made.token))?.is).toBe("works");
      const moved = await settled(
        () =>
          db.identityAuthKey.findUniqueOrThrow({
            where: { id: row.id },
            select: { secretHash: true },
          }),
        (found) => found.secretHash !== oldHash,
      );
      expect(moved.secretHash).toBe(made.secretHash);
      expect((await standing(made.token))?.is).toBe("works");
    });
  });
});
