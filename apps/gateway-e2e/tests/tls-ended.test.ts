import { describe, expect } from "vitest";

import { PEPPER, agentCredential } from "../src/agent-credential.js";
import { freePort } from "../src/ports.js";
import {
  plainGet,
  plainProxyGet,
  proxyHeaderV4,
  rawExchange,
} from "../src/proxy-protocol.js";
import { scenario } from "../src/scenario.js";

/**
 * The TLS-ended port (`GATEWAY_TLS_ENDED_PORT`): a load balancer ends TLS
 * with the public certificate and sends the connection on in plain, with a
 * PROXY v2 header, to this port. Here an agent credential is taken. With
 * the setting on, the main port is the plain path only and refuses it with
 * `use_tls`. An old `aoc_` token is refused there like any unknown token.
 *
 * Which port the connection was accepted on decides, never the header:
 * a PROXY header that names the TLS-ended port as its destination, sent to
 * the main port, changes nothing.
 */

const SECRET = "sk-e2e-tls-ended";
const REQUIRED = { GATEWAY_PROXY_PROTOCOL: "required" };
const CLIENT = "198.51.100.61";

const INJECT = {
  grantAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
};

/** A PROXY v2 header for CLIENT whose destination port is `dst`. */
const headerTo = (dst: number, srcPort: number): Buffer => {
  const h = proxyHeaderV4(CLIENT, srcPort);
  // The destination port is the last two bytes of the IPv4 body.
  h.writeUInt16BE(dst, h.length - 2);
  return h;
};

/** A plain address-form request with a bearer credential, closing after. */
const addressGet = (path: string, token: string): Buffer =>
  Buffer.from(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
  );

describe("the TLS-ended port", () => {
  scenario(
    "an agent credential is taken there, refused in plain on the main port, and an old token is refused there too",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(INJECT);
      const token = await agentCredential(cx);
      const ended = await freePort();
      const gw = await cx.startGateway({
        env: { ...PEPPER, ...REQUIRED, GATEWAY_TLS_ENDED_PORT: String(ended) },
      });
      const url = upstream.url("/v1/models");

      // On the TLS-ended port: taken, and the item is injected.
      const served = await rawExchange(
        ended,
        Buffer.concat([headerTo(ended, 40_100), plainProxyGet(url, token)]),
      );
      expect(served.reply).toMatch(/^HTTP\/1\.1 200/);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET);

      // On the main port: the plain path, refused with use_tls.
      const plain = await rawExchange(
        gw.port,
        Buffer.concat([headerTo(gw.port, 40_101), plainProxyGet(url, token)]),
      );
      expect(plain.reply).toMatch(/^HTTP\/1\.1 407/);
      expect(plain.reply).toContain("use_tls");
      expect(plain.reply).not.toContain(token);

      // An old `aoc_` token is refused on the main port, with no hint.
      const old = await rawExchange(
        gw.port,
        Buffer.concat([
          headerTo(gw.port, 40_102),
          plainProxyGet(url, `aoc_${cx.ids.nonce}`),
        ]),
      );
      expect(old.reply).toMatch(/^HTTP\/1\.1 407/);
      expect(old.reply).not.toContain("use_tls");
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "the address form: a bearer credential is taken there and refused in plain on the main port",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed(INJECT);
      const token = await agentCredential(cx);
      const ended = await freePort();
      const gw = await cx.startGateway({
        env: { ...PEPPER, ...REQUIRED, GATEWAY_TLS_ENDED_PORT: String(ended) },
      });
      const path = `/r/${upstream.authority}/v1/models`;

      const served = await rawExchange(
        ended,
        Buffer.concat([headerTo(ended, 40_110), addressGet(path, token)]),
      );
      expect(served.reply).toMatch(/^HTTP\/1\.1 200/);
      await upstream.waitForRequests(1);

      const plain = await rawExchange(
        gw.port,
        Buffer.concat([headerTo(gw.port, 40_111), addressGet(path, token)]),
      );
      expect(plain.reply).toMatch(/^HTTP\/1\.1 401/);
      expect(plain.reply).toContain("use_tls");
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a PROXY header naming the TLS-ended port, sent to the main port, is not believed",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(INJECT);
      const token = await agentCredential(cx);
      const ended = await freePort();
      const gw = await cx.startGateway({
        env: { ...PEPPER, ...REQUIRED, GATEWAY_TLS_ENDED_PORT: String(ended) },
      });
      // A client on the plain path writes a header whose destination is the
      // TLS-ended port, to claim its traffic was decrypted in front.
      const spoof = await rawExchange(
        gw.port,
        Buffer.concat([
          headerTo(ended, 40_120),
          plainProxyGet(upstream.url("/v1/models"), token),
        ]),
      );
      expect(spoof.reply).toMatch(/^HTTP\/1\.1 407/);
      expect(spoof.reply).toContain("use_tls");
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "unset: the main port takes an agent credential in plain",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(INJECT);
      const token = await agentCredential(cx);
      const gw = await cx.startGateway({ env: { ...PEPPER, ...REQUIRED } });
      const res = await rawExchange(
        gw.port,
        Buffer.concat([
          headerTo(gw.port, 40_130),
          plainProxyGet(upstream.url("/v1/models"), token),
        ]),
      );
      expect(res.reply).toMatch(/^HTTP\/1\.1 200/);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET);
    },
  );

  scenario(
    "the TLS-ended port requires the PROXY header like the main port, and serves no PostgreSQL",
    async (cx) => {
      await cx.seed();
      const ended = await freePort();
      await cx.startGateway({
        env: { ...REQUIRED, GATEWAY_TLS_ENDED_PORT: String(ended) },
      });
      const bare = await rawExchange(ended, plainGet("/healthz"), 2_000);
      expect(bare.reply).toBe("");
      const health = await rawExchange(
        ended,
        Buffer.concat([headerTo(ended, 40_140), plainGet("/healthz")]),
      );
      expect(health.reply).toMatch(/^HTTP\/1\.1 200/);
      // A PostgreSQL startup packet (length first, zero high byte).
      const pg = await rawExchange(
        ended,
        Buffer.concat([
          headerTo(ended, 40_141),
          Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]),
        ]),
        2_000,
      );
      expect(pg.reply).toBe("");
    },
  );

  scenario("a TLS-ended port that is not a port stops the boot", async (cx) => {
    await cx.seed();
    await expect(
      cx.startGateway({ env: { GATEWAY_TLS_ENDED_PORT: "tls" } }),
    ).rejects.toThrow(/GATEWAY_TLS_ENDED_PORT must be a port number/);
  });
});
