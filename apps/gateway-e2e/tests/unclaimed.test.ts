import { describe, expect } from "vitest";

import { DOOR_ENV, askCheck } from "../src/api.js";
import type { WorldSpec } from "../src/fixtures.js";
import { throughMitm } from "../src/mitm.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { connectTunnel } from "../src/tunnel.js";
import { websocketUpgrade } from "../src/websocket.js";

/**
 * An unclaimed account: one an agent made by itself, whose organization
 * carries `unclaimed_until` until a person claims it.
 *
 * Its sessions send only calls that carry a credential of their own. Every
 * other call is answered by the gateway with `claim_required` and never
 * sent, on every way a call can leave: inside TLS, over plain HTTP, by the
 * gateway's address, as a WebSocket upgrade and on the open lane. The calls
 * it does send are capped by the hour. A session of an ordinary organization
 * is unchanged.
 *
 * The seeded key stands in for the Test key. It serves `/v1/*` of the stub
 * only, so one host shows both sides: a path the key serves is sent, and a
 * path it does not serve is not.
 *
 * Hermetic: the refused hosts are never looked up, so a name that cannot
 * resolve, or a real app's, costs no network.
 */

const VALUE = "e2e-unclaimed-test-key-4b7e";
const CALLS_PER_HOUR = 120;

const WORLD: WorldSpec = {
  secrets: [
    {
      hostPattern: "127.0.0.1",
      pathPattern: "/v1/*",
      headerName: "x-test-key",
      value: VALUE,
    },
  ],
  permitAll: true,
};

/** The answer for `named`, an app's name or a bare host. */
const claimRequired = (named: string, provider: string) => ({
  error: "claim_required",
  message: `${named} is not connected yet: this OneCLI account waits for your person to claim it. It ends on 9 Mar. Run \`onecli status\` for the link, or send your person the one your sign-up gave you.`,
  provider,
});

/** Seed the world, then mark its organization as the API marks a sign-up's. */
const seedUnclaimed = async (cx: Cx) => {
  await cx.seed(WORLD);
  await cx.db.prisma.organization.update({
    where: { id: cx.ids.org },
    data: { unclaimedUntil: new Date("2031-03-09T12:00:00Z") },
  });
};

describe("an unclaimed account", () => {
  scenario(
    "sends a call that carries its own key, and adds nothing to the answer",
    async (cx) => {
      const plain = await cx.upstream();
      const tls = await cx.upstreamTls();
      plain.respond({ status: 200, body: '{"ok":"plain"}' });
      tls.respond({ status: 200, body: '{"ok":"tls"}' });
      await seedUnclaimed(cx);
      const gw = await cx.startGateway();

      const overHttp = await throughProxy(gw.origin, {
        url: plain.url("/v1/get"),
        token: cx.ids.sessionToken,
      });
      const insideTls = await throughMitm(gw.origin, {
        authority: tls.authority,
        path: "/v1/get",
        token: cx.ids.sessionToken,
        caPath: gw.caPath,
      });

      expect(overHttp.status).toBe(200);
      expect(overHttp.json()).toEqual({ ok: "plain" });
      expect(overHttp.header("x-onecli-decision")).toBeUndefined();
      expect(insideTls.status).toBe(200);
      expect(insideTls.json()).toEqual({ ok: "tls" });
      expect(insideTls.header("x-onecli-decision")).toBeUndefined();
      expect(plain.requests()[0]?.header("x-test-key")).toBe(VALUE);
      expect(tls.requests()[0]?.header("x-test-key")).toBe(VALUE);
    },
  );

  scenario(
    "answers claim_required inside TLS, naming the app or the host",
    async (cx) => {
      const tls = await cx.upstreamTls();
      await seedUnclaimed(cx);
      const gw = await cx.startGateway({ env: DOOR_ENV });
      const ask = (authority: string, path: string) =>
        throughMitm(gw.origin, {
          authority,
          path,
          token: cx.ids.sessionToken,
          caPath: gw.caPath,
        });

      // A catalogue app's host, a host no app owns, and the key's own host
      // on a path the key does not serve.
      const app = await ask("api.github.com:443", "/user");
      const bare = await ask("relay.example.invalid:443", "/anything");
      const offPath = await ask(tls.authority, "/other");

      for (const res of [app, bare, offPath]) {
        expect(res.status).toBe(403);
        expect(res.header("x-onecli-decision")).toBe("claim_required");
        expect(res.header("x-should-retry")).toBe("false");
        expect(res.header("content-type")).toBe("application/json");
      }
      expect(app.json()).toEqual(claimRequired("GitHub", "github"));
      expect(bare.json()).toEqual(
        claimRequired("relay.example.invalid", "relay.example.invalid"),
      );
      expect(offPath.json()).toEqual(claimRequired("127.0.0.1", "127.0.0.1"));
      expect(tls.requests()).toHaveLength(0);

      // A check says what the real call is told, and a call the key serves
      // is still allowed.
      const checked = await askCheck(
        cx,
        gw.origin,
        "https://api.github.com/user",
      );
      expect(checked.status).toBe(200);
      expect(checked.body).toEqual({
        decision: "blocked",
        code: "claim_required",
        reason: claimRequired("GitHub", "github").message,
        app: { id: "github", name: "GitHub" },
      });
      const served = await askCheck(
        cx,
        gw.origin,
        `https://${tls.authority}/v1/get`,
      );
      expect(served.body.decision).toBe("allowed");

      // No link, no token: the answer points at `onecli status` instead.
      for (const text of [app.body, bare.body, checked.text, gw.logs()]) {
        expect(text).not.toContain("oc_claim_");
        expect(text).not.toContain("/claim");
        expect(text).not.toContain(cx.ids.sessionToken);
      }
    },
  );

  scenario("answers claim_required over plain HTTP", async (cx) => {
    const plain = await cx.upstream();
    await seedUnclaimed(cx);
    const gw = await cx.startGateway();

    const offPath = await throughProxy(gw.origin, {
      url: plain.url("/other"),
      token: cx.ids.sessionToken,
    });
    const elsewhere = await throughProxy(gw.origin, {
      method: "POST",
      url: "http://relay.example.invalid/anything",
      token: cx.ids.sessionToken,
      body: "{}",
    });

    for (const res of [offPath, elsewhere]) {
      expect(res.status).toBe(403);
      expect(res.header("x-onecli-decision")).toBe("claim_required");
    }
    expect(offPath.json()).toEqual(claimRequired("127.0.0.1", "127.0.0.1"));
    expect(elsewhere.json()).toEqual(
      claimRequired("relay.example.invalid", "relay.example.invalid"),
    );
    expect(plain.requests()).toHaveLength(0);
  });

  // An agent with no CLI calls by the gateway's address. Its vault is
  // nobody's until the claim, so a link to add the app there helps no one.
  scenario("answers claim_required by the gateway's address", async (cx) => {
    const tls = await cx.upstreamTls();
    tls.respond({ status: 200, body: '{"ok":"tls"}' });
    await seedUnclaimed(cx);
    const gw = await cx.startGateway();
    const ask = async (target: string) => {
      const res = await fetch(`${gw.origin}/r/${target}`, {
        headers: { authorization: `Bearer ${cx.ids.sessionToken}` },
      });
      return {
        status: res.status,
        decision: res.headers.get("x-onecli-decision"),
        retry: res.headers.get("x-should-retry"),
        body: await res.text(),
      };
    };

    const app = await ask("api.github.com/user");
    const bare = await ask("relay.example.invalid/anything");
    for (const res of [app, bare]) {
      expect(res.status).toBe(403);
      expect(res.decision).toBe("claim_required");
      expect(res.retry).toBe("false");
      expect(res.body).not.toContain("?add=");
      expect(res.body).not.toContain("oc_claim_");
    }
    expect(JSON.parse(app.body)).toEqual(claimRequired("GitHub", "github"));
    expect(JSON.parse(bare.body)).toEqual(
      claimRequired("relay.example.invalid", "relay.example.invalid"),
    );
    expect(tls.requests()).toHaveLength(0);

    const served = await ask(`${tls.authority}/v1/get`);
    expect(served.status).toBe(200);
    expect(served.body).toBe('{"ok":"tls"}');
    expect(tls.requests()[0]?.header("x-test-key")).toBe(VALUE);
  });

  scenario("answers claim_required to a WebSocket upgrade", async (cx) => {
    const ws = await cx.upstreamWs();
    await seedUnclaimed(cx);
    const gw = await cx.startGateway();
    const upgrade = (authority: string, path: string) =>
      websocketUpgrade(gw.origin, {
        authority,
        path,
        token: cx.ids.sessionToken,
        caPath: gw.caPath,
      });

    const elsewhere = await upgrade("ws.example.invalid:443", "/stream");
    const offPath = await upgrade(ws.authority, "/other");

    for (const res of [elsewhere, offPath]) {
      expect(res.status).toBe(403);
      expect(res.header("x-onecli-decision")).toBe("claim_required");
    }
    expect(elsewhere.json()).toEqual(
      claimRequired("ws.example.invalid", "ws.example.invalid"),
    );
    expect(offPath.json()).toEqual(claimRequired("127.0.0.1", "127.0.0.1"));
    expect(ws.upgrades()).toHaveLength(0);
  });

  scenario(
    "refuses the open lane's CONNECT, even to its key's host",
    async (cx) => {
      const tls = await cx.upstreamTls();
      await seedUnclaimed(cx);
      const gw = await cx.startGateway();

      // A tunnel carries no credential, so there is none it may open.
      for (const authority of [tls.authority, "relay.example.invalid:443"]) {
        const result = await connectTunnel(gw.origin, {
          authority,
          user: "open",
          token: cx.ids.sessionToken,
        });
        if (result.kind !== "refused") {
          result.tunnel.close();
          throw new Error(`the CONNECT to ${authority} opened`);
        }
        const host = authority.split(":")[0] ?? authority;
        expect(result.reply.status).toBe(403);
        expect(result.reply.header("x-onecli-decision")).toBe("claim_required");
        expect(result.reply.json()).toEqual(claimRequired(host, host));
      }
      expect(tls.requests()).toHaveLength(0);
    },
  );

  scenario("sends 120 calls in an hour, then answers 429", async (cx) => {
    const plain = await cx.upstream();
    await seedUnclaimed(cx);
    const gw = await cx.startGateway();
    const send = (path: string) =>
      throughProxy(gw.origin, {
        url: plain.url(path),
        token: cx.ids.sessionToken,
      });

    // A refused call is not a sent one: it spends nothing of the hour.
    expect((await send("/other")).status).toBe(403);
    for (let sent = 1; sent <= CALLS_PER_HOUR; sent += 1) {
      const res = await send("/v1/get");
      if (res.status !== 200) {
        throw new Error(`call ${String(sent)} answered ${String(res.status)}`);
      }
    }

    const past = await send("/v1/get");
    expect(past.status).toBe(429);
    expect(past.header("x-onecli-decision")).toBe("throttled");
    const retryAfter = Number(past.header("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(3600);
    expect(past.json()).toEqual({
      error: "unclaimed_rate_limited",
      message:
        "This OneCLI account waits for your person to claim it, and until then it sends 120 calls an hour. Wait, then try again. Run `onecli status` for the link, or send your person the one your sign-up gave you.",
      provider: "127.0.0.1",
    });
    expect(plain.requests()).toHaveLength(CALLS_PER_HOUR);
  });
});

describe("an ordinary organization, on the same world", () => {
  scenario("sends what its key does not serve, on every lane", async (cx) => {
    const plain = await cx.upstream();
    const tls = await cx.upstreamTls();
    await cx.seed(WORLD);
    const gw = await cx.startGateway();

    const overHttp = await throughProxy(gw.origin, {
      url: plain.url("/other"),
      token: cx.ids.sessionToken,
    });
    const insideTls = await throughMitm(gw.origin, {
      authority: tls.authority,
      path: "/other",
      token: cx.ids.sessionToken,
      caPath: gw.caPath,
    });
    expect(overHttp.status).toBe(200);
    expect(overHttp.header("x-onecli-decision")).toBeUndefined();
    expect(insideTls.status).toBe(200);
    expect(insideTls.header("x-onecli-decision")).toBeUndefined();
    expect(plain.requests()[0]?.header("x-test-key")).toBeUndefined();
    expect(tls.requests()[0]?.header("x-test-key")).toBeUndefined();

    const opened = await connectTunnel(gw.origin, {
      authority: tls.authority,
      user: "open",
      token: cx.ids.sessionToken,
    });
    expect(opened.kind).toBe("open");
    if (opened.kind === "open") opened.tunnel.close();
  });

  scenario("is not capped by the hour", async (cx) => {
    const plain = await cx.upstream();
    await cx.seed(WORLD);
    const gw = await cx.startGateway();

    for (let sent = 0; sent <= CALLS_PER_HOUR; sent += 1) {
      const res = await throughProxy(gw.origin, {
        url: plain.url("/v1/get"),
        token: cx.ids.sessionToken,
      });
      if (res.status !== 200) {
        throw new Error(`call ${String(sent)} answered ${String(res.status)}`);
      }
    }
    expect(plain.requests()).toHaveLength(CALLS_PER_HOUR + 1);
  });
});
