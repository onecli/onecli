import { describe, expect } from "vitest";

import {
  plainProxyGet,
  proxyHeaderV4,
  rawExchange,
} from "../src/proxy-protocol.js";
import { scenario } from "../src/scenario.js";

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
    "21 bad tokens from one address: 20 times 407, then 429; another address is not blocked",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed();
      const gw = await cx.startGateway({ env: REQUIRED });
      const url = upstream.url("/v1/models");

      const statuses: number[] = [];
      for (let i = 0; i < 20; i++) {
        statuses.push(
          statusOf(await from(gw.port, "198.51.100.7", url, `aoc_bad_${i}`)),
        );
      }
      expect(statuses).toEqual(Array<number>(20).fill(407));

      const blocked = await from(gw.port, "198.51.100.7", url, "aoc_bad_x");
      expect(statusOf(blocked)).toBe(429);
      expect(Number(headerOf(blocked, "retry-after"))).toBeGreaterThan(0);
      expect(headerOf(blocked, "x-onecli-decision")).toBe("throttled");

      // A good credential from the blocked address is not checked either:
      // holding one good token does not lift the block.
      const good = await from(gw.port, "198.51.100.7", url, cx.ids.agentToken);
      expect(statusOf(good)).toBe(429);

      // Another address goes on to the usual check.
      expect(
        statusOf(await from(gw.port, "198.51.100.8", url, "aoc_bad_y")),
      ).toBe(407);
      expect(
        statusOf(await from(gw.port, "198.51.100.8", url, cx.ids.agentToken)),
      ).toBe(200);
      expect(upstream.requests()).toHaveLength(1);

      // The log names the kind and the address, never a token.
      expect(gw.logs()).toContain("address blocked after repeated refusals");
      expect(gw.logs()).toContain("198.51.100.7");
      expect(gw.logs()).toContain('"kind":"throttled"');
      expect(gw.logs()).not.toContain("aoc_bad_");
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
        "aoc_unknown_token",
        "oc_agent_nosuchid_0000000000000000000000000000",
        "oc_key_somebody_0000000000000000",
        "oc_connect_vault_0000000000000000",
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
});
