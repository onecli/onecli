import { describe, expect } from "vitest";

import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * No credential over plain http://, through the real binary. A plain
 * request that would carry a credential is refused with a 403 before anything
 * is dialed, unless every credential it would carry was allowed over clear
 * text. A request carrying no credential is untouched.
 *
 * The suite's fixtures default `allowPlainHttp` to TRUE (its stubs are plain
 * http); every world here sets it explicitly.
 */

const SECRET = "sk-e2e-cleartext";
const OTHER = "sk-e2e-cleartext-other";

const secretOn = (
  allowPlainHttp: boolean,
  value = SECRET,
  header = "x-key",
) => ({
  hostPattern: "127.0.0.1",
  headerName: header,
  value,
  allowPlainHttp,
});

const expectRefused = (
  res: {
    status: number;
    header(n: string): string | undefined;
    json(): unknown;
    body: string;
  },
  host: string,
) => {
  expect(res.status).toBe(403);
  expect(res.header("x-should-retry")).toBe("false");
  expect(res.json()).toMatchObject({ error: "cleartext_refused", host });
  // The body never names the service or the value.
  expect(res.body).not.toContain(SECRET);
  expect(res.body).not.toContain(OTHER);
};

const rowsOf = async (cx: Cx) =>
  cx.db.prisma.requestLog.findMany({
    where: { agentSessionId: cx.ids.session },
    orderBy: { createdAt: "asc" },
  });

describe("no credential over plain http", () => {
  scenario(
    "a secret not allowed over http is refused, nothing dialed, one blocked row",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ permitAll: true, secrets: [secretOn(false)] });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      expectRefused(res, "127.0.0.1");
      expect(res.json()).toMatchObject({
        https_url: `https://127.0.0.1:${String(upstream.port)}/v1/models`,
      });
      expect(upstream.requests()).toHaveLength(0);

      expect((await gw.terminate()).code).toBe(0);
      const rows = await rowsOf(cx);
      expect(rows.map((r) => [r.path, r.status, r.decision])).toEqual([
        ["/v1/models", 403, "blocked"],
      ]);
      expect(rows[0]?.extraData).toMatchObject({
        decision: "blocked",
        blocked_by_rule: "Plain HTTP",
      });
      expect(JSON.stringify(rows)).not.toContain(SECRET);
    },
  );

  scenario(
    "the shipping default: a row left at the database default refuses",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ permitAll: true, secrets: [secretOn(true)] });
      // Reset the column to the migration's own DEFAULT, so the flag comes
      // from the database, not from the suite's fixture default.
      await cx.db.prisma.$executeRawUnsafe(
        `UPDATE secrets SET allow_plain_http = DEFAULT WHERE id = '${cx.ids.vault}-sec-0'`,
      );
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      expectRefused(res, "127.0.0.1");
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario("the same secret allowed over http is sent", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({ permitAll: true, secrets: [secretOn(true)] });
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    expect(res.status).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-key")).toBe(SECRET);
  });

  scenario("a request carrying no credential passes untouched", async (cx) => {
    const upstream = await cx.upstream();
    // A secret for another host: nothing injects on the stub's host.
    await cx.seed({
      permitAll: true,
      secrets: [{ ...secretOn(false), hostPattern: "api.example.com" }],
    });
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/open"),
      token: cx.ids.sessionToken,
    });

    expect(res.status).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-key")).toBeUndefined();
  });

  scenario(
    "mixed: one allowed and one not allowed refuses the whole request",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        permitAll: true,
        secrets: [secretOn(true), secretOn(false, OTHER, "x-other")],
      });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      expectRefused(res, "127.0.0.1");
      // Neither went out: the allowed one is not sent alone either.
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "the query never reaches the body, the row or the warn line",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ permitAll: true, secrets: [secretOn(false)] });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models?key=secret&page=2"),
        token: cx.ids.sessionToken,
      });

      expectRefused(res, "127.0.0.1");
      expect(res.json()).toMatchObject({
        https_url: `https://127.0.0.1:${String(upstream.port)}/v1/models`,
      });
      expect(res.body).not.toContain("secret");
      expect(res.body).not.toContain("page=2");

      await gw.waitForLog("credential refused over plain http");
      expect((await gw.terminate()).code).toBe(0);
      const warn = gw
        .logs()
        .split("\n")
        .filter((l) => l.includes("credential refused over plain http"));
      expect(warn).toHaveLength(1);
      expect(warn[0]).not.toContain("?");
      expect(warn[0]).not.toContain("secret");

      const rows = await rowsOf(cx);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.path).toBe("/v1/models");
      expect(JSON.stringify(rows)).not.toContain("secret");
    },
  );

  scenario(
    "a websocket upgrade over http:// takes the same refusal",
    async (cx) => {
      const upstream = await cx.upstreamWs();
      await cx.seed({ permitAll: true, secrets: [secretOn(false)] });
      const gw = await cx.startGateway();

      // Absolute-form, with the upgrade headers: the plain-http leg of a
      // websocket (ws://), which the CONNECT path never sees.
      const res = await throughProxy(gw.origin, {
        url: `http://${upstream.authority}/socket`,
        token: cx.ids.sessionToken,
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          // The handshake's sample key, encoded here so the file holds no
          // key-shaped literal.
          "sec-websocket-key":
            Buffer.from("the sample nonce").toString("base64"),
        },
      });

      expectRefused(res, "127.0.0.1");
      expect(upstream.upgrades()).toHaveLength(0);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  // An app connection on its provider's real host. Hermetic: refused before
  // any dial. Its control, the same connection allowed over http and its key
  // sent through a local recording proxy, is heyreach.test.ts.
  scenario(
    "an app connection (heyreach): refused when not allowed",
    async (cx) => {
      await cx.seed({
        permitAll: true,
        appConnections: [
          {
            provider: "heyreach",
            credentials: { access_token: "hr-key", apiKey: "hr-key" },
            allowPlainHttp: false,
          },
        ],
      });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: "http://api.heyreach.io/api/public/auth/CheckApiKey",
        token: cx.ids.sessionToken,
      });

      expectRefused(res, "api.heyreach.io");
      expect(res.body).not.toContain("hr-key");
    },
  );
});
