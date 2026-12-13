import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect } from "vitest";

import { gatewayBinary } from "../src/binary.js";
import {
  localHeader,
  plainGet,
  plainProxyGet,
  proxyHeaderV4,
  rawExchange,
} from "../src/proxy-protocol.js";
import { throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/**
 * The client's address behind a load balancer: with
 * `GATEWAY_PROXY_PROTOCOL=required` every connection must open with a PROXY
 * protocol v2 header, and the address it names is the one the gateway logs.
 * With the setting off (the default), a header is never read.
 */

const REQUIRED = { GATEWAY_PROXY_PROTOCOL: "required" };
const CLIENT = "198.51.100.23";

const execFileAsync = promisify(execFile);

/** `onecli-gateway --healthcheck`'s exit code, with the setting given. */
const healthcheckExit = async (
  port: number,
  env: Record<string, string>,
): Promise<number> => {
  try {
    await execFileAsync(
      gatewayBinary(),
      ["--healthcheck", "--port", String(port)],
      { env: { PATH: process.env.PATH ?? "", ...env } },
    );
    return 0;
  } catch (error) {
    return (error as { code?: number }).code ?? -1;
  }
};

describe("PROXY protocol v2", () => {
  scenario(
    "required: the header's client address is the one in the log",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });

      const { reply } = await rawExchange(
        gw.port,
        Buffer.concat([
          proxyHeaderV4(CLIENT, 40_001),
          plainProxyGet(upstream.url("/v1/models"), "tok_not_a_real_token"),
        ]),
      );

      expect(reply.startsWith("HTTP/1.1 407")).toBe(true);
      await gw.waitForLog("HTTP proxy rejected: invalid session token");
      const line = gw
        .logs()
        .split("\n")
        .find((l) => l.includes("HTTP proxy rejected: invalid session token"));
      const peer: unknown = (
        JSON.parse(line ?? "{}") as Record<string, unknown>
      )["peer"];
      expect(peer).toBe(`${CLIENT}:40001`);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "required: a connection with no header is closed with no answer",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });

      const { reply, closed } = await rawExchange(
        gw.port,
        plainGet("/healthz"),
      );

      expect(closed).toBe(true);
      expect(reply).toBe("");
    },
  );

  scenario(
    "required: a LOCAL header (the balancer's own check) reaches /healthz",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });

      const { reply } = await rawExchange(
        gw.port,
        Buffer.concat([localHeader(), plainGet("/healthz")]),
      );

      expect(reply.startsWith("HTTP/1.1 200")).toBe(true);
    },
  );

  scenario(
    "required: the container's own --healthcheck still answers healthy",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });

      expect(await healthcheckExit(gw.port, REQUIRED)).toBe(0);
      // Without the setting the probe sends no header and is closed.
      expect(await healthcheckExit(gw.port, {})).toBe(1);
    },
  );

  scenario(
    "required: the header is read before the Postgres sort too",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });

      // An SSLRequest (length 8, code 80877103) behind the header: the
      // database door answers it with one byte, `S` or `N`.
      const sslRequest = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);
      const { reply } = await rawExchange(
        gw.port,
        Buffer.concat([proxyHeaderV4(CLIENT, 40_002), sslRequest]),
        1_500,
      );

      expect(["S", "N"]).toContain(reply.slice(0, 1));
    },
  );

  scenario(
    "required: a health probe's empty connection, or a header alone, logs nothing above debug",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });
      const probe = "198.51.100.77";
      // More than the throttle's limit (20) of each.
      for (let i = 0; i < 25; i++) {
        // A load balancer's TCP health check: open, send nothing, close.
        await rawExchange(gw.port, Buffer.alloc(0), 200);
        // A balancer connection that names a client and closes.
        await rawExchange(gw.port, proxyHeaderV4(probe, 41_000 + i), 200);
      }
      // Each kind once more, then one bad credential from its own address,
      // whose warning is written after every connection before it is
      // handled. The marker and what follows it are the bad credential's,
      // not a probe's.
      await rawExchange(gw.port, Buffer.alloc(0), 200);
      await rawExchange(
        gw.port,
        Buffer.concat([
          proxyHeaderV4("198.51.100.78", 43_000),
          // Not exactly a session's token: refused with no lookup.
          plainProxyGet("http://127.0.0.1:9/x", "oc_agent_not_a_real_token"),
        ]),
      );
      await gw.waitForLog("HTTP proxy rejected: invalid session token");
      // Only what the probes wrote: the boot lines come before
      // "listening for connections".
      const lines = gw.logs().split("\n");
      const start = lines.findIndex((l) =>
        l.includes("listening for connections"),
      );
      const marker = lines.findIndex((l) =>
        l.includes("HTTP proxy rejected: invalid session token"),
      );
      expect(start).toBeGreaterThanOrEqual(0);
      expect(marker).toBeGreaterThan(start);
      const loud = lines
        .slice(start + 1, marker)
        .filter((line) => /"level":"(WARN|ERROR)"/.test(line));
      expect(loud).toEqual([]);
    },
  );

  scenario(
    "required: health probes and header-only connections add nothing to the throttle",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });
      const probe = "198.51.100.77";
      for (let i = 0; i < 25; i++) {
        await rawExchange(gw.port, Buffer.alloc(0), 200);
        await rawExchange(gw.port, proxyHeaderV4(probe, 41_000 + i), 200);
      }

      // The same client's first real request is refused for its
      // credential, not throttled.
      const { reply } = await rawExchange(
        gw.port,
        Buffer.concat([
          proxyHeaderV4(probe, 42_000),
          plainProxyGet(upstream.url("/v1/models"), "tok_not_a_real_token"),
        ]),
      );
      expect(reply.startsWith("HTTP/1.1 407")).toBe(true);
      // The socket's own address (the load balancer's, behind one) is not
      // throttled either: the empty probes came from it.
      const node = await rawExchange(
        gw.port,
        Buffer.concat([
          proxyHeaderV4("127.0.0.1", 42_001),
          plainProxyGet(upstream.url("/v1/models"), "tok_not_a_real_token"),
        ]),
      );
      expect(node.reply.startsWith("HTTP/1.1 407")).toBe(true);
    },
  );

  scenario("off (the default): a header is not read", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed();
    const gw = await cx.startGateway();

    // With the read off, the header is the client's own bytes. A client
    // cannot pick its address by writing one: the connection is not served.
    const { reply } = await rawExchange(
      gw.port,
      Buffer.concat([
        proxyHeaderV4(CLIENT, 40_003),
        plainProxyGet(upstream.url("/v1/models"), "tok_not_a_real_token"),
      ]),
      2_000,
    );
    expect(reply).not.toContain("HTTP/1.1 407");
    expect(gw.logs()).not.toContain(CLIENT);

    // And plain traffic works as it always did.
    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: "tok_not_a_real_token",
    });
    expect(res.status).toBe(407);
  });

  scenario("a value other than required or off stops the boot", async (cx) => {
    await cx.seed();
    await expect(
      cx.startGateway({ env: { GATEWAY_PROXY_PROTOCOL: "optional" } }),
    ).rejects.toThrow(/GATEWAY_PROXY_PROTOCOL must be `required` or `off`/);
  });
});
