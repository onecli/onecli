import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof";

/**
 * The hourly clean-up of agent sign-ups on REAL PostgreSQL. An unclaimed
 * sign-up whose week is over is deleted with its whole account. A live
 * one, and a claimed one inside its 30 days, stay. A claimed one that
 * still names its unclaimed account loses that account and keeps its row.
 *
 * Each sign-up here is made by the product's own start, so what is deleted
 * is a real account: an organization, its vault and Test key, a device and
 * its key, and the placeholder person.
 *
 * The job reads every sign-up. The table is this suite's alone while it
 * runs: the pg project runs one file at a time (`vitest.config.ts`).
 */

const url = proofDatabaseUrl();
let db: typeof import("@onecli/db").db;
let retention: typeof import("./agent-signup-retention-service");
let signups: typeof import("./agent-signup-service");
let deleteAccount: typeof import("./account-deletion-service").deleteAccount;

const P = "signupretention-";
const ORG = `${P}org`;
const USER = `${P}user`;
const VAULT = `${P}v`;
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

let addressCounter = 0;

/** A real unclaimed account, as `POST /v2/signups` makes it. */
const start = async () => {
  addressCounter += 1;
  const result = await signups.startSignup({
    computer: "person",
    address: `198.51.100.${String(addressCounter)}`,
  });
  if (result.kind !== "started") throw new Error(`not started: ${result.kind}`);
  const { id, organizationId } = result.started.signup;
  return { id, organizationId };
};

/** Moves a sign-up's end, and its account's with it. */
const endsAt = (id: string, expiresAt: Date) =>
  db.signup.update({ where: { id }, data: { expiresAt } });

const rowOf = (id: string) => db.signup.findUnique({ where: { id } });

/** What is left of an unclaimed account: its organization and its person. */
const accountOf = async (signup: { id: string; organizationId: string }) => ({
  organization: await db.organization.count({
    where: { id: signup.organizationId },
  }),
  person: await db.user.count({
    where: { externalAuthId: `signup-${signup.id}` },
  }),
  keys: await db.identityAuthKey.count({
    where: { organizationId: signup.organizationId },
  }),
});

const GONE = { organization: 0, person: 0, keys: 0 };
const THERE = { organization: 1, person: 1, keys: 1 };

const clean = async () => {
  const placeholders = await db.user.findMany({
    where: { externalAuthId: { startsWith: "signup-" } },
    select: { id: true, email: true },
  });
  for (const { id, email } of placeholders) {
    // An organization a test gave a second member is not deleted by its
    // owner's account: that member leaves first.
    await db.organizationMember.deleteMany({
      where: {
        userId: USER,
        organization: { members: { some: { userId: id } } },
      },
    });
    await deleteAccount({ userId: id, userEmail: email });
  }
  await db.signup.deleteMany({});
  await db.throttleCounter.deleteMany({});
  await db.auditLog.deleteMany({ where: { organizationId: ORG } });
  await db.workspace.deleteMany({ where: { id: VAULT } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
  await db.organization.deleteMany({ where: { id: ORG } });
};

describe.skipIf(!url)(
  "the hourly clean-up of agent sign-ups (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = url;
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      // Seals the Test key. Built here: no key-shaped literal in the file.
      process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString(
        "base64",
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200 })),
      );
      ({ db } = await import("@onecli/db"));
      // The server does this at boot: the start seeds the new
      // organization's policy through the registry it fills.
      const { ensureEditionDefaults } = await import("../edition-defaults");
      ensureEditionDefaults();
      retention = await import("./agent-signup-retention-service");
      signups = await import("./agent-signup-service");
      ({ deleteAccount } = await import("./account-deletion-service"));
    });

    beforeEach(async () => {
      await clean();
      // A person's own organization, which no clean-up may touch.
      await db.organization.create({
        data: { id: ORG, name: ORG, slug: `${ORG}-slug` },
      });
      await db.user.create({
        data: {
          id: USER,
          email: `${USER}@example.com`,
          externalAuthId: `${USER}-auth`,
        },
      });
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId: USER,
          userEmail: `${USER}@example.com`,
          role: "owner",
        },
      });
      await db.workspace.create({
        data: { id: VAULT, name: VAULT, organizationId: ORG },
      });
    });

    afterAll(async () => {
      vi.unstubAllGlobals();
      if (db) {
        await clean();
        await db.$disconnect();
      }
    });

    it("deletes an unclaimed sign-up whose week is over, with its whole account", async () => {
      const now = new Date();
      const over = await start();
      const justOver = await start();
      const live = await start();
      await endsAt(over.id, new Date(now.getTime() - DAY));
      await endsAt(justOver.id, now);
      await endsAt(live.id, new Date(now.getTime() + MINUTE));

      const run = await retention.runSignupRetention(now);
      expect(run).toEqual({
        unclaimedEnded: 2,
        claimedSettled: 0,
        claimedDeleted: 0,
      });
      for (const signup of [over, justOver]) {
        expect(await rowOf(signup.id)).toBeNull();
        expect(await accountOf(signup)).toEqual(GONE);
      }
      // One minute left: untouched, account and row.
      expect((await rowOf(live.id))?.status).toBe("unclaimed");
      expect(await accountOf(live)).toEqual(THERE);
      // A second run finds nothing to do.
      expect(await retention.runSignupRetention(now)).toEqual({
        unclaimedEnded: 0,
        claimedSettled: 0,
        claimedDeleted: 0,
      });
    });

    it("deletes the account a claim left behind, and keeps the claimed row its 30 days", async () => {
      const now = new Date();
      const left = await start();
      const old = await start();
      // As a claim leaves them when its own delete of the account failed:
      // claimed, and still naming the unclaimed account.
      for (const [signup, claimedAt] of [
        [left, new Date(now.getTime() - HOUR)],
        [old, new Date(now.getTime() - 31 * DAY)],
      ] as const) {
        await db.signup.update({
          where: { id: signup.id },
          data: {
            status: "claimed",
            claimedAt,
            claimedByUserId: USER,
            claimedOrganizationId: ORG,
            claimedVaultId: VAULT,
            expiresAt: new Date(claimedAt.getTime() + 30 * DAY),
          },
        });
      }

      const run = await retention.runSignupRetention(now);
      expect(run).toEqual({
        unclaimedEnded: 0,
        claimedSettled: 2,
        claimedDeleted: 1,
      });
      for (const signup of [left, old]) {
        expect(await accountOf(signup)).toEqual(GONE);
      }
      // Inside its 30 days: the row stays, and names no account any more.
      expect(await rowOf(left.id)).toMatchObject({
        status: "claimed",
        organizationId: null,
        placeholderUserId: null,
        claimedVaultId: VAULT,
      });
      // Past them: the row is gone.
      expect(await rowOf(old.id)).toBeNull();
      // The person's organization, where both were claimed, is untouched.
      expect(await db.organization.count({ where: { id: ORG } })).toBe(1);
      expect(await db.workspace.count({ where: { id: VAULT } })).toBe(1);
    });

    it("never deletes an organization that is not an unclaimed account, whatever a row names", async () => {
      const now = new Date();
      // A row that names a person's own organization and the person.
      await db.signup.create({
        data: {
          id: `${P}wrong`,
          claimTokenHash: `${P}wrong-token`,
          codeHash: "x",
          deviceKeyId: `${P}wrong-key`,
          keyTokenId: `${P}wrong-key`,
          keySecretHash: "x",
          organizationId: ORG,
          placeholderUserId: USER,
          expiresAt: new Date(now.getTime() - DAY),
        },
      });
      // And one that names a real placeholder with an organization that
      // lost its mark.
      const unmarked = await start();
      await db.organization.update({
        where: { id: unmarked.organizationId },
        data: { unclaimedUntil: null },
      });
      await endsAt(unmarked.id, new Date(now.getTime() - DAY));

      const run = await retention.runSignupRetention(now);
      // Refused, and both rows kept as the record of it.
      expect(run.unclaimedEnded).toBe(0);
      expect(await rowOf(`${P}wrong`)).not.toBeNull();
      expect(await rowOf(unmarked.id)).not.toBeNull();
      expect(await db.organization.count({ where: { id: ORG } })).toBe(1);
      expect(await db.user.count({ where: { id: USER } })).toBe(1);
      expect(await db.workspace.count({ where: { id: VAULT } })).toBe(1);
      expect(await accountOf(unmarked)).toEqual(THERE);
    });

    it("leaves a sign-up it cannot clean for the next run, and does the rest", async () => {
      const now = new Date();
      const stuck = await start();
      const fine = await start();
      for (const signup of [stuck, fine]) {
        await endsAt(signup.id, new Date(now.getTime() - DAY));
      }
      // Its organization has a second member: its owner's account cannot
      // be deleted while they are there.
      await db.organizationMember.create({
        data: {
          organizationId: stuck.organizationId,
          userId: USER,
          userEmail: `${USER}@example.com`,
          role: "member",
        },
      });

      const run = await retention.runSignupRetention(now);
      expect(run.unclaimedEnded).toBe(1);
      expect(await rowOf(fine.id)).toBeNull();
      expect(await accountOf(fine)).toEqual(GONE);
      // Kept whole: the row still names the account for the next run.
      expect((await rowOf(stuck.id))?.organizationId).toBe(
        stuck.organizationId,
      );
      expect(await accountOf(stuck)).toEqual(THERE);

      // The member is gone: the next run finishes it.
      await db.organizationMember.deleteMany({
        where: { organizationId: stuck.organizationId, userId: USER },
      });
      expect((await retention.runSignupRetention(now)).unclaimedEnded).toBe(1);
      expect(await rowOf(stuck.id)).toBeNull();
      expect(await accountOf(stuck)).toEqual(GONE);
    });

    it("reads a batch at a time, and passes over a row it could not finish", async () => {
      const now = new Date();
      const made = [await start(), await start(), await start()];
      for (const signup of made) {
        await endsAt(signup.id, new Date(now.getTime() - DAY));
      }
      // The first by id cannot be finished: a batch of one must still
      // reach the other two, and end.
      const [first] = [...made].sort((a, b) => a.id.localeCompare(b.id));
      if (!first) throw new Error("no sign-up");
      await db.organizationMember.create({
        data: {
          organizationId: first.organizationId,
          userId: USER,
          userEmail: `${USER}@example.com`,
          role: "member",
        },
      });
      const run = await retention.runSignupRetention(now, 1);
      expect(run.unclaimedEnded).toBe(2);
      expect(await db.signup.count()).toBe(1);
      expect((await rowOf(first.id))?.status).toBe("unclaimed");
    });

    it("deletes the sign-up counters whose window is over, and no other", async () => {
      const now = new Date();
      const counter = (key: string, windowStart: Date) =>
        db.throttleCounter.create({
          data: { key, windowStart, count: 1 },
        });
      const twoHoursAgo = new Date(now.getTime() - 2 * HOUR);
      const twoDaysAgo = new Date(now.getTime() - 2 * DAY);
      await counter("signup-from:old", twoHoursAgo);
      await counter("signup-from:new", new Date(now.getTime() - 10 * MINUTE));
      // A mail's window is a day: two hours old is still counted.
      await counter("signup-mail-to:counted", twoHoursAgo);
      await counter("signup-mail-to:old", twoDaysAgo);
      await counter("signup-mail-from:old", twoDaysAgo);
      await counter("signup-code:old", twoHoursAgo);
      // Another feature's counter under the same table is not this job's.
      await counter("address:someone-else", twoDaysAgo);

      await retention.runSignupRetention(now);
      const left = await db.throttleCounter.findMany({
        select: { key: true },
        orderBy: { key: "asc" },
      });
      expect(left.map((row) => row.key)).toEqual([
        "address:someone-else",
        "signup-from:new",
        "signup-mail-to:counted",
      ]);
    });
  },
);
