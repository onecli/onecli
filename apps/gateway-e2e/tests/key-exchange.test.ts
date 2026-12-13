import { readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { connect as tlsConnect, type ConnectionOptions } from "node:tls";

import { afterAll, beforeAll, describe, expect } from "vitest";

import { e2eConfig } from "../src/env.js";
import type { GatewayHandle } from "../src/gateway.js";
import { throughMitm } from "../src/mitm.js";
import { startPostgresTlsFront } from "../src/postgres-tls-front.js";
import {
  psql,
  startPostgresTarget,
  TARGET_ROLES,
  type PostgresTarget,
} from "../src/postgres.js";
import {
  caPem,
  makePublicPair,
  tlsEnv,
  type PublicPair,
} from "../src/public-cert.js";
import { scenario } from "../src/scenario.js";
import type { TlsLimits } from "../src/tls-limits.js";
import { connectTunnel } from "../src/tunnel.js";
import type { StubUpstream } from "../src/upstream.js";
import { websocketUpgrade } from "../src/websocket.js";

/**
 * Key exchange on every TLS hop of the gateway.
 *
 * The gateway offers the hybrid post-quantum group X25519MLKEM768 first on
 * each hop it dials, takes it from a client that ranks it first on each hop
 * it serves, and still completes a handshake with a peer that has never
 * heard of it. Here the peer of each hop is held to one group or one version,
 * so a handshake that completes can only have used it: a peer held to the
 * hybrid proves the gateway does it, and a peer held to a classical group or
 * to TLS 1.2 proves the gateway left nobody behind.
 */

const HYBRID: TlsLimits = { ecdhCurve: "X25519MLKEM768" };

/** The three kinds of peer. The gateway sends key shares for the hybrid
 *  group and X25519 only, so a peer on P-256 also takes it through the
 *  retry (HelloRetryRequest). TLS 1.2 has no hybrid group at all. */
const PEERS: ReadonlyArray<readonly [name: string, limits: TlsLimits]> = [
  ["only the hybrid group", HYBRID],
  ["only P-256", { ecdhCurve: "prime256v1" }],
  ["only TLS 1.2", { maxVersion: "TLSv1.2" }],
];

const PATH = "/v1/models";

let pair: PublicPair;
let database: PostgresTarget | undefined;
beforeAll(async () => {
  if (e2eConfig() === null) return;
  pair = makePublicPair();
  database = await startPostgresTarget([`ssl_groups=${HYBRID.ecdhCurve}`]);
}, 120_000);
afterAll(async () => {
  if (pair !== undefined) rmSync(pair.dir, { recursive: true, force: true });
  await database?.stop();
});

/** The result of a TLS handshake: the protocol it agreed, or why it did not
 *  complete. */
type Handshake = { protocol: string | null } | { error: string };

const handshake = (options: ConnectionOptions): Promise<Handshake> =>
  new Promise((resolve) => {
    const socket = tlsConnect(options);
    socket.setTimeout(10_000, () => {
      socket.destroy(new Error("the handshake timed out"));
    });
    socket.once("secureConnect", () => {
      resolve({ protocol: socket.getProtocol() });
      socket.destroy();
    });
    socket.once("error", (error) => {
      resolve({ error: error.message });
    });
  });

/** The version a peer held to `limits` ends up on. */
const protocolOf = (limits: TlsLimits): string =>
  limits.maxVersion ?? "TLSv1.3";

/** An agent held to `limits` opens a tunnel to `upstream` and does the TLS
 *  handshake inside it, on the certificate the gateway mints. */
const handshakeInTunnel = async (
  gw: GatewayHandle,
  upstream: StubUpstream,
  token: string,
  limits: TlsLimits,
): Promise<Handshake> => {
  const opened = await connectTunnel(gw.origin, {
    authority: upstream.authority,
    user: "x",
    token,
  });
  if (opened.kind !== "open") {
    throw new Error("the gateway refused the tunnel");
  }
  const result = await handshake({
    socket: opened.tunnel.socket,
    servername: upstream.host,
    ca: readFileSync(gw.caPath, "utf8"),
    ...limits,
  });
  opened.tunnel.close();
  return result;
};

describe("an agent's TLS to the gateway", () => {
  scenario(
    "completes on the public certificate, with an agent held to the hybrid group, to P-256 or to TLS 1.2",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway({ env: tlsEnv(pair) });

      for (const [peer, limits] of PEERS) {
        const result = await handshake({
          host: "127.0.0.1",
          port: gw.port,
          servername: pair.name,
          ca: caPem(pair),
          ...limits,
        });
        expect(result, peer).toEqual({ protocol: protocolOf(limits) });
      }
    },
  );

  scenario(
    "completes on a minted certificate inside a tunnel, with the same three agents",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed();
      const gw = await cx.startGateway();

      for (const [peer, limits] of PEERS) {
        const result = await handshakeInTunnel(
          gw,
          upstream,
          cx.ids.sessionToken,
          limits,
        );
        expect(result, peer).toEqual({ protocol: protocolOf(limits) });
      }
    },
  );
});

describe("the gateway's TLS to an upstream", () => {
  scenario(
    "reaches an HTTP upstream that accepts only the hybrid group, only P-256 or only TLS 1.2",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway();

      for (const [peer, limits] of PEERS) {
        const upstream = await cx.upstreamTls(limits);
        const res = await throughMitm(gw.origin, {
          authority: upstream.authority,
          path: PATH,
          token: cx.ids.sessionToken,
          caPath: gw.caPath,
        });
        expect(res.status, peer).toBe(200);
        expect(upstream.requests(), peer).toHaveLength(1);
      }
    },
  );

  scenario(
    "reaches a WebSocket upstream that accepts only the hybrid group, only P-256 or only TLS 1.2",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway();

      for (const [peer, limits] of PEERS) {
        const upstream = await cx.upstreamWs(limits);
        const res = await websocketUpgrade(gw.origin, {
          authority: upstream.authority,
          path: PATH,
          token: cx.ids.sessionToken,
          caPath: gw.caPath,
        });
        expect(res.status, peer).toBe(101);
        expect(upstream.upgrades(), peer).toHaveLength(1);
      }
    },
  );

  scenario(
    "logs in to a customer's database that accepts only the hybrid group",
    async (cx) => {
      await cx.seed({
        appConnections: [
          {
            provider: "postgres",
            label: "orders-db",
            credentials: {
              host: "127.0.0.1",
              port: String(database?.port ?? 0),
              database: "postgres",
              ...TARGET_ROLES.scram,
              sslmode: "require",
            },
          },
        ],
        permitAll: true,
      });
      const gw = await cx.startGateway();

      const answer = await psql(
        gw.port,
        `${cx.ids.vault}-conn-0`,
        cx.ids.sessionToken,
        ["SELECT 'reached'"],
      );
      expect(answer.stderr, answer.stderr).toBe("");
      expect(answer.stdout.trim()).toBe("reached");
    },
  );

  scenario(
    "reads its own database through TLS that accepts only the hybrid group",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed();
      const plain = new URL(cx.db.url);
      const front = await startPostgresTlsFront(
        { host: plain.hostname, port: Number(plain.port) },
        HYBRID,
      );
      try {
        const viaTls = new URL(plain);
        viaTls.hostname = "127.0.0.1";
        viaTls.port = String(front.port);
        viaTls.searchParams.set("sslmode", "require");
        const gw = await cx.startGateway({
          env: { DATABASE_URL: viaTls.href },
        });

        // The session's token is looked up in the database, over that TLS.
        const res = await throughMitm(gw.origin, {
          authority: upstream.authority,
          path: PATH,
          token: cx.ids.sessionToken,
          caPath: gw.caPath,
        });
        expect(res.status).toBe(200);
        expect(front.handshakes()).toBeGreaterThan(0);
      } finally {
        await front.close();
      }
    },
  );

  scenario(
    "says so when an upstream closes the connection during the handshake, to a request and to a WebSocket upgrade",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway();
      // What a server that cannot take the gateway's ClientHello does: it
      // accepts the connection and drops it.
      const closing = createServer((socket) => socket.destroy());
      await new Promise<void>((resolve, reject) => {
        closing.once("error", reject);
        closing.listen(0, "127.0.0.1", resolve);
      });
      try {
        const address = closing.address();
        if (address === null || typeof address === "string") {
          throw new Error("the closing upstream has no port");
        }
        const target = {
          authority: `127.0.0.1:${String(address.port)}`,
          path: PATH,
          token: cx.ids.sessionToken,
          caPath: gw.caPath,
        };

        // Not "check the hostname": the host is there and took the connection.
        for (const [lane, res] of [
          ["request", await throughMitm(gw.origin, target)],
          ["upgrade", await websocketUpgrade(gw.origin, target)],
        ] as const) {
          expect(res.status, lane).toBe(502);
          expect(res.json(), lane).toMatchObject({
            error: "upstream_unreachable",
            message: expect.stringContaining("during the TLS handshake"),
          });
        }
        await gw.waitForLog("upstream send failed");
        expect(gw.logs()).toContain('"closed_during_handshake":true');
      } finally {
        closing.close();
      }
    },
  );
});

describe("a gateway with the hybrid group turned off", () => {
  /** A peer held to one classical group. */
  const CLASSICAL: TlsLimits = { ecdhCurve: "prime256v1" };

  scenario(
    "neither takes it from an agent nor offers it to an upstream, and serves both on a classical group",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed();
      const gw = await cx.startGateway({
        env: { GATEWAY_DISABLE_POST_QUANTUM_KEY_EXCHANGE: "true" },
      });
      await gw.waitForLog("GATEWAY_DISABLE_POST_QUANTUM_KEY_EXCHANGE");

      const agent = (limits: TlsLimits): Promise<Handshake> =>
        handshakeInTunnel(gw, upstream, cx.ids.sessionToken, limits);
      expect(await agent(HYBRID)).toHaveProperty("error");
      expect(await agent(CLASSICAL)).toEqual({ protocol: "TLSv1.3" });

      const reach = async (limits: TlsLimits): Promise<number> => {
        const held = await cx.upstreamTls(limits);
        const res = await throughMitm(gw.origin, {
          authority: held.authority,
          path: PATH,
          token: cx.ids.sessionToken,
          caPath: gw.caPath,
        });
        return res.status;
      };
      expect(await reach(HYBRID)).toBe(502);
      expect(await reach(CLASSICAL)).toBe(200);
    },
  );
});
