import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof.js";
import type { SessionUser } from "../providers/types";
import type { IdentityDecision } from "./user-identity-service";

/**
 * A session's user row re-pointed to another sign-in identity on real
 * PostgreSQL, with the real identity guard (`resolveIdentityConflict`).
 *
 * Two sign-ins of one person can re-point the row at once: after a profile
 * merge, the newest sign-in and a token minted before it. The re-point
 * locks the row, so the later one decides on what the earlier one wrote,
 * and the guard's audit row commits with the write or not at all, which is
 * what the stale-token check reads next. The lock takes the row only while
 * it still has the session's email.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let service: typeof import("./user-identity-service");
let guard: typeof import("../lib/identity-conflict");

const P = "relinkproof-";
const USER = `${P}user`;
const EMAIL = `${P}person@example.com`;
/** Another person's row, which holds an identity of its own. */
const OTHER = `${P}other`;

/** A sign-in that proved the email (an email code), at `authenticatedAt`. */
const signIn = (id: string, authenticatedAt: Date | null): SessionUser => ({
  id,
  email: EMAIL,
  emailVerified: true,
  federatedProvider: null,
  authenticatedAt,
});

const identityNow = async () =>
  (
    await db.user.findUniqueOrThrow({
      where: { id: USER },
      select: { externalAuthId: true },
    })
  ).externalAuthId;

const authRows = () =>
  db.auditLog.findMany({ where: { userId: USER, resource: "auth" } });

const cleanup = async () => {
  await db.auditLog.deleteMany({ where: { userId: USER } });
  await db.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
};

describe.skipIf(!PROOF_URL)(
  "re-pointing a session's user row (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
      service = await import("./user-identity-service");
      guard = await import("../lib/identity-conflict");
    });

    beforeEach(async () => {
      await cleanup();
      await db.user.create({
        data: { id: USER, email: EMAIL, externalAuthId: "first-sub" },
      });
    });

    afterAll(async () => {
      if (PROOF_URL) await cleanup();
    });

    it("two re-points take turns: the second decides on what the first wrote", async () => {
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => (enter = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const decidedOn: string[] = [];

      const first = service.syncSessionUserRow(
        signIn("second-sub", null),
        () =>
          async (existing): Promise<IdentityDecision> => {
            decidedOn.push(existing.externalAuthId);
            enter();
            await released;
            return "link";
          },
      );
      await entered;
      // Read before the first commits: it still sees "first-sub".
      const second = service.syncSessionUserRow(
        signIn("third-sub", null),
        () => (existing) => {
          decidedOn.push(existing.externalAuthId);
          return "reject";
        },
      );
      // The second waits on the lock: it has decided nothing yet.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(decidedOn).toEqual(["first-sub"]);

      release();
      await expect(first).resolves.toMatchObject({
        user: { id: USER },
        firstSignIn: false,
        madeRow: false,
      });
      await expect(second).resolves.toBe("conflict");
      expect(decidedOn).toEqual(["first-sub", "second-sub"]);
      expect(await identityNow()).toBe("second-sub");
    });

    it("a row renamed after it was read is not taken", async () => {
      const renamed = `${P}renamed@example.com`;
      let decidedOnRow = false;
      await expect(
        service.syncSessionUserRow(signIn("second-sub", null), async () => {
          // Between this sync's read and its lock: a directory renames the
          // person, so the row no longer has the session's email.
          await db.user.update({
            where: { id: USER },
            data: { email: renamed },
          });
          return () => {
            decidedOnRow = true;
            return "link";
          };
        }),
      ).resolves.toBe("conflict");
      expect(decidedOnRow).toBe(false);
      expect(
        await db.user.findUniqueOrThrow({
          where: { id: USER },
          select: { email: true, externalAuthId: true },
        }),
      ).toEqual({ email: renamed, externalAuthId: "first-sub" });
    });

    it("a re-point whose write fails takes the guard's audit row with it", async () => {
      // The identity is another row's, so the write meets it and fails
      // after the guard linked and audited.
      await db.user.create({
        data: {
          id: OTHER,
          email: `${P}other@example.com`,
          externalAuthId: "second-sub",
        },
      });
      await expect(
        service.syncSessionUserRow(
          signIn("second-sub", null),
          guard.resolveIdentityConflict,
        ),
      ).rejects.toMatchObject({ code: "P2002" });
      expect(await authRows()).toEqual([]);
      expect(await identityNow()).toBe("first-sub");
    });

    it("a token minted before the re-point cannot point the row back", async () => {
      const before = new Date(Date.now() - 60_000);
      await expect(
        service.syncSessionUserRow(
          signIn("second-sub", new Date()),
          guard.resolveIdentityConflict,
        ),
      ).resolves.toMatchObject({ user: { id: USER } });

      await expect(
        service.syncSessionUserRow(
          signIn("first-sub", before),
          guard.resolveIdentityConflict,
        ),
      ).resolves.toBe("conflict");
      expect(await identityNow()).toBe("second-sub");
      // The link and the refusal, each committed with its decision.
      expect((await authRows()).map((row) => row.status).sort()).toEqual([
        "failure",
        "success",
      ]);
    });
  },
);
