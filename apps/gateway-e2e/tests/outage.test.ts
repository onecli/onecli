import { PrismaClient } from "@prisma/client";
import { describe, expect } from "vitest";

import { connectThroughProxy, throughProxy } from "../src/proxy.js";
import { throughMitm } from "../src/mitm.js";
import { scenario, type Cx } from "../src/scenario.js";
import { websocketUpgrade } from "../src/websocket.js";

/**
 * When the gateway cannot decide, it refuses, and when it cannot produce a
 * credential, it says so.
 *
 * The database outage is THIS test's own database taken offline (connections
 * refused, live ones ended), never the shared server stopped: every file runs
 * in parallel against the same Postgres, so stopping it would fail them all.
 * To the gateway the two look the same, its pool can no longer reach its
 * database.
 */

const GOOD = "sk-e2e-outage-good";
const BROKEN = "sk-e2e-outage-broken";

/** A ciphertext in the stored 3-part shape that no key decrypts. */
const CORRUPT = "AAAA:BBBB:CCCC";

/** Make the `index`th seeded secret's stored value unreadable. */
const corrupt = (cx: Cx, index: number) =>
  cx.db.prisma.secret.update({
    where: { id: `${cx.ids.workspace}-sec-${String(index)}` },
    data: { encryptedValue: CORRUPT },
  });

/** One granted secret on the stub's host, injected as `x-broken-key`. */
const brokenSecretWorld = {
  grantAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-broken-key", value: BROKEN },
  ],
} as const;

/** Refuse new connections to this test's database and end the live ones.
 *  Run from the admin database: Postgres refuses to disallow connections to
 *  the database a session is connected to. */
const takeDatabaseOffline = async (cx: Cx): Promise<void> => {
  await cx.db.prisma.$disconnect();
  const admin = new PrismaClient({
    datasourceUrl: cx.config.adminDatabaseUrl,
  });
  try {
    await admin.$executeRawUnsafe(
      `ALTER DATABASE "${cx.db.name}" WITH ALLOW_CONNECTIONS false`,
    );
    await admin.$executeRawUnsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = '${cx.db.name}'`,
    );
  } finally {
    await admin.$disconnect();
  }
};

/** The request log rows of this test, with their extra data. */
const extraOf = async (cx: Cx) =>
  (
    await cx.db.prisma.$queryRawUnsafe<
      Array<{ decision: string | null; extra: string | null }>
    >(
      `SELECT decision, extra_data::text AS extra FROM request_logs
        WHERE vault_id = $1 ORDER BY created_at`,
      cx.ids.workspace,
    )
  ).map((r) => ({
    decision: r.decision,
    extra: r.extra === null ? null : (JSON.parse(r.extra) as object),
  }));

describe("outage: the database is down", () => {
  scenario(
    "a new CONNECT answers 502 and nothing reaches the upstream",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        grantAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: GOOD },
        ],
      });
      const gw = await cx.startGateway();

      // The control: with the database up, the same CONNECT opens.
      const up = await connectThroughProxy(gw.origin, upstream.authority, {
        token: cx.ids.agentToken,
      });
      expect(up.status).toBe(200);

      await takeDatabaseOffline(cx);

      // A host this agent never resolved, so no cached answer can serve it.
      const fresh = `localhost:${String(new URL(upstream.url("/")).port)}`;
      const down = await connectThroughProxy(gw.origin, fresh, {
        token: cx.ids.agentToken,
      });
      expect(down.status).toBe(502);
      expect(upstream.requests()).toHaveLength(0);
      // The 502 is the database refusal, not something else on the way.
      expect(gw.logs()).toContain("CONNECT rejected: internal error");
      // Refused at once, not hung: the gateway stays up and answers health.
      const health = await fetch(`${gw.origin}/healthz`);
      expect(health.status).toBe(200);
    },
  );
});

describe("outage: a published rule the gateway cannot read", () => {
  scenario(
    "the CONNECT is refused, never enforced on part of the policy",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        rules: [
          {
            name: "block-stub",
            action: "block",
            targets: [{ hostPattern: "127.0.0.1" }],
          },
        ],
      });
      const gw = await cx.startGateway();
      // The control: the rule reads, so the CONNECT opens (the block is
      // then enforced per request inside the tunnel).
      const fine = await connectThroughProxy(gw.origin, upstream.authority, {
        token: cx.ids.agentToken,
      });
      expect(fine.status).toBe(200);

      // An action no gateway version knows. Read leniently it would become
      // an allow; the gateway refuses the whole load instead.
      await cx.db.prisma.policyRuleV2.update({
        where: { id: `${cx.ids.workspace}-rule-0` },
        data: { action: "deny" },
      });
      const fresh = `localhost:${String(new URL(upstream.url("/")).port)}`;
      const refused = await connectThroughProxy(gw.origin, fresh, {
        token: cx.ids.agentToken,
      });

      expect(refused.status).toBe(502);
      expect(upstream.requests()).toHaveLength(0);
      expect(gw.logs()).toContain("has an unknown action");
    },
  );
});

describe("outage: a stored value cannot be decrypted", () => {
  scenario(
    "MITM: the request goes out without it and the agent is told",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      upstream.respond({ status: 401, body: '{"error":"no key"}' });
      await cx.seed(brokenSecretWorld);
      await corrupt(cx, 0);
      const gw = await cx.startGateway();

      const res = await throughMitm(gw.origin, {
        authority: upstream.authority,
        path: "/v1/models",
        token: cx.ids.agentToken,
        caPath: gw.caPath,
      });

      expect(res.header("x-onecli-credential")).toBe("unavailable");
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-broken-key")).toBeUndefined();
      // The header is the gateway's word to the agent, never sent upstream.
      expect(seen?.header("x-onecli-credential")).toBeUndefined();
      expect((await gw.terminate()).code).toBe(0);

      const rows = await extraOf(cx);
      expect(rows).toHaveLength(1);
      // The `decision` column's words stay as they are (the upstream's 401
      // is answered with credential guidance, still "allowed" by policy);
      // the flag is the added detail.
      expect(rows[0]?.decision).toBe("allowed");
      expect(rows[0]?.extra).toMatchObject({
        decision: "needs_connection",
        guidance_error: "credential_unavailable",
        credential_unavailable: true,
      });
      expect(JSON.stringify(rows)).not.toContain(BROKEN);
    },
  );

  // Over plain http:// a skipped credential is refused outright
  // (cleartext.test.ts): the answer must not flip when the key comes back.
  // The same body as any cleartext refusal, so it says nothing of the
  // decrypt failure, and nothing is dialed.
  scenario("plain HTTP forward: refused, not sent bare", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed(brokenSecretWorld);
    await corrupt(cx, 0);
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.agentToken,
    });

    expect(res.status).toBe(403);
    expect(res.json()).toMatchObject({ error: "cleartext_refused" });
    expect(res.body).not.toContain("unavailable");
    expect(res.header("x-onecli-credential")).toBeUndefined();
    expect(upstream.requests()).toHaveLength(0);
  });

  scenario("websocket upgrade: the same header", async (cx) => {
    const upstream = await cx.upstreamWs();
    await cx.seed(brokenSecretWorld);
    await corrupt(cx, 0);
    const gw = await cx.startGateway();

    const res = await websocketUpgrade(gw.origin, {
      authority: upstream.authority,
      path: "/socket",
      token: cx.ids.agentToken,
      caPath: gw.caPath,
    });

    expect(res.status).toBe(101);
    expect(res.header("x-onecli-credential")).toBe("unavailable");
    const [seen] = await upstream.waitForUpgrades(1);
    expect(seen?.header("x-broken-key")).toBeUndefined();
  });

  scenario(
    "one broken secret beside a good one: the good one injects and the header still says so",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        grantAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-good-key", value: GOOD },
          {
            hostPattern: "127.0.0.1",
            headerName: "x-broken-key",
            value: BROKEN,
          },
        ],
      });
      await corrupt(cx, 1);
      const gw = await cx.startGateway();

      const res = await throughMitm(gw.origin, {
        authority: upstream.authority,
        path: "/v1/models",
        token: cx.ids.agentToken,
        caPath: gw.caPath,
      });

      expect(res.header("x-onecli-credential")).toBe("unavailable");
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-good-key")).toBe(GOOD);
      expect(seen?.header("x-broken-key")).toBeUndefined();
    },
  );

  scenario(
    "the control: a readable secret injects and adds no header",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        grantAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-good-key", value: GOOD },
        ],
      });
      const gw = await cx.startGateway();

      const res = await throughMitm(gw.origin, {
        authority: upstream.authority,
        path: "/v1/models",
        token: cx.ids.agentToken,
        caPath: gw.caPath,
      });

      expect(res.status).toBe(200);
      expect(res.header("x-onecli-credential")).toBeUndefined();
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-good-key")).toBe(GOOD);
      expect((await gw.terminate()).code).toBe(0);
      const rows = await extraOf(cx);
      expect(JSON.stringify(rows)).not.toContain("credential_unavailable");
    },
  );
});
