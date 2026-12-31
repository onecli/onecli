import { Client, type Dispatcher } from "undici";
import { describe, expect } from "vitest";

import { DOOR_ENV, DOOR_SECRET } from "../src/api.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import type { GatewayHandle } from "../src/gateway.js";
import { openTunnel } from "../src/mitm.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { websocketUpgrade } from "../src/websocket.js";

/**
 * One path, however it is spelled, through the real binary.
 *
 * A service may read `/v1/x/../admin`, `/v1/adm%69n` and `/v1/Admin/` as the
 * same address as `/v1/admin`. A rule that restricts that address must hold
 * for all of them, on every way into the gateway, and a key limited to a path
 * must stay on it. A path services read as different addresses is refused.
 *
 * Every client here sends the path as written: `fetch` and undici's
 * `request(url)` would resolve the dots before the gateway saw them.
 */
const KEY = "sk-e2e-request-path";

/** Other spellings of `/v1/admin`. */
const SPELLINGS = [
  "/v1/x/../admin",
  "/v1/x/%2e%2E/admin",
  "/v1/x/y/%2%65%2%65/../admin",
  "/v1/adm%69n",
  "/v1/adm%6%39n",
  "/v1/Admin",
  "/v1//admin",
  "/v1/admin/",
  "/v1%2Fadmin",
  "/v1/adm%2569n",
  "/v1/admin%20",
  "/v1/admin.json",
  "/v1/admin;v=1",
];

/** Paths that services resolve to different addresses. */
const UNCLEAR = [
  "/v1/x%2F..%2Fadmin",
  "/v1/x/%252e%252e/admin",
  "/v1/x/..;/admin",
];

const start = async (cx: Cx) => {
  const upstream = await cx.upstreamTls();
  await cx.seed({
    permitAll: true,
    secrets: [
      {
        hostPattern: "127.0.0.1",
        pathPattern: "/v1/*",
        headerName: "x-test-key",
        value: KEY,
      },
    ],
    rules: [
      {
        name: "no-admin",
        action: "block",
        targets: [{ hostPattern: "127.0.0.1", pathPattern: "/v1/admin" }],
      },
    ],
  });
  return { upstream, gw: await cx.startGateway({ env: DOOR_ENV }) };
};

interface Answer {
  readonly status: number;
  readonly error: unknown;
}

const answerOf = async (res: Dispatcher.ResponseData): Promise<Answer> => {
  const body = await res.body.text();
  return { status: res.statusCode, error: errorIn(body) };
};

const errorIn = (body: string): unknown => {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null && "error" in parsed
      ? parsed.error
      : undefined;
  } catch {
    return undefined;
  }
};

type Send = (
  cx: Cx,
  gw: GatewayHandle,
  authority: string,
  path: string,
) => Promise<Answer>;

const throughTunnel: Send = async (cx, gw, authority, path) => {
  const tunnel = openTunnel(gw, cx.ids.sessionToken);
  try {
    const res = await tunnel.request({
      origin: `https://${authority}`,
      method: "GET",
      path,
    });
    return await answerOf(res);
  } finally {
    await tunnel.close();
  }
};

/** The ways a request reaches a service. Plain HTTP is the last scenario's. */
const WAYS: ReadonlyArray<readonly [name: string, send: Send]> = [
  ["an HTTPS tunnel", throughTunnel],
  [
    "a WebSocket upgrade",
    async (cx, gw, authority, path) => {
      const res = await websocketUpgrade(gw.origin, {
        authority,
        path,
        token: cx.ids.sessionToken,
        caPath: gw.caPath,
      });
      return { status: res.status, error: errorIn(res.body) };
    },
  ],
  [
    "the address form",
    async (cx, gw, authority, path) => {
      const client = new Client(gw.origin);
      try {
        const res = await client.request({
          method: "GET",
          path: `/r/${authority}${path}`,
          headers: { authorization: `Bearer ${cx.ids.sessionToken}` },
        });
        return await answerOf(res);
      } finally {
        await client.close();
      }
    },
  ],
];

describe("a request's path", () => {
  for (const [way, send] of WAYS) {
    scenario(`a block holds for every spelling through ${way}`, async (cx) => {
      const { upstream, gw } = await start(cx);
      for (const path of ["/v1/admin", ...SPELLINGS]) {
        expect(await send(cx, gw, upstream.authority, path), path).toEqual({
          status: 403,
          error: "blocked_by_policy",
        });
      }
      for (const path of UNCLEAR) {
        expect(await send(cx, gw, upstream.authority, path), path).toEqual({
          status: 403,
          error: "unclear_path_refused",
        });
      }
      expect(upstream.requests()).toHaveLength(0);
    });
  }

  scenario("the check answers as the request would", async (cx) => {
    const { upstream, gw } = await start(cx);
    const check = async (path: string): Promise<unknown> => {
      const res = await fetch(`${gw.origin}/internal/check`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gateway-secret": DOOR_SECRET,
        },
        body: JSON.stringify({
          organizationId: cx.ids.org,
          sessionId: cx.ids.session,
          method: "GET",
          url: `https://${upstream.authority}${path}`,
        }),
      });
      return res.json();
    };
    for (const path of SPELLINGS) {
      expect(await check(path), path).toMatchObject({
        decision: "blocked",
        rule: { name: "no-admin" },
      });
    }
    for (const path of UNCLEAR) {
      expect(await check(path), path).toMatchObject({
        decision: "blocked",
        code: "unclear_path_refused",
      });
    }
    expect(await check("/v1/model%73")).toMatchObject({ decision: "allowed" });
  });

  scenario(
    "a key limited to a path never leaves it, and the service gets the path that was judged",
    async (cx) => {
      const { upstream, gw } = await start(cx);
      const sent = [
        // [as the agent wrote it, as the service gets it, with the key]
        ["/v1/models", "/v1/models", true],
        ["/v1/a/../model%73?q=%2e%2e%2F", "/v1/models?q=%2e%2e%2F", true],
        ["/v1/files/acme%2Fweb/a%20b", "/v1/files/acme%2Fweb/a%20b", true],
        ["/v1//Models/", "/v1//Models/", true],
        ["/v1/../token", "/token", false],
        ["/v1/%2e%2e/token", "/token", false],
      ] as const;
      for (const [path] of sent) {
        const res = await throughTunnel(cx, gw, upstream.authority, path);
        expect(res.status, path).toBe(200);
      }
      expect(
        upstream.requests().map((r) => [r.url, r.header("x-test-key") === KEY]),
      ).toEqual(sent.map(([, url, keyed]) => [url, keyed]));
    },
  );

  scenario(
    "a path a person wrote with an escape still matches its requests",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          {
            hostPattern: "127.0.0.1",
            pathPattern: "/%7Eacme/*",
            headerName: "x-test-key",
            value: KEY,
          },
        ],
        rules: [
          {
            name: "no-reports",
            action: "block",
            targets: [
              { hostPattern: "127.0.0.1", pathPattern: "/%7Eacme/reports" },
            ],
          },
        ],
      });
      const gw = await cx.startGateway();
      for (const start of ["/%7Eacme", "/~acme"]) {
        const blocked = `${start}/reports`;
        expect(
          await throughTunnel(cx, gw, upstream.authority, blocked),
          blocked,
        ).toEqual({ status: 403, error: "blocked_by_policy" });
        const allowed = await throughTunnel(
          cx,
          gw,
          upstream.authority,
          `${start}/files`,
        );
        expect(allowed.status).toBe(200);
      }
      expect(
        upstream.requests().map((r) => [r.url, r.header("x-test-key")]),
      ).toEqual([
        ["/~acme/files", KEY],
        ["/~acme/files", KEY],
      ]);
    },
  );

  scenario(
    "a tool at never stays never however its path is spelled",
    async (cx) => {
      await cx.seed({
        appConnections: [{ provider: "stripe", label: "acme" }],
        connectionPermissions: {
          service: "allow",
          tools: [{ tool: "create_refund", level: "never" }],
        },
      });
      const proxy = await startForwardProxy();
      try {
        const gw = await cx.startGateway({
          env: {
            HTTP_PROXY: proxy.url,
            HTTPS_PROXY: proxy.url,
            NO_PROXY: "127.0.0.1",
          },
        });
        const post = (path: string) =>
          throughProxy(gw.origin, {
            method: "POST",
            url: `http://api.stripe.com${path}`,
            token: cx.ids.sessionToken,
            timeoutMs: 30_000,
          });
        for (const path of [
          "/v1/refunds",
          "/x/../v1/refunds",
          "/v1/refund%73",
          "/v1/refunds/",
          "/v1//Refunds",
        ]) {
          const res = await post(path);
          expect(res.status, path).toBe(403);
          expect(res.gatewayAnswer()).toMatchObject({
            error: "blocked_by_policy",
          });
        }
        // The control: the service itself is at allow.
        expect((await post("/v1/customers")).status).toBe(200);
        expect(proxy.requests().map((r) => r.url)).toEqual([
          "http://api.stripe.com/v1/customers",
        ]);
      } finally {
        await proxy.close();
      }
    },
  );
});
