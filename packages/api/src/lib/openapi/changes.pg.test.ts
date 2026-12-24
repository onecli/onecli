// No edition pin: it runs in both CI lanes. A stand-in access check with
// teams (an admin or owner uses every vault, a member the ones shared with
// them) keeps one law in both. The build's own check is private, with its
// own suite.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `GET /v2/changes` on REAL PostgreSQL, through the app and the real
 * driver: a `NOTIFY` on the gateway's channel reaches an open stream, and
 * only as far as its reader may see.
 *
 * A signal is sent here the way the gateway sends it, as text on the
 * channel. So every fence is proved against a signal that exists: one for
 * another organization's vault, one that names that vault under this
 * organization, and one for a vault of this organization the reader cannot
 * use.
 *
 *   POLICY_PROOF_DATABASE_URL=postgresql://... pnpm --filter @onecli/api test
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2chg-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const OWNER = `${P}owner`;
const MEMBER = `${P}member`;
const OTHER = `${P}other`;
const USERS = [OWNER, MEMBER, OTHER];
/** Shared with the member. */
const V1 = `${P}v1`;
/** Of the member's organization, and not shared with them. */
const V2 = `${P}v2`;
/** The other organization's. */
const OV = `${P}ov`;
const VAULTS = [V1, V2, OV];

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let closeListener: (() => Promise<void>) | undefined;
let CHANGE_CHANNEL: string;
const listenerName = `changes-proof-${randomUUID()}`;

interface Notice {
  event: string;
  data: unknown;
}

interface Stream {
  /** The next event. Keep-alive lines are passed over. */
  next(): Promise<Notice>;
  close(): Promise<void>;
}

let opened: Stream[] = [];

const request = (user: string | null, org = ORG) =>
  app.request("/v2/changes", {
    headers: {
      ...(user === null ? {} : { authorization: `Bearer s-${user}` }),
      "x-organization-id": org,
    },
  });

const open = async (user: string, org = ORG): Promise<Stream> => {
  const res = await request(user, org);
  if (res.status !== 200 || !res.body)
    throw new Error(`no stream for ${user}: ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let unread = "";
  const stream: Stream = {
    next: async () => {
      for (;;) {
        const end = unread.indexOf("\n\n");
        if (end >= 0) {
          const block = unread.slice(0, end);
          unread = unread.slice(end + 2);
          if (block.startsWith(":")) continue;
          const event = /^event: (.*)$/m.exec(block)?.[1] ?? "";
          const data: unknown = JSON.parse(
            /^data: (.*)$/m.exec(block)?.[1] ?? "null",
          );
          return { event, data };
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("the stream ended");
        unread += decoder.decode(value, { stream: true });
      }
    },
    close: () => reader.cancel(),
  };
  opened.push(stream);
  return stream;
};

/** A stream past its first event, which is always a resync. */
const openAndStart = async (user: string, org = ORG): Promise<Stream> => {
  const stream = await open(user, org);
  expect(await stream.next()).toEqual({ event: "resync", data: {} });
  return stream;
};

/** Sends a signal as the gateway does: one `NOTIFY` on its channel. */
const signal = async (org: string, vault: string) => {
  const message = JSON.stringify({ v: 1, org, vault });
  await db.$executeRaw`SELECT pg_notify(${CHANGE_CHANNEL}, ${message})`;
};

/** Whether the stream stays silent for this long. */
const silentFor = (stream: Stream, ms: number): Promise<boolean> =>
  Promise.race([
    stream.next().then(() => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(true), ms)),
  ]);

const vaultIdsOf = ({ data }: Notice): string[] => {
  const ids =
    typeof data === "object" && data !== null && "vaultIds" in data
      ? data.vaultIds
      : null;
  if (!Array.isArray(ids)) throw new Error("the event names no vaults");
  return ids.map(String).sort();
};

// A notice waits out its stream's interval, so every test here takes a few
// seconds of real time: more than the default allows on a slow runner.
describe.skipIf(!PROOF_URL)(
  "GET /v2/changes (real PostgreSQL)",
  { timeout: 20_000 },
  () => {
    const clean = async () => {
      // Deleting a vault deletes its sharing rows with it.
      await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
      await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
      await db.auditLog.deleteMany({ where: { userId: { in: USERS } } });
      await db.organizationMember.deleteMany({
        where: { organizationId: { in: [ORG, OTHER_ORG] } },
      });
      await db.user.deleteMany({ where: { id: { in: USERS } } });
      await db.organization.deleteMany({
        where: { id: { in: [ORG, OTHER_ORG] } },
      });
    };

    const seed = async () => {
      await clean();
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      const { shareVaults } =
        await import("../../testing/membership-access-check.js");
      for (const org of [ORG, OTHER_ORG]) {
        await db.organization.create({
          data: { id: org, name: org, slug: `${org}-slug` },
        });
      }
      for (const [user, org, role] of [
        [OWNER, ORG, "owner"],
        [MEMBER, ORG, "member"],
        [OTHER, OTHER_ORG, "owner"],
      ] as const) {
        await db.user.create({
          data: {
            id: user,
            email: `${user}@example.com`,
            externalAuthId: `${user}-auth`,
          },
        });
        await db.organizationMember.create({
          data: {
            organizationId: org,
            userId: user,
            userEmail: `${user}@example.com`,
            role,
          },
        });
      }
      for (const [id, org] of [
        [V1, ORG],
        [V2, ORG],
        [OV, OTHER_ORG],
      ] as const) {
        await db.workspace.create({
          data: {
            id,
            name: id,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
      await shareVaults([{ workspaceId: V1, userId: MEMBER, role: "member" }]);
    };

    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.CREDENTIAL_PEPPER_SECRET = randomUUID();
      // A test value, in parts so the file holds no key-shaped literal.
      process.env.OAUTH_STATE_SECRET = [
        "pg-proof-cursor-secret",
        "0123456789",
      ].join("-");
      ({ db } = await import("@onecli/db"));
      ({ CHANGE_CHANNEL } = await import("../change-listener.js"));
      const { ownChangeListener } =
        await import("../../testing/own-change-listener.js");
      closeListener = await ownChangeListener(
        (config) =>
          new pg.Client({ ...config, application_name: listenerName }),
      );
      const { createApiApp } = await import("../../app.js");
      const { initSessionEnforcer } =
        await import("../../providers/session-enforcer.js");
      const { membershipAccessCheck } =
        await import("../../testing/membership-access-check.js");
      initSessionEnforcer(async () => null);
      app = createApiApp(
        {
          getSession: async (request) => {
            const user = (request.headers.get("authorization") ?? "").replace(
              "Bearer s-",
              "",
            );
            return USERS.includes(user)
              ? { id: `${user}-auth`, email: `${user}@example.com` }
              : null;
          },
        },
        { hooks: { accessCheck: membershipAccessCheck } },
      );

      // The first stream starts the listener. Its second resync says the
      // listener is listening: from here on a signal sent is a signal heard.
      await seed();
      const first = await openAndStart(OWNER);
      expect(await first.next()).toEqual({ event: "resync", data: {} });
      await first.close();
    });

    beforeEach(seed);

    afterEach(async () => {
      for (const stream of opened) await stream.close();
      opened = [];
    });

    afterAll(async () => {
      await closeListener?.();
      if (db) await clean();
      await db?.$disconnect();
    });

    it("a signal on the gateway's channel reaches an open stream, naming its vault", async () => {
      const stream = await openAndStart(OWNER);
      await signal(ORG, V1);
      const notice = await stream.next();
      expect(notice.event).toBe("activity");
      expect(vaultIdsOf(notice)).toEqual([V1]);
    });

    it("an owner hears of every vault of their organization, and of no other organization's", async () => {
      const stream = await openAndStart(OWNER);
      await signal(OTHER_ORG, OV);
      // The other organization's vault, named under this organization.
      await signal(ORG, OV);
      await signal(ORG, V2);
      await signal(ORG, V1);
      expect(vaultIdsOf(await stream.next())).toEqual([V1, V2]);
    });

    it("a member hears only of the vaults shared with them", async () => {
      const stream = await openAndStart(MEMBER);
      await signal(ORG, V2);
      await signal(ORG, OV);
      await signal(OTHER_ORG, OV);
      await signal(ORG, V1);
      expect(vaultIdsOf(await stream.next())).toEqual([V1]);
    });

    it("a member with nothing of theirs in a burst hears nothing, while the owner beside them does", async () => {
      const [member, owner] = [
        await openAndStart(MEMBER),
        await openAndStart(OWNER),
      ];
      await signal(ORG, V2);
      // The owner's notice shows the burst went out: the member got none.
      expect(vaultIdsOf(await owner.next())).toEqual([V2]);
      expect(await silentFor(member, 300)).toBe(true);
    });

    it("another organization's person hears nothing of this one, on their own stream", async () => {
      const stream = await openAndStart(OTHER, OTHER_ORG);
      await signal(ORG, V1);
      await signal(OTHER_ORG, V1);
      await signal(OTHER_ORG, OV);
      expect(vaultIdsOf(await stream.next())).toEqual([OV]);
    });

    it("a person who lost their place hears nothing more on a stream already open", async () => {
      const [member, owner] = [
        await openAndStart(MEMBER),
        await openAndStart(OWNER),
      ];
      await db.organizationMember.updateMany({
        where: { organizationId: ORG, userId: MEMBER },
        data: { status: "suspended" },
      });
      // The vault that was shared with them a moment ago.
      await signal(ORG, V1);
      expect(vaultIdsOf(await owner.next())).toEqual([V1]);
      expect(await silentFor(member, 300)).toBe(true);
    });

    it("refuses even a valid managing key", async () => {
      const made = await app.request("/v2/keys", {
        method: "POST",
        headers: {
          authorization: `Bearer s-${OWNER}`,
          "x-organization-id": ORG,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "changes" }),
      });
      expect(made.status).toBe(201);
      const body: unknown = await made.json();
      if (
        !body ||
        typeof body !== "object" ||
        !("key" in body) ||
        typeof body.key !== "string"
      )
        throw new Error("missing key");
      const res = await app.request("/v2/changes", {
        headers: { authorization: `Bearer ${body.key}` },
      });
      expect(res.status).toBe(403);
    });

    it("is refused without a sign-in, and for an organization the person is not in", async () => {
      const anonymous = await request(null);
      expect(anonymous.status).toBe(401);
      expect(await anonymous.text()).not.toContain(V1);

      // The same answer as no sign-in at all: nothing says the
      // organization is there.
      const stranger = await request(OTHER, ORG);
      expect(stranger.status).toBe(401);
      expect(await stranger.text()).not.toContain(V1);
    });

    it("when its connection is cut the listener listens again, and every open stream is told to resync", async () => {
      const stream = await openAndStart(OWNER);
      const cut = await db.$queryRaw<{ cut: boolean }[]>`
      SELECT pg_terminate_backend(pid) AS cut
      FROM pg_stat_activity
      WHERE application_name = ${listenerName}
        AND datname = current_database()`;
      expect(cut).toEqual([{ cut: true }]);

      expect(await stream.next()).toEqual({ event: "resync", data: {} });
      // And it hears again: a signal sent now arrives.
      await signal(ORG, V1);
      expect(vaultIdsOf(await stream.next())).toEqual([V1]);
    });
  },
);
