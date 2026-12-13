import { createCipheriv, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import { CAN_SEAL } from "../../testing/crypto-stand-in.js";

/**
 * The rewrite of one stored value, against real PostgreSQL and the local
 * key backend: the value comes back the same, a second run changes
 * nothing, and no failure, race or wrong organization ever changes a row.
 * For an app connection, also: the gateway's refresh and the pass never
 * cross.
 *
 * Env-gated like the other proof suites; see pg-proof.ts.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Rewrite = typeof import("./rewrite");
type Rows = typeof import("./rows");
type RewrapCell = import("./rows").RewrapCell;
type RewriteContext = import("./rewrite").RewriteContext;
type CryptoService = import("../../lib/crypto-types").CryptoService;

const ORG_A = "crw-org-a";
const ORG_B = "crw-org-b";
const WS_A = "crw-ws-a";
const ROW = "crw-secret";
const CONN = "crw-conn";
const VERSION = "crw-version";
const SOURCE = "crw-source";
const PLAIN = "sk-rewrap-plain-value";

/** A value in the 3-part format from before v2, under `key`. */
const sealOld = (key: Buffer, plaintext: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const body = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return [iv, cipher.getAuthTag(), body]
    .map((part) => part.toString("base64"))
    .join(":");
};

describe.skipIf(!PROOF_URL)("the rewrite of one stored value", () => {
  let db: Db;
  let rewrite: Rewrite;
  let cells: Rows["SHARED_CELLS"];
  let crypto: CryptoService;
  let key: Buffer;
  let owners: typeof import("../../lib/ciphertext-owners");

  /** A run that rewrites every table, on the local key backend. */
  const context = (over: Partial<RewriteContext> = {}): RewriteContext => ({
    crypto,
    keys: { local: true, envelope: false },
    include: new Set(["app_connections"]),
    ...over,
  });

  const cleanup = async () => {
    await db.serviceVersion.deleteMany({ where: { id: VERSION } });
    await db.secret.deleteMany({ where: { id: { startsWith: "crw-" } } });
    await db.appConnection.deleteMany({
      where: { id: { startsWith: "crw-" } },
    });
    await db.vaultConnection.deleteMany({ where: { workspaceId: WS_A } });
    await db.workspace.deleteMany({ where: { id: WS_A } });
    await db.organization.deleteMany({
      where: { id: { in: [ORG_A, ORG_B] } },
    });
  };

  const seed = (encryptedValue: string) =>
    db.secret.create({
      data: {
        id: ROW,
        name: ROW,
        type: "generic",
        hostPattern: "api.example.invalid",
        scope: "workspace",
        workspaceId: WS_A,
        encryptedValue,
      },
    });
  const stored = async () =>
    (await db.secret.findUniqueOrThrow({ where: { id: ROW } }))
      .encryptedValue ?? "";

  const seedConnection = (credentials: string) =>
    db.appConnection.create({
      data: {
        id: CONN,
        provider: "pagerduty",
        scope: "workspace",
        workspaceId: WS_A,
        credentials,
      },
    });
  const storedConnection = async () =>
    (await db.appConnection.findUniqueOrThrow({ where: { id: CONN } }))
      .credentials ?? "";

  /**
   * The gateway's side of a token refresh, statement for statement
   * (`lock_app_connection_refresh`, then `replace_app_connection_credentials`
   * in `apps/gateway/crates/db`): take the row's lock, read what is stored,
   * let `meanwhile` happen while the provider is asked, then store the new
   * token only over the value that was read. True when that write landed.
   */
  const gatewayRefresh = (
    refreshed: string,
    meanwhile: () => Promise<void>,
  ): Promise<boolean> =>
    db.$transaction(
      async (tx) => {
        // Executed, not queried: the function returns void.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(
          hashtextextended('app-connection-refresh:' || ${CONN}, 0))`;
        const [read] = await tx.$queryRaw<{ credentials: string }[]>`
          SELECT credentials FROM app_connections WHERE id = ${CONN}`;
        await meanwhile();
        const written = await tx.$executeRaw`
          UPDATE app_connections
          SET credentials = ${refreshed}, reauth_required_at = NULL,
              updated_at = now()
          WHERE id = ${CONN} AND credentials = ${read?.credentials}`;
        return written === 1;
      },
      { timeout: 20_000 },
    );

  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.SECRET_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
    key = Buffer.from(process.env.SECRET_ENCRYPTION_KEY, "base64");
    ({ db } = await import("@onecli/db"));
    ({ cryptoService: crypto } = await import("../../lib/crypto"));
    rewrite = await import("./rewrite");
    cells = (await import("./rows")).SHARED_CELLS;
    owners = await import("../../lib/ciphertext-owners");

    await cleanup();
    await db.organization.createMany({
      data: [ORG_A, ORG_B].map((id) => ({ id, name: id, slug: id })),
    });
    await db.workspace.create({
      data: { id: WS_A, name: WS_A, organizationId: ORG_A },
    });
  });

  beforeEach(async () => {
    await db.secret.deleteMany({ where: { id: { startsWith: "crw-" } } });
    await db.appConnection.deleteMany({
      where: { id: { startsWith: "crw-" } },
    });
    await db.vaultConnection.deleteMany({ where: { workspaceId: WS_A } });
  });

  afterAll(async () => {
    await cleanup();
  });

  it("rewrites an old value: same text, current format, its own owner", async () => {
    const old = sealOld(key, PLAIN);
    const before = await seed(old);

    expect(
      await rewrite.rewriteRow(context(), cells.secret, ORG_A, {
        id: ROW,
        stored: old,
      }),
    ).toBe("rewritten");

    const after = await db.secret.findUniqueOrThrow({ where: { id: ROW } });
    expect(after.encryptedValue).toMatch(/^v2\.l[0-9a-f]{8}\./);
    const owner = (org: string) => owners.ciphertextOwner("secret", org, ROW);
    expect(await crypto.decrypt(after.encryptedValue ?? "", owner(ORG_A))).toBe(
      PLAIN,
    );
    // Bound now: it no longer opens for another organization.
    await expect(
      crypto.decrypt(after.encryptedValue ?? "", owner(ORG_B)),
    ).rejects.toThrow();
    // No person changed the row.
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it("a second run opens nothing and writes nothing", async () => {
    const old = sealOld(key, PLAIN);
    await seed(old);
    await rewrite.rewriteRow(context(), cells.secret, ORG_A, {
      id: ROW,
      stored: old,
    });
    const first = await stored();

    const never: CryptoService = {
      ...CAN_SEAL,
      encrypt: () => Promise.reject(new Error("the second run sealed")),
      decrypt: () => Promise.reject(new Error("the second run opened")),
    };
    expect(
      await rewrite.rewriteRow(
        context({ crypto: never }),
        cells.secret,
        ORG_A,
        { id: ROW, stored: first },
      ),
    ).toBe("current");
    expect(await stored()).toBe(first);
  });

  it("keeps a value that does not open", async () => {
    const foreign = sealOld(randomBytes(32), PLAIN);
    await seed(foreign);
    expect(
      await rewrite.rewriteRow(context(), cells.secret, ORG_A, {
        id: ROW,
        stored: foreign,
      }),
    ).toBe("failed");
    expect(await stored()).toBe(foreign);
  });

  it("keeps a value in a format it does not know", async () => {
    await seed("not a stored value");
    expect(
      await rewrite.rewriteRow(context(), cells.secret, ORG_A, {
        id: ROW,
        stored: "not a stored value",
      }),
    ).toBe("unknown");
    expect(await stored()).toBe("not a stored value");
  });

  it("names an old value this backend has no key for, and opens nothing", async () => {
    const old = sealOld(key, PLAIN);
    await seed(old);
    const never: CryptoService = {
      ...CAN_SEAL,
      encrypt: () => Promise.reject(new Error("sealed")),
      decrypt: () => Promise.reject(new Error("opened")),
    };
    // A backend with a key service and no local key meets a 3-part value.
    expect(
      await rewrite.rewriteRow(
        context({ crypto: never, keys: { local: false, envelope: true } }),
        cells.secret,
        ORG_A,
        { id: ROW, stored: old },
      ),
    ).toBe("no-key-here");
    // And the other way round, with a 4-part value.
    const fourPart = `${randomBytes(64).toString("base64")}:${old}`;
    expect(
      await rewrite.rewriteRow(
        context({ crypto: never }),
        cells.secret,
        ORG_A,
        { id: ROW, stored: fourPart },
      ),
    ).toBe("no-key-here");
    expect(await stored()).toBe(old);
  });

  it("leaves a row that changed after it was read", async () => {
    const read = sealOld(key, PLAIN);
    const newer = sealOld(key, "a person's newer value");
    await seed(newer);
    expect(
      await rewrite.rewriteRow(context(), cells.secret, ORG_A, {
        id: ROW,
        stored: read,
      }),
    ).toBe("skipped");
    expect(await stored()).toBe(newer);
  });

  it("writes nothing for an organization the row is not in", async () => {
    // An old value opens for any owner, so only the write's own fence
    // stands between this call and a row sealed for the wrong organization.
    const old = sealOld(key, PLAIN);
    await seed(old);
    expect(
      await rewrite.rewriteRow(context(), cells.secret, ORG_B, {
        id: ROW,
        stored: old,
      }),
    ).toBe("skipped");
    expect(await stored()).toBe(old);
  });

  it("keeps the old value when the new one does not open", async () => {
    const old = sealOld(key, PLAIN);
    await seed(old);
    const { localKeyId, sealLocal } = await import("../../lib/ciphertext-v2");
    const otherKey = randomBytes(32);
    // Seals a well-formed current value that this server cannot open.
    const broken: CryptoService = {
      ...CAN_SEAL,
      decrypt: crypto.decrypt,
      encrypt: async (plaintext, owner) =>
        sealLocal(otherKey, localKeyId(otherKey), plaintext, owner),
    };
    expect(
      await rewrite.rewriteRow(
        context({ crypto: broken }),
        cells.secret,
        ORG_A,
        { id: ROW, stored: old },
      ),
    ).toBe("failed");
    expect(await stored()).toBe(old);
  });

  it("keeps the old value when the new one opens to other text", async () => {
    const old = sealOld(key, PLAIN);
    await seed(old);
    const wrong: CryptoService = {
      ...CAN_SEAL,
      decrypt: crypto.decrypt,
      encrypt: (_plaintext, owner) => crypto.encrypt("other text", owner),
    };
    expect(
      await rewrite.rewriteRow(
        context({ crypto: wrong }),
        cells.secret,
        ORG_A,
        { id: ROW, stored: old },
      ),
    ).toBe("failed");
    expect(await stored()).toBe(old);
  });

  it("refuses a backend that writes the old format, and writes nothing", async () => {
    const old = sealOld(key, PLAIN);
    await seed(old);
    const oldWriter: CryptoService = {
      ...CAN_SEAL,
      decrypt: crypto.decrypt,
      encrypt: async (plaintext) => sealOld(key, plaintext),
    };
    await expect(
      rewrite.rewriteRow(context({ crypto: oldWriter }), cells.secret, ORG_A, {
        id: ROW,
        stored: old,
      }),
    ).rejects.toBeInstanceOf(rewrite.OldWriteFormatError);
    expect(await stored()).toBe(old);
  });

  it("an error from the backend never reaches the caller", async () => {
    const old = sealOld(key, PLAIN);
    await seed(old);
    const loud: CryptoService = {
      ...CAN_SEAL,
      decrypt: () => Promise.reject(new Error(`could not open ${PLAIN}`)),
      encrypt: crypto.encrypt,
    };
    // An outcome, not a throw: the text of the error goes nowhere.
    expect(
      await rewrite.rewriteRow(context({ crypto: loud }), cells.secret, ORG_A, {
        id: ROW,
        stored: old,
      }),
    ).toBe("failed");
  });

  describe("a sealed field inside a JSON column", () => {
    // These cells are counted only in this version. The cases run the
    // write on a copy that is switched on, so it is proven before it is.
    let cell: RewrapCell;
    const data = async () =>
      (await db.vaultConnection.findUniqueOrThrow({ where: { id: SOURCE } }))
        .connectionData as Record<string, unknown>;
    const seedSource = (connectionData: Record<string, string | number>) =>
      db.vaultConnection.create({
        data: {
          id: SOURCE,
          workspaceId: WS_A,
          provider: "bitwarden",
          status: "paired",
          connectionData,
        },
      });

    beforeAll(() => {
      cell = { ...cells.bitwardenPairing, countOnly: false };
    });

    it("as shipped, is counted and never rewritten", async () => {
      const old = sealOld(key, PLAIN);
      await seedSource({ encrypted: old });
      expect(
        await rewrite.rewriteRow(context(), cells.bitwardenPairing, ORG_A, {
          id: SOURCE,
          stored: old,
        }),
      ).toBe("count-only");
      expect(await data()).toEqual({ encrypted: old });
    });

    it("rewrites only its own field", async () => {
      const old = sealOld(key, PLAIN);
      await seedSource({ encrypted: old, generation: 7 });
      expect(
        await rewrite.rewriteRow(context(), cell, ORG_A, {
          id: SOURCE,
          stored: old,
        }),
      ).toBe("rewritten");
      const after = await data();
      expect(after.generation).toBe(7);
      expect(
        await crypto.decrypt(
          String(after.encrypted),
          owners.ciphertextOwner(cell.owner, ORG_A, SOURCE),
        ),
      ).toBe(PLAIN);
    });

    it("keeps a write to another field made between its read and its write", async () => {
      const old = sealOld(key, PLAIN);
      await seedSource({ encrypted: old, generation: 7 });
      // The pass has read the row. Another writer changes another field.
      await db.$executeRaw`UPDATE external_sources
        SET connection_data = jsonb_set(connection_data, '{generation}', '8')
        WHERE id = ${SOURCE}`;
      expect(
        await rewrite.rewriteRow(context(), cell, ORG_A, {
          id: SOURCE,
          stored: old,
        }),
      ).toBe("rewritten");
      const after = await data();
      // Both writes are there: nothing was put back from the pass's read.
      expect(after.generation).toBe(8);
      expect(String(after.encrypted)).toMatch(/^v2\./);
    });

    it("leaves the row when its own field changed meanwhile", async () => {
      const read = sealOld(key, PLAIN);
      const newer = sealOld(key, "a newer pairing");
      await seedSource({ encrypted: newer, generation: 7 });
      expect(
        await rewrite.rewriteRow(context(), cell, ORG_A, {
          id: SOURCE,
          stored: read,
        }),
      ).toBe("skipped");
      expect(await data()).toEqual({ encrypted: newer, generation: 7 });
    });
  });

  it("rewrites a key's earlier version for its own row, and it still opens", async () => {
    await seed(sealOld(key, "current-value"));
    const old = sealOld(key, PLAIN);
    await db.serviceVersion.create({
      data: {
        id: VERSION,
        organizationId: ORG_A,
        secretId: ROW,
        version: 1,
        encryptedValue: old,
        config: {},
      },
    });
    // Read for the wrong organization: nothing is written.
    expect(
      await rewrite.rewriteRow(context(), cells.serviceVersion, ORG_B, {
        id: VERSION,
        stored: old,
      }),
    ).toBe("skipped");
    expect(
      await rewrite.rewriteRow(context(), cells.serviceVersion, ORG_A, {
        id: VERSION,
        stored: old,
      }),
    ).toBe("rewritten");
    const after = await db.serviceVersion.findUniqueOrThrow({
      where: { id: VERSION },
    });
    expect(after.encryptedValue).toMatch(/^v2\.l[0-9a-f]{8}\./);
    expect(
      await crypto.decrypt(
        after.encryptedValue ?? "",
        owners.ciphertextOwner("serviceVersion", ORG_A, VERSION),
      ),
    ).toBe(PLAIN);
    // Sealed for the version row: it never opens as the key's own value.
    await expect(
      crypto.decrypt(
        after.encryptedValue ?? "",
        owners.ciphertextOwner("secret", ORG_A, ROW),
      ),
    ).rejects.toThrow();
  });

  describe("an app connection, which the gateway refreshes", () => {
    it("is left alone unless the run names its table", async () => {
      const old = sealOld(key, PLAIN);
      await seedConnection(old);
      expect(
        await rewrite.rewriteRow(
          context({ include: new Set() }),
          cells.appConnection,
          ORG_A,
          { id: CONN, stored: old },
        ),
      ).toBe("off-by-setting");
      expect(await storedConnection()).toBe(old);
    });

    it("is rewritten when no refresh holds its lock", async () => {
      const old = sealOld(key, PLAIN);
      await seedConnection(old);
      expect(
        await rewrite.rewriteRow(context(), cells.appConnection, ORG_A, {
          id: CONN,
          stored: old,
        }),
      ).toBe("rewritten");
      expect(
        await crypto.decrypt(
          await storedConnection(),
          owners.ciphertextOwner("appConnection", ORG_A, CONN),
        ),
      ).toBe(PLAIN);
    });

    it("during a refresh the pass writes nothing, and the refreshed token is stored", async () => {
      const old = sealOld(key, PLAIN);
      const refreshed = sealOld(key, "the refreshed token");
      await seedConnection(old);
      let outcome = "";
      const landed = await gatewayRefresh(refreshed, async () => {
        outcome = await rewrite.rewriteRow(
          context(),
          cells.appConnection,
          ORG_A,
          { id: CONN, stored: old },
        );
        // The pass did not wait and did not write.
        expect(await storedConnection()).toBe(old);
      });
      expect(outcome).toBe("busy");
      expect(landed).toBe(true);
      expect(await storedConnection()).toBe(refreshed);
    });

    it("control: without the lock the same refresh loses its token", async () => {
      // The same cell with the lock switched off: what the pass would do to
      // the gateway if it did not take the lock.
      const unlocked = { ...cells.appConnection, refreshLock: false };
      const old = sealOld(key, PLAIN);
      const refreshed = sealOld(key, "the refreshed token");
      await seedConnection(old);
      let outcome = "";
      const landed = await gatewayRefresh(refreshed, async () => {
        outcome = await rewrite.rewriteRow(context(), unlocked, ORG_A, {
          id: CONN,
          stored: old,
        });
      });
      expect(outcome).toBe("rewritten");
      // The gateway's write missed: the refreshed token is gone.
      expect(landed).toBe(false);
      expect(await storedConnection()).not.toBe(refreshed);
    });

    it("reads the row again under the lock, so a refresh that just ended is kept", async () => {
      const old = sealOld(key, PLAIN);
      const refreshed = sealOld(key, "the refreshed token");
      // The batch read `old`. A refresh then finished and stored a new pair.
      await seedConnection(refreshed);
      expect(
        await rewrite.rewriteRow(context(), cells.appConnection, ORG_A, {
          id: CONN,
          stored: old,
        }),
      ).toBe("rewritten");
      // What was rewritten is the refreshed token, not the stale read.
      expect(
        await crypto.decrypt(
          await storedConnection(),
          owners.ciphertextOwner("appConnection", ORG_A, CONN),
        ),
      ).toBe("the refreshed token");
    });

    it("a slow key backend cannot hold the lock past its bound", async () => {
      const old = sealOld(key, PLAIN);
      await seedConnection(old);
      const slow: CryptoService = {
        ...CAN_SEAL,
        encrypt: crypto.encrypt,
        decrypt: async (value, owner) => {
          await new Promise((resolve) => setTimeout(resolve, 1_200));
          return crypto.decrypt(value, owner);
        },
      };
      expect(
        await rewrite.rewriteRow(
          context({ crypto: slow, lockBoundMs: 300 }),
          cells.appConnection,
          ORG_A,
          { id: CONN, stored: old },
        ),
      ).toBe("failed");
      expect(await storedConnection()).toBe(old);
      // The lock is free again: a refresh takes it and stores its token.
      const refreshed = sealOld(key, "the refreshed token");
      expect(await gatewayRefresh(refreshed, async () => {})).toBe(true);
    });

    it("writes nothing for an organization the row is not in", async () => {
      const old = sealOld(key, PLAIN);
      await seedConnection(old);
      expect(
        await rewrite.rewriteRow(context(), cells.appConnection, ORG_B, {
          id: CONN,
          stored: old,
        }),
      ).toBe("skipped");
      expect(await storedConnection()).toBe(old);
    });
  });
});
