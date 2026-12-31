import { request } from "undici";
import { describe, expect } from "vitest";

import { PEPPER } from "../src/session.js";
import { freePort } from "../src/ports.js";
import { plainProxyGet, rawExchange } from "../src/proxy-protocol.js";
import { scenario } from "../src/scenario.js";

/**
 * The internal port (`GATEWAY_INTERNAL_PORT`): the API's own calls to the
 * gateway inside a private network, where no load balancer sends a PROXY
 * header. The port grants no trust of its own:
 *
 * - A request with no PROXY header is served there, even when the main
 *   port requires one.
 * - Every route checks its own secret exactly as on the main port.
 * - A proxy request, and so any session's token, is refused there.
 * - A forwarded header there changes neither the logged nor the throttled
 *   address.
 * - Unset, nothing listens.
 */

// Built here, 40 characters, so no key-shaped literal sits in the file.
const INTERNAL_SECRET = ["e2e", "internal", "port"].join("-").padEnd(40, "x");
const REQUIRED = { GATEWAY_PROXY_PROTOCOL: "required" };
const DOOR = "/internal/cache/invalidate";

const flush = async (
  port: number,
  workspace: string,
  headers: Record<string, string>,
): Promise<number> => {
  const res = await request(`http://127.0.0.1:${String(port)}${DOOR}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ workspaceIds: [workspace] }),
  });
  await res.body.text();
  return res.statusCode;
};

const ENV = (port: number) => ({
  ...PEPPER,
  ...REQUIRED,
  GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET,
  GATEWAY_INTERNAL_PORT: String(port),
});

describe("the internal port", () => {
  scenario(
    "serves the door with no PROXY header while the main port requires one, and the door still checks its secret",
    async (cx) => {
      await cx.seed();
      const port = await freePort();
      const gw = await cx.startGateway({ env: ENV(port) });

      expect(
        await flush(port, cx.ids.vault, {
          "x-gateway-secret": INTERNAL_SECRET,
        }),
      ).toBe(200);
      // The secret is still the door's own check.
      expect(
        await flush(port, cx.ids.vault, {
          "x-gateway-secret": `${INTERNAL_SECRET}x`,
        }),
      ).toBe(401);
      expect(await flush(port, cx.ids.vault, {})).toBe(401);

      // The main port still requires the header: closed with no answer.
      const main = await rawExchange(
        gw.port,
        Buffer.from(
          `POST ${DOOR} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        ),
      );
      expect(main.reply).toBe("");
    },
  );

  scenario(
    "refuses CONNECT and an absolute-form proxy request, with a session's token, before reading it",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        permitAll: true,
        secrets: [
          {
            hostPattern: "127.0.0.1",
            headerName: "x-test-key",
            value: "internal-port-value",
          },
        ],
      });
      const token = cx.ids.sessionToken;
      const port = await freePort();
      await cx.startGateway({ env: ENV(port) });

      const absolute = await rawExchange(
        port,
        plainProxyGet(upstream.url("/v1/models"), token),
      );
      expect(absolute.reply).toMatch(/^HTTP\/1\.1 400/);
      expect(absolute.reply).toContain("proxy_not_served");
      expect(absolute.reply).not.toContain(token);

      const auth = Buffer.from(`x:${token}`).toString("base64");
      const connect = await rawExchange(
        port,
        Buffer.from(
          `CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\nProxy-Authorization: Basic ${auth}\r\nConnection: close\r\n\r\n`,
        ),
      );
      expect(connect.reply).toMatch(/^HTTP\/1\.1 400/);
      expect(connect.reply).toContain("proxy_not_served");
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a forwarded header changes neither the throttled nor the logged address",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed();
      const port = await freePort();
      const fwd = await freePort();
      const gw = await cx.startGateway({
        env: { ...ENV(port), GATEWAY_FORWARDED_PORT: String(fwd) },
      });
      const spoofed = "198.51.100.77";
      const path = `/r/${upstream.authority}/v1/models`;
      // Twenty address-form requests with a token that is not a session's,
      // each naming the spoofed address. The internal port does not serve
      // the address form (400), and the throttle is one for the process:
      // had the internal port counted them against that address, the
      // forwarded port would now block it.
      for (let i = 0; i < 20; i++) {
        const res = await request(`http://127.0.0.1:${String(port)}${path}`, {
          headers: {
            authorization: "Bearer not-a-session-token",
            "x-forwarded-for": spoofed,
          },
        });
        await res.body.text();
        expect(res.statusCode).toBe(400);
      }
      expect(
        await flush(port, cx.ids.vault, {
          "x-gateway-secret": INTERNAL_SECRET,
          "x-forwarded-for": spoofed,
        }),
      ).toBe(200);
      // Nothing on the internal port logged the header's address.
      expect(gw.logs()).not.toContain(spoofed);
      // Nor was it throttled there: the forwarded port, which does read the
      // header, still answers the plain refusal, not 429.
      const there = await request(`http://127.0.0.1:${String(fwd)}${path}`, {
        headers: { "x-forwarded-for": spoofed },
      });
      await there.body.text();
      expect(there.statusCode).toBe(401);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario("unset, nothing listens on the port", async (cx) => {
    await cx.seed();
    const port = await freePort();
    await cx.startGateway({
      env: { ...PEPPER, GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET },
    });
    await expect(
      flush(port, cx.ids.vault, { "x-gateway-secret": INTERNAL_SECRET }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });

  scenario("a port another listener has stops the boot", async (cx) => {
    await cx.seed();
    const port = await freePort();
    await expect(
      cx.startGateway({
        env: {
          GATEWAY_FORWARDED_PORT: String(port),
          GATEWAY_INTERNAL_PORT: String(port),
        },
      }),
    ).rejects.toThrow(
      /GATEWAY_INTERNAL_PORT must differ from GATEWAY_FORWARDED_PORT/,
    );
  });
});
