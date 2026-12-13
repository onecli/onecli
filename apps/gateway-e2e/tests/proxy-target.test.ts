import { readFileSync } from "node:fs";
import { describe, expect } from "vitest";

import type { GatewayHandle } from "../src/gateway.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { connectTunnel, readHttpResponse } from "../src/tunnel.js";
import { websocketUpgrade } from "../src/websocket.js";

/**
 * A proxy target is a plain `host[:port]`. An authority carrying userinfo
 * (`a@b`) is refused before anything is resolved, on both entry points, so
 * the host the rules judge can never differ from the host that is dialed.
 * Every refusal is paired with a control: the same request without
 * userinfo still works as before.
 */
const SECRET = "sk-e2e-proxy-target";
const SCOPED_HOST = "api.example.com";
const USERINFO = `${SCOPED_HOST}:443`;

const seedScopedSecret = (cx: Cx) =>
  cx.seed({
    permitAll: true,
    secrets: [
      { hostPattern: SCOPED_HOST, headerName: "x-probe-key", value: SECRET },
    ],
  });

/**
 * The refusal names nothing of the authority, and neither do the logs. The
 * reply can reach the client before the warn line reaches stdout, so wait
 * for the line rather than reading the logs at once.
 */
const expectRefusedQuietly = async (
  status: number,
  body: string,
  gw: GatewayHandle,
): Promise<void> => {
  expect(status).toBe(400);
  expect(JSON.parse(body)).toMatchObject({ error: "invalid_proxy_target" });
  expect(body).not.toContain(SCOPED_HOST);
  await gw.waitForLog("invalid proxy target");
  const logs = gw.logs();
  expect(logs).not.toContain(`${USERINFO}@`);
  expect(logs).not.toContain(`${SCOPED_HOST}:80@`);
};

describe("proxy target", () => {
  scenario(
    "absolute-form with userinfo is refused, nothing dialed",
    async (cx) => {
      const upstream = await cx.upstream();
      await seedScopedSecret(cx);
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: `http://${SCOPED_HOST}:80@${upstream.authority}/v1/x`,
        token: cx.ids.sessionToken,
      });

      await expectRefusedQuietly(res.status, res.body, gw);
      expect(res.headers["x-should-retry"]).toBe("false");
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario("absolute-form without userinfo still forwards", async (cx) => {
    const upstream = await cx.upstream();
    await seedScopedSecret(cx);
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/x"),
      token: cx.ids.sessionToken,
    });

    expect(res.status).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    // Not the scoped host, so nothing is injected: the judged host is the
    // dialed one.
    expect(seen?.header("x-probe-key")).toBeUndefined();
  });

  scenario(
    "an untokened request with userinfo is still refused",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: `http://${SCOPED_HOST}:80@${upstream.authority}/v1/x`,
      });

      // The target check runs first, so this is the 400, never a forward.
      expect(res.status).toBe(400);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "CONNECT with userinfo is refused before the MITM lane opens",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await seedScopedSecret(cx);
      // Upstream TLS verification off, so the refusal, not a certificate
      // mismatch, is what keeps the credential from the dialed host.
      const gw = await cx.startGateway({
        env: { GATEWAY_DANGER_ACCEPT_INVALID_CERTS: "true" },
      });

      const result = await connectTunnel(gw.origin, {
        authority: `${USERINFO}@${upstream.authority}`,
        user: "x",
        token: cx.ids.sessionToken,
      });
      if (result.kind === "open") {
        result.tunnel.close();
        throw new Error("expected the CONNECT to be refused, but it opened");
      }

      await expectRefusedQuietly(result.reply.status, result.reply.body, gw);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario("CONNECT without userinfo still opens the MITM lane", async (cx) => {
    const upstream = await cx.upstreamTls();
    await seedScopedSecret(cx);
    const gw = await cx.startGateway({
      env: { GATEWAY_DANGER_ACCEPT_INVALID_CERTS: "true" },
    });

    const result = await connectTunnel(gw.origin, {
      authority: upstream.authority,
      user: "x",
      token: cx.ids.sessionToken,
    });
    if (result.kind !== "open") {
      throw new Error(
        `expected the CONNECT to open, got ${String(result.reply.status)}`,
      );
    }
    const tls = await result.tunnel.tls({
      ca: readFileSync(gw.caPath, "utf8"),
      servername: upstream.host,
    });
    tls.write(
      `GET /v1/x HTTP/1.1\r\nHost: ${upstream.authority}\r\nConnection: close\r\n\r\n`,
    );
    const res = await readHttpResponse(tls);
    result.tunnel.close();

    expect(res.status).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-probe-key")).toBeUndefined();
  });

  scenario(
    "an open-lane CONNECT with userinfo is refused, not judged by its prefix",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        rules: [
          {
            name: "block-loopback",
            action: "block",
            targets: [{ hostPattern: "127.0.0.1" }],
          },
        ],
      });
      const gw = await cx.startGateway();

      const result = await connectTunnel(gw.origin, {
        authority: `${USERINFO}@${upstream.authority}`,
        user: "open",
        token: cx.ids.sessionToken,
      });
      if (result.kind === "open") {
        result.tunnel.close();
        throw new Error("expected the CONNECT to be refused, but it opened");
      }

      await expectRefusedQuietly(result.reply.status, result.reply.body, gw);
    },
  );

  scenario(
    "an open-lane CONNECT without userinfo is still judged by the block rule",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        rules: [
          {
            name: "block-loopback",
            action: "block",
            targets: [{ hostPattern: "127.0.0.1" }],
          },
        ],
      });
      const gw = await cx.startGateway();

      const result = await connectTunnel(gw.origin, {
        authority: upstream.authority,
        user: "open",
        token: cx.ids.sessionToken,
      });
      if (result.kind === "open") {
        result.tunnel.close();
        throw new Error("expected the block rule to refuse the tunnel");
      }

      expect(result.reply.status).toBe(403);
      expect(JSON.parse(result.reply.body)).toMatchObject({
        error: "blocked_by_policy",
      });
    },
  );

  scenario("a WebSocket CONNECT with userinfo is refused", async (cx) => {
    const upstream = await cx.upstreamWs();
    await seedScopedSecret(cx);
    const gw = await cx.startGateway({
      env: { GATEWAY_DANGER_ACCEPT_INVALID_CERTS: "true" },
    });

    await expect(
      websocketUpgrade(gw.origin, {
        authority: `${USERINFO}@${upstream.authority}`,
        path: "/ws",
        token: cx.ids.sessionToken,
        caPath: gw.caPath,
      }),
    ).rejects.toThrow(/400/);
    expect(upstream.upgrades()).toHaveLength(0);
  });
});
