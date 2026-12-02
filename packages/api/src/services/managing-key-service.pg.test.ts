import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Rotating the key pepper, on REAL
 * PostgreSQL through `authenticateManagingKey`:
 *
 *   - a key hashed under value A still works once A moves to
 *     `CREDENTIAL_PEPPER_SECRET_OLD` and B is current, and its row is
 *     rehashed under B on that use;
 *   - after the rehash, dropping A from the old list still lets it in;
 *   - a key hashed under a value in neither list is refused;
 *   - changing `GATEWAY_INTERNAL_SECRET` alone leaves every key working.
 *
 * Both lookups are covered: a new `oc_key_` key (by its id) and a moved old
 * `oc_` key (by the hash of the whole token). The env is read when the module
 * loads, so each setup imports the service afresh.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Service = typeof import("./managing-key-service.js");

const A = "pepper-value-a-0123456789abcdefghijklmnopqrstu";
const B = "pepper-value-b-0123456789abcdefghijklmnopqrstu";
const C = "pepper-value-c-0123456789abcdefghijklmnopqrstu";
const GATEWAY_ONE = "gateway-internal-one-0123456789abcdefghij";
const GATEWAY_TWO = "gateway-internal-two-0123456789abcdefghij";

const P = "pepperproof-";
const ORG = `${P}org`;
const USER = `${P}user`;
// The base62 secret of 32 bytes of 0x01, the first `secretBytes` vector, in
// parts so the file never holds a whole random-looking value.
const SECRET_PART = [
  "0El6XFXwsUF",
  "D8J2vGxsabo",
  "W7rZYnQRBP5",
  "d9erwRwd29",
].join("");
const NEW_ID = "pepperproofa";
const NEW_KEY = `oc_key_${NEW_ID}_${SECRET_PART}`;
const OLD_KEY = `oc_${"c3".repeat(32)}`;
const STRANGER_ID = "pepperproofb";
const STRANGER_KEY = `oc_key_${STRANGER_ID}_${SECRET_PART}`;

let db: Db;
let hashUnder: (source: string, token: string) => string;
const clients: Db[] = [];

/** The service, loaded under the given pepper env. */
const serviceWith = async (env: {
  current: string;
  old?: string;
  gateway?: string;
}): Promise<Service> => {
  process.env.CREDENTIAL_PEPPER_SECRET = env.current;
  if (env.old === undefined) delete process.env.CREDENTIAL_PEPPER_SECRET_OLD;
  else process.env.CREDENTIAL_PEPPER_SECRET_OLD = env.old;
  process.env.GATEWAY_INTERNAL_SECRET = env.gateway ?? GATEWAY_ONE;
  vi.resetModules();
  const service = await import("./managing-key-service.js");
  clients.push((await import("@onecli/db")).db);
  return service;
};

const storedHash = async (tokenId: string | null, name: string) =>
  (
    await db.managingKey.findFirstOrThrow({
      where: { userId: USER, name, ...(tokenId ? { tokenId } : {}) },
      select: { secretHash: true },
    })
  ).secretHash;

/** The rehash is written in the background: wait for it, up to 3 s. */
const waitForHash = async (name: string, expected: string) => {
  for (let i = 0; i < 60; i += 1) {
    if ((await storedHash(null, name)) === expected) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(await storedHash(null, name)).toBe(expected);
};

const reset = async () => {
  await db.managingKey.deleteMany({ where: { userId: USER } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
  await db.organization.deleteMany({ where: { id: ORG } });
};

describe.skipIf(!PROOF_URL)("rotating the key pepper (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    ({ db } = await import("@onecli/db"));
    const { derivePepper, hashWithPepper } =
      await import("../lib/credentials.js");
    hashUnder = (source, token) => hashWithPepper(token, derivePepper(source));
    await reset();
    await db.organization.create({
      data: { id: ORG, name: ORG, slug: `${ORG}-slug` },
    });
    await db.user.create({
      data: { id: USER, email: `${USER}@example.com`, externalAuthId: USER },
    });
    await db.organizationMember.create({
      data: {
        organizationId: ORG,
        userId: USER,
        userEmail: `${USER}@example.com`,
        role: "owner",
      },
    });
    const base = {
      organizationId: ORG,
      userId: USER,
      permissions: ["manage"],
    };
    await db.managingKey.createMany({
      data: [
        {
          ...base,
          name: "new",
          tokenId: NEW_ID,
          secretHash: hashUnder(A, NEW_KEY),
          createdVia: "api",
        },
        {
          ...base,
          name: "old",
          secretHash: hashUnder(A, OLD_KEY),
          createdVia: "migrated",
        },
        {
          ...base,
          name: "stranger",
          tokenId: STRANGER_ID,
          secretHash: hashUnder(C, STRANGER_KEY),
          createdVia: "api",
        },
      ],
    });
  });

  afterAll(async () => {
    if (!db) return;
    await reset();
    for (const client of new Set([db, ...clients])) await client.$disconnect();
  });

  it("works under its first value while that value is current (the start)", async () => {
    const service = await serviceWith({ current: A });
    expect((await service.authenticateManagingKey(NEW_KEY))?.userId).toBe(USER);
    expect((await service.authenticateManagingKey(OLD_KEY))?.userId).toBe(USER);
    expect(await service.authenticateManagingKey(STRANGER_KEY)).toBeNull();
  });

  it("A moves to _OLD and B is current: both keys work, and are rehashed to B", async () => {
    const service = await serviceWith({ current: B, old: A });
    expect((await service.authenticateManagingKey(NEW_KEY))?.userId).toBe(USER);
    expect((await service.authenticateManagingKey(OLD_KEY))?.userId).toBe(USER);
    await waitForHash("new", hashUnder(B, NEW_KEY));
    await waitForHash("old", hashUnder(B, OLD_KEY));
  });

  it("after the rehash, dropping A from _OLD still lets both keys in", async () => {
    const service = await serviceWith({ current: B });
    expect((await service.authenticateManagingKey(NEW_KEY))?.userId).toBe(USER);
    expect((await service.authenticateManagingKey(OLD_KEY))?.userId).toBe(USER);
  });

  it("a key hashed under a value in neither list is refused (negative control)", async () => {
    const service = await serviceWith({ current: B, old: A });
    expect(await service.authenticateManagingKey(STRANGER_KEY)).toBeNull();
    // Its row is never touched.
    expect(await storedHash(STRANGER_ID, "stranger")).toBe(
      hashUnder(C, STRANGER_KEY),
    );
  });

  it("changing GATEWAY_INTERNAL_SECRET alone leaves every key working (6.9 B)", async () => {
    const before = await serviceWith({ current: B, gateway: GATEWAY_ONE });
    expect((await before.authenticateManagingKey(NEW_KEY))?.userId).toBe(USER);
    expect((await before.authenticateManagingKey(OLD_KEY))?.userId).toBe(USER);
    const after = await serviceWith({ current: B, gateway: GATEWAY_TWO });
    expect((await after.authenticateManagingKey(NEW_KEY))?.userId).toBe(USER);
    expect((await after.authenticateManagingKey(OLD_KEY))?.userId).toBe(USER);
    expect(await storedHash(null, "new")).toBe(hashUnder(B, NEW_KEY));
  });
});
