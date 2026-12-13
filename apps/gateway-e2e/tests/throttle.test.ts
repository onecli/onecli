import { describe, expect } from "vitest";

import {
  plainProxyGet,
  proxyHeaderV4,
  rawExchange,
} from "../src/proxy-protocol.js";
import { openWireSession } from "../src/pg-wire.js";
import { throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";
import { endSession } from "../src/session.js";

/**
 * Repeated bad proxy credentials from one client address block that
 * address: 20 refusals in 60 seconds, then a 429 for 5 minutes with no
 * lookup. The PROXY protocol header picks the client address, so one
 * gateway can be called from several.
 */

const REQUIRED = { GATEWAY_PROXY_PROTOCOL: "required" };

/** One proxy request from `client`, the raw reply. */
const from = async (
  port: number,
  client: string,
  url: string,
  token: string,
): Promise<string> => {
  const { reply } = await rawExchange(
    port,
    Buffer.concat([proxyHeaderV4(client, 40_100), plainProxyGet(url, token)]),
  );
  return reply;
};

const statusOf = (reply: string): number =>
  Number(/^HTTP\/1\.1 (\d{3})/.exec(reply)?.[1] ?? 0);

const headerOf = (reply: string, name: string): string | undefined => {
  const head = reply.split("\r\n\r\n")[0] ?? "";
  const line = head
    .split("\r\n")
    .find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line?.slice(name.length + 1).trim();
};

/** The reply with its Date header dropped: the rest must match byte for byte. */
const withoutDate = (reply: string): string =>
  reply
    .split("\r\n")
    .filter((l) => !l.toLowerCase().startsWith("date:"))
    .join("\r\n");

describe("the bad-credential throttle", () => {
  scenario(
    "a 407 challenge is not a guess, but a malformed credential is",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });
      const url = upstream.url("/v1/models");
      const host = new URL(url).host;
      const client = "198.51.100.7";
      const challenge = async (method: string, auth = "") => {
        const { reply } = await rawExchange(
          gw.port,
          Buffer.concat([
            proxyHeaderV4(client, 40_100),
            Buffer.from(
              `${method} HTTP/1.1\r\nHost: ${host}\r\n${auth}Connection: close\r\n\r\n`,
            ),
          ]),
        );
        expect(statusOf(reply)).toBe(407);
        expect(headerOf(reply, "proxy-authenticate")).toMatch(/^Basic /);
      };

      // An explicitly empty header counts. An absent one does not.
      for (let i = 0; i < 18; i++) {
        expect(statusOf(await from(gw.port, client, url, "tok_bad"))).toBe(407);
      }
      await challenge(`CONNECT ${host}`, "Proxy-Authorization:\r\n");
      await challenge(`CONNECT ${host}`);
      await challenge(`GET ${url}`);
      expect(upstream.requests()).toHaveLength(0);
      const valid = () => from(gw.port, client, url, cx.ids.sessionToken);
      expect(statusOf(await valid())).toBe(200);

      // A success doesn't reset the count. The bad header is guess twenty.
      await challenge(`GET ${url}`, "Proxy-Authorization: Basic !\r\n");
      expect(statusOf(await valid())).toBe(429);
      expect(upstream.requests()).toHaveLength(1);

      // Drain the log pipe before counting the two challenges and two bad headers.
      expect((await gw.terminate()).code).toBe(0);
      expect(gw.logs().split('"kind":"missing"').length - 1).toBe(4);
    },
  );

  scenario(
    "21 bad tokens from one address: 20 times 407, then 429; another address is not blocked",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });
      const url = upstream.url("/v1/models");

      const statuses: number[] = [];
      for (let i = 0; i < 20; i++) {
        statuses.push(
          statusOf(await from(gw.port, "198.51.100.7", url, `tok_bad_${i}`)),
        );
      }
      expect(statuses).toEqual(Array<number>(20).fill(407));

      const blocked = await from(gw.port, "198.51.100.7", url, "tok_bad_x");
      expect(statusOf(blocked)).toBe(429);
      expect(Number(headerOf(blocked, "retry-after"))).toBeGreaterThan(0);
      expect(headerOf(blocked, "x-onecli-decision")).toBe("throttled");

      // A good credential from the blocked address is not checked either:
      // holding one good token does not lift the block.
      const good = await from(
        gw.port,
        "198.51.100.7",
        url,
        cx.ids.sessionToken,
      );
      expect(statusOf(good)).toBe(429);

      // Another address goes on to the usual check.
      expect(
        statusOf(await from(gw.port, "198.51.100.8", url, "tok_bad_y")),
      ).toBe(407);
      expect(
        statusOf(await from(gw.port, "198.51.100.8", url, cx.ids.sessionToken)),
      ).toBe(200);
      expect(upstream.requests()).toHaveLength(1);

      // The log names the kind and the address, never a token.
      expect(gw.logs()).toContain("address blocked after repeated refusals");
      expect(gw.logs()).toContain("198.51.100.7");
      expect(gw.logs()).toContain('"kind":"throttled"');
      expect(gw.logs()).not.toContain("tok_bad_");
    },
  );

  scenario(
    "five kinds of bad credential get the same 407, byte for byte",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });
      const url = upstream.url("/v1/models");

      const kinds = [
        "tok_unknown_token",
        "oc_agent_nosuchid_0000000000000000000000000000",
        "oc_key_somebody_0000000000000000",
        "not-a-token-at-all",
      ];
      const replies = await Promise.all(
        kinds.map((token, i) =>
          from(gw.port, `198.51.100.${20 + i}`, url, token),
        ),
      );
      for (const reply of replies) {
        expect(statusOf(reply)).toBe(407);
        expect(headerOf(reply, "x-onecli-decision")).toBe("unauthenticated");
      }
      const first = withoutDate(replies[0] ?? "");
      for (const reply of replies.slice(1)) {
        expect(withoutDate(reply)).toBe(first);
      }
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  /**
   * The database door counts in the same count. Its logins fail before any
   * database is reached, so no database runs here.
   */
  const NOT_ACCEPTED = "login refused: the OneCLI token was not accepted";
  const TOO_MANY = "login refused: too many refused OneCLI tokens";

  /** One database login from this machine: what the gateway said. */
  const login = (port: number, token: string): Promise<string> =>
    openWireSession({ port, user: "any-connection", token }).then(
      (session) => {
        session.close();
        return "logged in";
      },
      (error: unknown) =>
        error instanceof Error ? error.message : String(error),
    );

  scenario(
    "21 guessed tokens at the database door: 20 refused, then the address is blocked on both doors",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway();
      // The session's own token id with another secret: a guess.
      const real = cx.ids.sessionToken;
      const guess = real.slice(0, real.lastIndexOf("_") + 1) + "A".repeat(43);

      const answers: string[] = [];
      for (let i = 0; i < 21; i += 1) answers.push(await login(gw.port, guess));
      for (const answer of answers.slice(0, 20)) {
        expect(answer).toContain(NOT_ACCEPTED);
      }
      expect(answers[20]).toContain(TOO_MANY);

      // Blocked before the token is asked for: the right one is not looked
      // at either.
      expect(await login(gw.port, real)).toContain(TOO_MANY);
      // One count for the address: the proxy's door refuses it too.
      const proxied = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: real,
      });
      expect(proxied.status).toBe(429);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "an ended session's own token at the database door never blocks the address",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway();
      await endSession(cx.db.prisma, cx.ids.session);

      // Not a guess: the id and the secret are right, the session is over.
      // It is told so, in the HTTP doors' words, every time.
      for (let i = 0; i < 25; i += 1) {
        const answer = await login(gw.port, cx.ids.sessionToken);
        expect(answer).toContain(
          "login refused: This agent session has ended or run out. OneCLI closed the connection.",
        );
      }
      // Each one is written down by its kind, as at the proxy's door. The
      // gateway writes the line before it answers, but its output reaches
      // this process through a pipe, and nothing orders that pipe against
      // the socket the answer came on. Count once the gateway has exited:
      // its whole output is read by then.
      expect((await gw.terminate()).code).toBe(0);
      const written = gw.logs().split('"kind":"stopped"').length - 1;
      expect(written).toBe(25);
    },
  );
});
