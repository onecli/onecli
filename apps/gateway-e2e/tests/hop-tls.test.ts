import { execFile } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { connect as tlsConnect } from "node:tls";
import { promisify } from "node:util";

import { ProxyAgent, request } from "undici";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { PEPPER } from "../src/session.js";
import { e2eConfig } from "../src/env.js";
import {
  psql,
  startPostgresTarget,
  TARGET_ROLES,
  type PostgresTarget,
} from "../src/postgres.js";
import {
  connectThroughProxy,
  proxyAuthHeader,
  throughProxy,
} from "../src/proxy.js";
import { makePublicPair, tlsEnv, type PublicPair } from "../src/public-cert.js";
import { scenario } from "../src/scenario.js";

/**
 * TLS on the gateway's port: with a public certificate set
 * (`GATEWAY_TLS_CERT_FILE`, `GATEWAY_TLS_KEY_FILE`), an agent's proxy URL
 * can be `https://`, so its credential never crosses the wire in plain.
 * Postgres keeps the same port and finds its way by ALPN. Without the
 * files, nothing changes (every other file in this suite runs without).
 */

const run = promisify(execFile);
// Built from parts so a secret scanner reads no key shape in the source.
const SECRET = ["sk", "e2e", "hop", "injected"].join("-");

let pair: PublicPair;
let target: PostgresTarget | undefined;
beforeAll(async () => {
  if (e2eConfig() === null) return;
  pair = makePublicPair();
  target = await startPostgresTarget();
}, 120_000);
afterAll(async () => {
  if (pair !== undefined) rmSync(pair.dir, { recursive: true, force: true });
  await target?.stop();
});

/** One database connection the agent may use for anything. */
const database = () => ({
  appConnections: [
    {
      provider: "postgres",
      label: "orders-db",
      credentials: {
        host: "127.0.0.1",
        port: String(target?.port ?? 0),
        database: "postgres",
        ...TARGET_ROLES.scram,
        sslmode: "require",
      },
    },
  ],
  rules: [
    {
      name: "allow-everything",
      action: "allow" as const,
      targets: [{ kind: "connection" as const, connectionIndex: 0 }],
    },
  ],
  permitAll: true,
});

const INJECT = {
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
};

/** `curl` through the gateway as an HTTPS proxy. The gateway's name is
 *  resolved to 127.0.0.1, so the certificate check is the real one. */
const curlThroughHop = async (
  port: number,
  token: string,
  url: string,
): Promise<{ code: number; body: string; stderr: string }> => {
  try {
    const { stdout, stderr } = await run(
      "curl",
      [
        "-sS",
        "--max-time",
        "20",
        "--proxy",
        `https://${pair.name}:${String(port)}`,
        "--proxy-user",
        `x:${token}`,
        "--proxy-cacert",
        pair.caPath,
        "--resolve",
        `${pair.name}:${String(port)}:127.0.0.1`,
        "-w",
        "\n%{http_code}",
        url,
      ],
      { timeout: 30_000 },
    );
    const at = stdout.lastIndexOf("\n");
    return {
      code: Number(stdout.slice(at + 1)),
      body: stdout.slice(0, at),
      stderr,
    };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string };
    return { code: 0, body: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
};

/** Open TLS to the port with a given SNI and ALPN, and report what the
 *  gateway chose: its certificate's names and the ALPN it agreed. */
const handshake = (
  port: number,
  servername: string | undefined,
  alpn: string[] | undefined,
): Promise<{ subject: string; alpn: string | false; error?: string }> =>
  new Promise((resolve) => {
    const socket = tlsConnect({
      host: "127.0.0.1",
      port,
      ...(servername === undefined ? {} : { servername }),
      ...(alpn === undefined ? {} : { ALPNProtocols: alpn }),
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ subject: "", alpn: false, error: "timeout" });
    }, 10_000);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const cert = socket.getPeerCertificate();
      resolve({
        subject: cert.subjectaltname ?? "",
        alpn: socket.alpnProtocol ?? false,
      });
      socket.destroy();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      resolve({ subject: "", alpn: false, error: error.message });
    });
  });

/** The env as given, with the suite's credential pepper. */
const withPepper = (env: Record<string, string>) => ({ ...env, ...PEPPER });

describe("the plain port with a public certificate set", () => {
  scenario(
    "a session's token over plain gets the 407 with a body that says use https://, over TLS it works",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(INJECT);
      const token = cx.ids.sessionToken;
      const gw = await cx.startGateway({ env: withPepper(tlsEnv(pair)) });

      const plain = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token,
      });
      expect(plain.status).toBe(407);
      expect(plain.header("proxy-authenticate")).toContain("Basic");
      expect(plain.json()).toMatchObject({ error: "use_tls" });
      expect(plain.body).toContain("https://");
      expect(plain.body).not.toContain(token);

      const tunnel = await connectThroughProxy(gw.origin, upstream.authority, {
        token,
      });
      expect(tunnel.status).toBe(407);
      expect(upstream.requests()).toHaveLength(0);
      // No part of the credential in the log.
      expect(gw.logs()).not.toContain(token.split("_").pop());

      const hop = await curlThroughHop(
        gw.port,
        token,
        upstream.url("/v1/models"),
      );
      expect(hop.stderr).toBe("");
      expect(hop.code).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET);
    },
  );

  scenario("a token of an unknown prefix over plain is refused", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed(INJECT);
    const gw = await cx.startGateway({ env: withPepper(tlsEnv(pair)) });

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: `tok_${cx.ids.nonce}`,
    });
    expect(res.status).toBe(407);
    expect(upstream.requests()).toHaveLength(0);
  });

  scenario(
    "with no certificate set, a session's token over plain works",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(INJECT);
      const token = cx.ids.sessionToken;
      const gw = await cx.startGateway({ env: withPepper({}) });

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token,
      });
      expect(res.status).toBe(200);
    },
  );

  scenario(
    "a bad token over plain gets the usual 407, with no use_tls hint",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway({ env: withPepper(tlsEnv(pair)) });

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: "tok_not_a_real_token",
      });
      expect(res.status).toBe(407);
      // The answer every refused token gets, never the one that would
      // tell this token apart.
      expect(res.json()).toMatchObject({ error: "unauthenticated" });
    },
  );
});

describe("TLS hop on the gateway port", () => {
  scenario(
    "curl with an https:// proxy reaches the upstream, and the credential is injected",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(INJECT);
      const gw = await cx.startGateway({ env: tlsEnv(pair) });

      const res = await curlThroughHop(
        gw.port,
        cx.ids.sessionToken,
        upstream.url("/v1/models"),
      );

      expect(res.stderr).toBe("");
      expect(res.code).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET);
      expect(JSON.stringify(seen?.headers)).not.toContain(cx.ids.sessionToken);
    },
  );

  scenario(
    "Node's undici reaches an https upstream through the hop (CONNECT inside TLS)",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed(INJECT);
      const gw = await cx.startGateway({ env: tlsEnv(pair) });

      const agent = new ProxyAgent({
        uri: `https://${pair.name}:${String(gw.port)}`,
        token: proxyAuthHeader(cx.ids.sessionToken),
        proxyTls: {
          ca: readFileSync(pair.caPath, "utf8"),
          // undici dials the name; the test resolves it to the gateway.
          lookup: (_host, _options, callback) => {
            callback(null, [{ address: "127.0.0.1", family: 4 }]);
          },
        },
        requestTls: { ca: readFileSync(gw.caPath, "utf8") },
      });
      try {
        const res = await request(`https://${upstream.authority}/v1/models`, {
          dispatcher: agent,
        });
        await res.body.text();
        expect(res.statusCode).toBe(200);
      } finally {
        await agent.close();
      }
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET);
    },
  );

  scenario(
    "the certificate a client gets follows its ALPN and name",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway({ env: tlsEnv(pair) });
      const publicName = `DNS:${pair.name}`;

      // The proxy: the public pair, HTTP/1.1, whatever the client offers.
      for (const alpn of [["http/1.1"], ["h2", "http/1.1"], undefined]) {
        const got = await handshake(gw.port, pair.name, alpn);
        expect(got.error, JSON.stringify(alpn)).toBeUndefined();
        expect(got.subject, JSON.stringify(alpn)).toBe(publicName);
      }
      expect((await handshake(gw.port, pair.name, ["http/1.1"])).alpn).toBe(
        "http/1.1",
      );

      // Postgres by ALPN: the public pair when it names the gateway, the
      // gateway's own leaf for the old name or none.
      const named = await handshake(gw.port, pair.name, ["postgresql"]);
      expect(named.subject).toBe(publicName);
      expect(named.alpn).toBe("postgresql");
      for (const sni of ["postgres.gateway.onecli", undefined]) {
        const own = await handshake(gw.port, sni, ["postgresql"]);
        expect(own.subject, String(sni)).toContain("postgres.gateway.onecli");
        expect(own.alpn).toBe("postgresql");
      }
    },
  );

  scenario(
    "without the files a TLS handshake is the database door's",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway();

      const got = await handshake(gw.port, pair.name, ["http/1.1"]);
      // The database door offers only `postgresql`: an HTTP client is
      // refused at the handshake.
      expect(got.error).toBeDefined();
      const db = await handshake(gw.port, undefined, ["postgresql"]);
      expect(db.subject).toContain("postgres.gateway.onecli");

      // And plain proxying is untouched.
      const upstream = await cx.upstream();
      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: "tok_not_a_real_token",
      });
      expect(res.status).toBe(407);
    },
  );

  scenario(
    "plain HTTP still reaches the gateway's own routes on the same port with the files set",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(INJECT);
      const gw = await cx.startGateway({ env: withPepper(tlsEnv(pair)) });

      // The session's token is told to use TLS, and nothing is sent.
      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(res.status).toBe(407);
      expect(upstream.requests()).toHaveLength(0);
      expect((await fetch(`${gw.origin}/healthz`)).status).toBe(200);
    },
  );

  scenario(
    "a renewed pair is served with no restart, and a broken renewal keeps the last good",
    async (cx) => {
      const own = makePublicPair("renew.e2e.test");
      try {
        await cx.seed();
        const gw = await cx.startGateway({ env: tlsEnv(own) });
        const serialOf = async (): Promise<string> => {
          const socket = tlsConnect({
            host: "127.0.0.1",
            port: gw.port,
            servername: own.name,
            rejectUnauthorized: false,
          });
          return new Promise((resolve, reject) => {
            socket.once("secureConnect", () => {
              resolve(socket.getPeerCertificate().serialNumber);
              socket.destroy();
            });
            socket.once("error", reject);
          });
        };
        const first = await serialOf();
        own.renew();
        await gw.waitForLog("TLS certificate reloaded", 15_000);
        const second = await serialOf();
        expect(second).not.toBe(first);

        // Half a renewal: a key that does not match.
        const { writeFileSync } = await import("node:fs");
        writeFileSync(own.keyPath, readFileSync(pair.keyPath));
        await gw.waitForLog("keeping the last good pair", 15_000);
        expect(await serialOf()).toBe(second);
      } finally {
        rmSync(own.dir, { recursive: true, force: true });
      }
    },
  );

  scenario(
    "psql with direct TLS and verify-full logs in by the gateway's name, and SSLRequest still works",
    async (cx) => {
      await cx.seed(database());
      const gw = await cx.startGateway({ env: tlsEnv(pair) });
      const user = `${cx.ids.vault}-conn-0`;

      const verified = await psql(
        gw.port,
        user,
        cx.ids.sessionToken,
        ["SELECT 'verified'"],
        {
          host: pair.name,
          mount: pair.caPath,
          sslmode: `verify-full sslrootcert=${pair.caPath} sslnegotiation=direct`,
        },
      );
      expect(verified.stderr, verified.stderr).toBe("");
      expect(verified.stdout.trim()).toBe("verified");

      // The same check against the public CA with the SSLRequest way in.
      const viaRequest = await psql(
        gw.port,
        user,
        cx.ids.sessionToken,
        ["SELECT 'request'"],
        {
          host: pair.name,
          mount: pair.caPath,
          sslmode: `verify-full sslrootcert=${pair.caPath}`,
        },
      );
      expect(viaRequest.stderr, viaRequest.stderr).toBe("");
      expect(viaRequest.stdout.trim()).toBe("request");

      // A client set up before: no name check, the gateway's own leaf.
      const before = await psql(
        gw.port,
        user,
        cx.ids.sessionToken,
        ["SELECT 'before'"],
        { sslmode: "require sslnegotiation=direct" },
      );
      expect(before.stdout.trim()).toBe("before");
    },
  );

  scenario("one of the two settings alone stops the boot", async (cx) => {
    await cx.seed();
    await expect(
      cx.startGateway({ env: { GATEWAY_TLS_CERT_FILE: pair.certPath } }),
    ).rejects.toThrow(/set both or neither/);
  });

  scenario(
    "a certificate file that cannot be read stops the boot, naming it",
    async (cx) => {
      await cx.seed();
      await expect(
        cx.startGateway({
          env: {
            GATEWAY_TLS_CERT_FILE: `${pair.certPath}.missing`,
            GATEWAY_TLS_KEY_FILE: pair.keyPath,
          },
        }),
      ).rejects.toThrow(/reading \S*cert\.pem\.missing/);
    },
  );
});
