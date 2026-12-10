import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof.js";
import { useOwnPool } from "../testing/pg-own-pool.js";

/**
 * Approving an agent session request on a pool of ONE connection. The approval's
 * transaction holds that connection, so every check it makes must run
 * before the transaction opens or on the transaction itself. A check on the
 * shared client inside it waits for a second connection that never comes.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "asreq-pool-";
const ORG = `${P}org`;
const USER = `${P}user`;
const VAULT = `${P}vault`;

type Db = typeof import("@onecli/db").db;
let db: Db;
let release: (() => Promise<void>) | undefined;
let requests: typeof import("./agent-session-request-service.js");

const clean = async () => {
  await db.agentSessionRequest.deleteMany({});
  await db.agentSessionRequestThrottle.deleteMany({});
  await db.auditLog.deleteMany({ where: { organizationId: ORG } });
  await db.agentSession.deleteMany({ where: { organizationId: ORG } });
  await db.accessProfile.deleteMany({ where: { organizationId: ORG } });
  await db.workspace.deleteMany({ where: { id: VAULT } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
  await db.organization.deleteMany({ where: { id: ORG } });
};

describe.skipIf(!PROOF_URL)(
  "approveSessionRequest on a one-connection pool",
  () => {
    beforeAll(async () => {
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      ({ db, release } = await useOwnPool(PROOF_URL ?? "", 1));
      requests = await import("./agent-session-request-service.js");
    });

    beforeEach(async () => {
      await clean();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service.js");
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
        data: {
          id: VAULT,
          name: VAULT,
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
    });

    afterAll(async () => {
      if (db) await clean();
      await release?.();
    });

    it("approves without a second connection", async () => {
      const started = await requests.startSessionRequest({
        name: "scout",
        runtime: "linux",
        address: "203.0.113.7",
      });
      if (started.kind !== "started") throw new Error("not started");
      const person = {
        userId: USER,
        userEmail: `${USER}@example.com`,
        organizationId: ORG,
      };
      const result = await requests.approveSessionRequest(
        person,
        started.request.id,
        started.request.userCode,
        { vaultId: VAULT, services: "all" },
      );
      expect(result.kind).toBe("ok");
      const row = await db.agentSessionRequest.findUnique({
        where: { id: started.request.id },
        select: { status: true, vaultId: true },
      });
      expect(row).toEqual({ status: "approved", vaultId: VAULT });
    }, 30_000);
  },
);
