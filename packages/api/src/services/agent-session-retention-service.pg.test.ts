import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof";

/**
 * The daily clean-up of agent sessions on REAL PostgreSQL. A session that
 * ended, or ran out, more than 30 days ago is deleted with its access rows.
 * One inside the 30 days, and a live one, stay. Another organization's rows
 * follow the same lines, each by its own dates.
 *
 * The job reads every organization, so `NOW` is years back: no other
 * suite's rows are that old, and none of them is touched or counted.
 */

const url = proofDatabaseUrl();
let db: typeof import("@onecli/db").db;
let retention: typeof import("./agent-session-retention-service");

const P = "sessionretention-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const USER = `${P}user`;
const V = `${P}v`;
const OV = `${P}ov`;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2019-06-15T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const MINUTE = 60 * 1000;

const orgOf = (vault: string) => (vault === V ? ORG : OTHER_ORG);

const clean = async () => {
  await db.auditLog.deleteMany({
    where: { organizationId: { in: [ORG, OTHER_ORG] } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: [ORG, OTHER_ORG] } },
  });
  await db.demoSandbox.deleteMany({ where: { id: { startsWith: P } } });
  await db.agentSession.deleteMany({ where: { id: { startsWith: P } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { in: [V, OV] } } });
  await db.user.deleteMany({ where: { id: USER } });
  await db.organization.deleteMany({ where: { id: { in: [ORG, OTHER_ORG] } } });
};

const session = (
  id: string,
  vault: string,
  dates: { endedAt?: Date; expiresAt?: Date; createdAt?: Date },
  startedByUserId: string | null = USER,
) =>
  db.agentSession.create({
    data: {
      id: `${P}${id}`,
      organizationId: orgOf(vault),
      vaultId: vault,
      name: id,
      tokenId: `${P}${id}-token`,
      secretHash: `${P}${id}-hash`,
      startedVia: "dashboard",
      startedByUserId,
      createdAt: dates.createdAt ?? ago(90),
      endedAt: dates.endedAt ?? null,
      expiresAt: dates.expiresAt ?? null,
    },
  });

const sessionIds = async () =>
  (
    await db.agentSession.findMany({
      where: { id: { startsWith: P } },
      select: { id: true },
      orderBy: { id: "asc" },
    })
  ).map((row) => row.id.slice(P.length));

describe.skipIf(!url)(
  "the daily clean-up of agent sessions (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = url;
      ({ db } = await import("@onecli/db"));
      retention = await import("./agent-session-retention-service");
    });

    beforeEach(async () => {
      await clean();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      await db.user.create({
        data: {
          id: USER,
          email: `${USER}@example.com`,
          externalAuthId: `${USER}-auth`,
        },
      });
      for (const [org, vault] of [
        [ORG, V],
        [OTHER_ORG, OV],
      ] as const) {
        await db.organization.create({
          data: { id: org, name: org, slug: `${org}-slug` },
        });
        await db.workspace.create({
          data: {
            id: vault,
            name: vault,
            slug: vault,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
    });

    afterAll(async () => {
      if (db) {
        await clean();
        await db.$disconnect();
      }
    });

    it("deletes a session that ended or ran out more than 30 days ago, and keeps the rest", async () => {
      // Each line from both sides, a minute apart.
      await session("ended-old", V, {
        endedAt: new Date(ago(30).getTime() - MINUTE),
      });
      await session("ended-new", V, {
        endedAt: new Date(ago(30).getTime() + MINUTE),
      });
      await session("ran-out-old", V, {
        expiresAt: new Date(ago(30).getTime() - MINUTE),
      });
      await session("ran-out-new", V, {
        expiresAt: new Date(ago(30).getTime() + MINUTE),
      });
      // Live: no end, and an end still to come.
      await session("live-open", V, {});
      await session("live-timed", V, {
        expiresAt: new Date(NOW.getTime() + DAY),
      });
      // The other organization, by its own dates.
      await session("other-old", OV, { endedAt: ago(45) });
      await session("other-new", OV, { endedAt: ago(2) });

      const run = await retention.runAgentSessionRetention(NOW);

      expect(run).toEqual({
        endedDeleted: 2,
        expiredDeleted: 1,
        starterlessEnded: 0,
      });
      expect(await sessionIds()).toEqual([
        "ended-new",
        "live-open",
        "live-timed",
        "other-new",
        "ran-out-new",
      ]);
    });

    it("takes what hangs on a deleted session with it, and only that", async () => {
      await session("gone", V, { endedAt: ago(31) });
      await session("stays", V, { endedAt: ago(1) });
      const secret = await db.secret.create({
        data: {
          id: `${P}key`,
          workspaceId: V,
          name: "key",
          type: "generic",
          encryptedValue: "sealed",
          hostPattern: "api.example.com",
        },
      });
      for (const id of ["gone", "stays"]) {
        await db.agentSessionAccess.create({
          data: {
            organizationId: ORG,
            sessionId: `${P}${id}`,
            secretId: secret.id,
          },
        });
      }
      await db.demoSandbox.create({
        data: {
          id: `${P}box`,
          organizationId: ORG,
          userId: USER,
          vaultId: V,
          agentSessionId: `${P}gone`,
          agentSessionName: "box",
          state: "ended",
          endsAt: ago(31),
        },
      });

      await retention.runAgentSessionRetention(NOW);

      expect(await sessionIds()).toEqual(["stays"]);
      expect(
        (
          await db.agentSessionAccess.findMany({
            where: { organizationId: ORG },
            select: { sessionId: true },
          })
        ).map((row) => row.sessionId),
      ).toEqual([`${P}stays`]);
      // The key the session could use is not the session's: it stays.
      expect(await db.secret.count({ where: { id: secret.id } })).toBe(1);
      // The sandbox row stays as a record, with no session to name.
      expect(
        await db.demoSandbox.findUnique({ where: { id: `${P}box` } }),
      ).toMatchObject({ agentSessionId: null });
    });

    it("works through more rows than one batch holds", async () => {
      await session("live", V, {});
      for (let i = 0; i < 5; i++) {
        await session(`old-${i}`, V, { endedAt: ago(40 + i) });
        await session(`out-${i}`, OV, { expiresAt: ago(40 + i) });
      }

      const run = await retention.runAgentSessionRetention(NOW, 2);

      expect(run).toEqual({
        endedDeleted: 5,
        expiredDeleted: 5,
        starterlessEnded: 0,
      });
      expect(await sessionIds()).toEqual(["live"]);
    });

    it("ends a session that is not over and has no starter, with an audit row, and no other", async () => {
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId: USER,
          userEmail: `${USER}@example.com`,
          role: "owner",
        },
      });
      await session("orphan-open", V, {}, null);
      await session(
        "orphan-timed",
        V,
        { expiresAt: new Date(NOW.getTime() + DAY) },
        null,
      );
      // Not these: one with its starter, one run out, and one made after
      // this run's time.
      await session("has-starter", V, {});
      await session("orphan-ran-out", V, { expiresAt: ago(1) }, null);
      await session(
        "orphan-later",
        V,
        { createdAt: new Date(NOW.getTime() + DAY) },
        null,
      );
      // An organization with no member: its row names no person, so it is
      // written all the same.
      await session("orphan-no-member", OV, {}, null);

      const run = await retention.runAgentSessionRetention(NOW, 1);

      expect(run).toEqual({
        endedDeleted: 0,
        expiredDeleted: 0,
        starterlessEnded: 3,
      });
      const ended = await db.agentSession.findMany({
        where: { id: { startsWith: P }, endedAt: { not: null } },
        select: { id: true, endedAt: true, endedByUserId: true },
        orderBy: { id: "asc" },
      });
      expect(ended).toEqual([
        { id: `${P}orphan-no-member`, endedAt: NOW, endedByUserId: null },
        { id: `${P}orphan-open`, endedAt: NOW, endedByUserId: null },
        { id: `${P}orphan-timed`, endedAt: NOW, endedByUserId: null },
      ]);
      const audit = await db.auditLog.findMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
        select: {
          actorKind: true,
          systemActor: true,
          userId: true,
          userEmail: true,
          metadata: true,
        },
      });
      expect(audit).toHaveLength(3);
      for (const row of audit) {
        expect(row).toMatchObject({
          actorKind: "system",
          systemActor: retention.RETENTION_SYSTEM_ACTOR,
          userId: null,
          userEmail: null,
          metadata: { by: "retention", reason: "starter_gone" },
        });
      }
      // A second run has nothing left it can end.
      expect(
        (await retention.runAgentSessionRetention(NOW)).starterlessEnded,
      ).toBe(0);
    });

    it("leaves a session an identity started: it names no person and has a starter", async () => {
      const identity = await db.identity.create({
        data: { organizationId: ORG, vaultId: V, name: "ci-runner" },
        select: { id: true },
      });
      const started = await session("by-identity", V, {}, null);
      await db.agentSession.update({
        where: { id: started.id },
        data: { startedVia: "identity", startedByIdentityId: identity.id },
      });
      // The control: one beside it with no starter at all is ended.
      await session("orphan", V, {}, null);

      const run = await retention.runAgentSessionRetention(NOW, 1);

      expect(run.starterlessEnded).toBe(1);
      expect(
        await db.agentSession.findMany({
          where: { id: { startsWith: P } },
          select: { id: true, endedAt: true },
          orderBy: { id: "asc" },
        }),
      ).toEqual([
        { id: `${P}by-identity`, endedAt: null },
        { id: `${P}orphan`, endedAt: NOW },
      ]);
    });

    it("a second run finds nothing left to do", async () => {
      await session("old", V, { endedAt: ago(31) });
      await session("live", V, {});

      await retention.runAgentSessionRetention(NOW);
      const again = await retention.runAgentSessionRetention(NOW);

      expect(again).toEqual({
        endedDeleted: 0,
        expiredDeleted: 0,
        starterlessEnded: 0,
      });
    });
  },
);
