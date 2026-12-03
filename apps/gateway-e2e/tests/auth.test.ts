import { describe, expect, vi } from "vitest";

import { connectThroughProxy, throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

describe("proxy authentication", () => {
  scenario(
    "rejects an unknown agent token on the absolute-form path",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: "aoc_not_a_real_token",
      });

      expect(res.status).toBe(407);
      expect(res.header("proxy-authenticate")).toContain("Basic");
      expect(res.header("x-onecli-decision")).toBe("unauthenticated");
      // Rejection must happen before egress, not after.
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario("rejects an unknown agent token on CONNECT", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed();
    const gw = await cx.startGateway();

    // CONNECT resolves separately from the absolute-form path, and the two have
    // drifted before — pin them independently so a future unification is visible.
    const res = await connectThroughProxy(gw.origin, upstream.authority, {
      token: "aoc_not_a_real_token",
    });

    expect(res.status).toBe(407);
    expect(upstream.requests()).toHaveLength(0);
  });

  scenario("refuses an untokened tunnel outright", async (cx) => {
    // The egress-lockdown boundary's gateway half: an untokened tunnel is
    // UNGOVERNED — no policy, no injection, no audit — so the gateway
    // unconditionally refuses it rather than open a relay. This test is THE
    // pin of that 407 posture — the only automated guard on it.
    const upstream = await cx.upstream();
    await cx.seed();
    const gw = await cx.startGateway();

    const connect = await connectThroughProxy(gw.origin, upstream.authority);
    expect(connect.status).toBe(407);

    // BOTH proxy paths, not just CONNECT: an absolute-form `GET
    // http://host/…` reaches an arbitrary host the same way, so the guard
    // must refuse it too (it did not, before step 13 — a plain-HTTP open
    // relay hid behind the CONNECT-only guard).
    const absolute = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
    });
    expect(absolute.status).toBe(407);

    // Refused before egress on either path: nothing reached the upstream.
    expect(upstream.requests()).toHaveLength(0);

    // And a TOKENED request still opens — the guard gates anonymity, not
    // agents (the whole hosted path depends on this arm staying open).
    const tokened = await connectThroughProxy(gw.origin, upstream.authority, {
      token: cx.ids.agentToken,
    });
    expect(tokened.status).toBe(200);
  });

  scenario(
    "an empty or null-looking token never resolves to an agent that holds no token",
    async (cx) => {
      // An agent connected the new way has no old token, so its
      // `access_token` is NULL. Nothing a caller can put in the token slot
      // may reach it, on either proxy path.
      const upstream = await cx.upstream();
      await cx.seed();
      const tokenless = `${cx.ids.agent}-tokenless`;
      await cx.db.prisma.agent.create({
        data: {
          id: tokenless,
          workspaceId: cx.ids.workspace,
          name: tokenless,
          identifier: tokenless,
        },
      });
      const gw = await cx.startGateway();

      // The agent from before, in the same vault, still gets through. Asked
      // first: the 20 refusals below block this address (the throttle).
      const tokened = await connectThroughProxy(gw.origin, upstream.authority, {
        token: cx.ids.agentToken,
      });
      expect(tokened.status).toBe(200);

      const basic = (pair: string): string =>
        `Basic ${Buffer.from(pair).toString("base64")}`;
      // No token at all, in each shape the gateway parses. The front door
      // refuses these itself, before any lookup.
      const empty = [basic(":"), basic(""), "Basic", "Bearer "];
      // A token that is not one. These reach the lookup, which finds no
      // agent: a NULL column matches nothing.
      const guesses = [
        // The older shape: the token in the username slot.
        basic("x:"),
        basic(" : "),
        // What a client that prints a missing value would send.
        basic("x:null"),
        basic("x:NULL"),
        basic("x:undefined"),
        // The agent's own id and name are not a token.
        basic(`x:${tokenless}`),
      ];
      for (const proxyAuthorization of [...empty, ...guesses]) {
        const connect = await connectThroughProxy(
          gw.origin,
          upstream.authority,
          { proxyAuthorization },
        );
        expect(connect.status, `CONNECT ${proxyAuthorization}`).toBe(407);
        const absolute = await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          headers: { "proxy-authorization": proxyAuthorization },
        });
        expect(absolute.status, `GET ${proxyAuthorization}`).toBe(407);
      }
      expect(upstream.requests()).toHaveLength(0);

      // Each guard alone. The gateway logs which one refused: the front
      // door ("no agent token") or the lookup ("invalid agent token").
      // An empty token that reached the lookup would be counted there, so
      // removing the front door check fails here by itself. The lookup by
      // itself is pinned in the gateway's tokenless_agent_pg_test.
      const count = (needle: string): number =>
        gw.logs().split(needle).length - 1;
      await vi.waitFor(
        () => {
          expect({
            connectNoToken: count("CONNECT rejected: no agent token"),
            proxyNoToken: count("HTTP proxy rejected: no agent token"),
            connectInvalid: count("CONNECT rejected: invalid agent token"),
            proxyInvalid: count("HTTP proxy rejected: invalid agent token"),
          }).toEqual({
            connectNoToken: empty.length,
            proxyNoToken: empty.length,
            connectInvalid: guesses.length,
            proxyInvalid: guesses.length,
          });
        },
        { timeout: 10_000, interval: 100 },
      );
    },
  );
});
