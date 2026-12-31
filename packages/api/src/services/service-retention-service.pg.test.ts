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
import { whileRefusingAuditRows } from "../testing/pg-refuse-audit-rows";

/**
 * The daily destroy on REAL PostgreSQL: a vault
 * service deleted more than 30 days ago is destroyed with its versions and
 * permission rules, audited DESTROY by the system actor `retention` with
 * its id and name. A fresh deletion, a live service and another table's rows
 * are kept. Two runs at once destroy and audit each service once.
 */

const cache = vi.hoisted(() => ({ flush: vi.fn() }));
vi.mock("../lib/gateway-invalidate", () => ({
  flushGatewayCache: cache.flush,
}));

const url = proofDatabaseUrl();
let db: typeof import("@onecli/db").db;
let retention: typeof import("./service-retention-service");

const P = "retention-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const OWNER = `${P}owner`;
const OTHER_OWNER = `${P}owner-2`;
const V = `${P}v`;
const OV = `${P}ov`;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-27T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

const clean = async () => {
  await db.auditLog.deleteMany({
    where: { organizationId: { in: [ORG, OTHER_ORG] } },
  });
  await db.policyRuleV2.deleteMany({
    where: { workspaceId: { in: [V, OV] } },
  });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { in: [V, OV] } } });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: [ORG, OTHER_ORG] } },
  });
  await db.user.deleteMany({ where: { id: { in: [OWNER, OTHER_OWNER] } } });
  await db.organization.deleteMany({ where: { id: { in: [ORG, OTHER_ORG] } } });
};

const key = (id: string, vault: string, deletedAt: Date | null) =>
  db.secret.create({
    data: {
      id: `${P}${id}`,
      workspaceId: vault,
      name: id,
      type: "generic",
      encryptedValue: "sealed",
      hostPattern: "api.example.com",
      deletedAt,
      versions: {
        create: [
          {
            organizationId: vault === V ? ORG : OTHER_ORG,
            version: 1,
            encryptedValue: "v1",
            config: {},
          },
        ],
      },
    },
  });

const app = (id: string, vault: string, deletedAt: Date | null) =>
  db.appConnection.create({
    data: {
      id: `${P}${id}`,
      workspaceId: vault,
      provider: "github",
      label: id,
      credentials: "sealed",
      deletedAt,
    },
  });

/** A published permission rule on V naming the key, as /v2 writes it. */
const permissionFor = async (secretId: string) => {
  const { writeServicePermissionsInTx, withVaultPolicyTx } =
    await import("./permission-service");
  await withVaultPolicyTx(V, OWNER, (tx) =>
    writeServicePermissionsInTx(
      tx,
      ORG,
      V,
      { table: "secret", id: secretId },
      { service: "allow", tools: [] },
      OWNER,
    ),
  );
};

const rulesNaming = (secretId: string) =>
  db.policyRuleV2.count({
    where: { workspaceId: V, targets: { some: { secretId } } },
  });

/**
 * V's permission rules in the draft and in the live generation. Counted as
 * rows, not by target: a destroy cascades the targets, so a rule left
 * behind would have none and a count by target would miss it.
 */
const permissionRows = async () => {
  const live = await db.policyRuleV2.aggregate({
    where: { workspaceId: V, status: "published" },
    _max: { generation: true },
  });
  const count = (status: string, generation?: number) =>
    db.policyRuleV2.count({
      where: { workspaceId: V, source: "permission", status, generation },
    });
  return {
    draft: await count("draft"),
    live: await count("published", live._max.generation ?? -1),
  };
};

describe.skipIf(!url)(
  "the daily destroy of deleted services (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = url;
      ({ db } = await import("@onecli/db"));
      retention = await import("./service-retention-service");
    });

    beforeEach(async () => {
      cache.flush.mockClear();
      await clean();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      for (const [org, owner, vault] of [
        [ORG, OWNER, V],
        [OTHER_ORG, OTHER_OWNER, OV],
      ] as const) {
        await db.organization.create({
          data: { id: org, name: org, slug: `${org}-slug` },
        });
        await db.user.create({
          data: {
            id: owner,
            email: `${owner}@example.com`,
            externalAuthId: `${owner}-auth`,
          },
        });
        await db.organizationMember.create({
          data: {
            organizationId: org,
            userId: owner,
            userEmail: `${owner}@example.com`,
            role: "owner",
          },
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

    it("destroys what was deleted over 30 days ago, with versions and rules, audited by retention", async () => {
      await key("old-key", V, ago(31));
      await permissionFor(`${P}old-key`);
      await app("old-app", V, ago(45));
      await key("fresh-key", V, ago(29));
      await key("live-key", V, null);
      await key("other-old", OV, ago(40));
      expect(await rulesNaming(`${P}old-key`)).toBeGreaterThan(0);
      expect(await permissionRows()).toEqual({ draft: 1, live: 1 });

      const run = await retention.destroyExpiredServices(NOW);

      expect(run).toEqual({ destroyed: 3, failed: 0 });
      const left = (
        await db.secret.findMany({ where: { id: { startsWith: P } } })
      )
        .map((s) => s.id)
        .sort();
      expect(left).toEqual([`${P}fresh-key`, `${P}live-key`]);
      expect(
        await db.appConnection.count({ where: { id: `${P}old-app` } }),
      ).toBe(0);
      // Versions cascade, and no rule row names it, draft or published.
      expect(
        await db.serviceVersion.count({ where: { secretId: `${P}old-key` } }),
      ).toBe(0);
      expect(await rulesNaming(`${P}old-key`)).toBe(0);
      // No permission rule row is left, in the draft or what the gateway reads.
      expect(await permissionRows()).toEqual({ draft: 0, live: 0 });

      const rows = await db.auditLog.findMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] }, action: "destroy" },
        orderBy: { workspaceId: "asc" },
      });
      expect(
        rows
          .map((r) => [
            r.organizationId,
            r.workspaceId,
            r.resource,
            r.actorKind,
            r.systemActor,
            r.userId,
            r.metadata,
          ])
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ).toEqual(
        [
          [
            OTHER_ORG,
            OV,
            "secret",
            "system",
            "retention",
            null,
            { serviceId: `${P}other-old`, vaultId: OV, name: "other-old" },
          ],
          [
            ORG,
            V,
            "app-connection",
            "system",
            "retention",
            null,
            { serviceId: `${P}old-app`, vaultId: V, name: "old-app" },
          ],
          [
            ORG,
            V,
            "secret",
            "system",
            "retention",
            null,
            { serviceId: `${P}old-key`, vaultId: V, name: "old-key" },
          ],
        ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      );
      // The gateway is flushed for each vault that lost a service.
      expect(cache.flush).toHaveBeenCalledWith({ workspaceId: V });
      expect(cache.flush).toHaveBeenCalledWith({ workspaceId: OV });
    });

    it("two runs at once destroy and audit each service once", async () => {
      for (let n = 0; n < 6; n++) await key(`race-${n}`, V, ago(31 + n));

      const [a, b] = await Promise.all([
        retention.destroyExpiredServices(NOW),
        retention.destroyExpiredServices(NOW),
      ]);

      expect(a.destroyed + b.destroyed).toBe(6);
      expect(a.failed + b.failed).toBe(0);
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, action: "destroy" },
        }),
      ).toBe(6);
    });

    it("a service restored after the job read it is kept, and nothing is audited", async () => {
      const row = await key("restored", V, ago(31));
      // Restored between the job's read and its write.
      await db.secret.update({
        where: { id: row.id },
        data: { deletedAt: null },
      });
      const done = await retention.destroyDeletedService(
        {
          table: "secret",
          id: row.id,
          vaultId: V,
          organizationId: ORG,
          name: "restored",
        },
        { kind: "retention" },
        ago(30),
      );
      expect(done).toBe(false);
      expect(await db.secret.count({ where: { id: row.id } })).toBe(1);
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, action: "destroy" },
        }),
      ).toBe(0);
    });

    it("a service restored and deleted again after the job read it is kept: the cutoff is checked in the write", async () => {
      const row = await key("redeleted", V, ago(31));
      // The job read it as expired; a person restored it and deleted it again.
      await db.secret.update({
        where: { id: row.id },
        data: { deletedAt: NOW },
      });
      const done = await retention.destroyDeletedService(
        {
          table: "secret",
          id: row.id,
          vaultId: V,
          organizationId: ORG,
          name: "redeleted",
        },
        { kind: "retention" },
        ago(30),
      );
      expect(done).toBe(false);
      expect(await db.secret.count({ where: { id: row.id } })).toBe(1);
    });

    it("with no active owner the service is destroyed all the same, and its row names no person", async () => {
      await key("ownerless", OV, ago(40));
      await db.organizationMember.updateMany({
        where: { organizationId: OTHER_ORG },
        data: { status: "suspended" },
      });

      expect(await retention.destroyExpiredServices(NOW)).toEqual({
        destroyed: 1,
        failed: 0,
      });
      expect(
        await db.auditLog.findMany({
          where: { organizationId: OTHER_ORG, action: "destroy" },
          select: { actorKind: true, userId: true, userEmail: true },
        }),
      ).toEqual([{ actorKind: "system", userId: null, userEmail: null }]);
    });

    it("when its audit row cannot be written the service is kept for the next run, and the run goes on", async () => {
      await key("orphan", OV, ago(40));
      await key("kept-going", V, ago(40));

      const run = await whileRefusingAuditRows(
        db,
        "retention_refuse_audit",
        `NEW.vault_id = '${OV}'`,
        () => retention.destroyExpiredServices(NOW),
      );

      expect(run).toEqual({ destroyed: 1, failed: 1 });
      expect(await db.secret.count({ where: { id: `${P}orphan` } })).toBe(1);
      expect(await db.secret.count({ where: { id: `${P}kept-going` } })).toBe(
        0,
      );
    });
    it("more than one page, with a key and an app that fail: every other service goes, and the run ends", async () => {
      // 201 keys is one more than a page (200). The two that fail sort
      // first in their tables, so the run must step past each and go on.
      await key("000-orphan-key", OV, ago(40));
      await app("000-orphan-app", OV, ago(40));
      await db.secret.createMany({
        data: Array.from({ length: 201 }, (_, i) => ({
          id: `${P}page-${String(i).padStart(3, "0")}`,
          workspaceId: V,
          name: `page-${i}`,
          type: "generic",
          encryptedValue: "sealed",
          hostPattern: "api.example.com",
          deletedAt: ago(40),
        })),
      });
      await app("old-app", V, ago(40));

      const run = await whileRefusingAuditRows(
        db,
        "retention_refuse_audit",
        `NEW.vault_id = '${OV}'`,
        () => retention.destroyExpiredServices(NOW),
      );

      expect(run).toEqual({ destroyed: 202, failed: 2 });
      expect(await db.secret.count({ where: { workspaceId: V } })).toBe(0);
      expect(await db.appConnection.count({ where: { workspaceId: V } })).toBe(
        0,
      );
      expect(await db.secret.count({ where: { workspaceId: OV } })).toBe(1);
      expect(await db.appConnection.count({ where: { workspaceId: OV } })).toBe(
        1,
      );
    }, 120_000);
  },
);

describe("the daily timer", () => {
  it("runs a minute after boot, then every 24 hours, and stops", async () => {
    vi.resetModules();
    // Each run starts by reading the expired keys: count those reads.
    const reads = vi.fn(async () => []);
    vi.doMock("@onecli/db", () => ({
      db: {
        secret: { findMany: reads },
        appConnection: { findMany: async () => [] },
      },
    }));
    const mod = await import("./service-retention-service");
    vi.useFakeTimers();
    try {
      const stop = mod.startServiceRetention();
      expect(reads).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reads).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(DAY);
      expect(reads).toHaveBeenCalledTimes(2);
      stop();
      await vi.advanceTimersByTimeAsync(DAY * 2);
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.doUnmock("@onecli/db");
      vi.resetModules();
    }
  });
});
