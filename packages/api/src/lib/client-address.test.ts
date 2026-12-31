import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The address the request limit counts a caller under when the build gives
 * no reader of its own: the connection's, and a listed proxy's
 * forwarded-for.
 *
 * The peer header stands for what the api-server sets from the connection
 * (`apps/api-server/src/app.ts`, after dropping every client copy).
 */

import { clientAddress, countedAddress } from "./client-address";
import { PEER_ADDRESS_HEADER } from "./auth-peer-address";

const addressFor = async (headers: Record<string, string>) => {
  const app = new Hono();
  app.get("/", (c) => c.text(clientAddress(c)));
  return (await app.request("/", { headers })).text();
};

afterEach(() => {
  delete process.env.ONECLI_TRUSTED_PROXIES;
});

describe("clientAddress, self-hosted", () => {
  it("is the connection's address when nothing else is sent", async () => {
    expect(await addressFor({ [PEER_ADDRESS_HEADER]: "198.51.100.7" })).toBe(
      "198.51.100.7",
    );
  });

  it("ignores a forged forwarded-for and viewer address with no trusted proxy", async () => {
    const { logger } = await import("./logger");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    expect(
      await addressFor({
        [PEER_ADDRESS_HEADER]: "198.51.100.7",
        "x-forwarded-for": "203.0.113.9",
        "cloudfront-viewer-address": "192.0.2.1:443",
      }),
    ).toBe("198.51.100.7");
    await addressFor({
      [PEER_ADDRESS_HEADER]: "198.51.100.8",
      "x-forwarded-for": "203.0.113.9",
    });
    // Once per process, a structured line with the peer as a field, naming
    // the setting that fixes it.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({
      peer: "198.51.100.7",
      setting: "ONECLI_TRUSTED_PROXIES",
    });
    expect(String(warn.mock.calls[0]?.[1])).toContain("ONECLI_TRUSTED_PROXIES");
    warn.mockRestore();
  });

  it("with no address at all answers unknown, and says why once", async () => {
    // A fresh copy of the module: the line is written once for a process.
    vi.resetModules();
    const { logger } = await import("./logger");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const fresh = await import("./client-address");
    const app = new Hono();
    app.get("/", (c) => c.text(fresh.clientAddress(c)));
    const calls: Record<string, string>[] = [
      {},
      { "x-forwarded-for": "203.0.113.9" },
      {},
    ];
    for (const headers of calls) {
      expect(await (await app.request("/", { headers })).text()).toBe(
        "unknown",
      );
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({ header: PEER_ADDRESS_HEADER });
    expect(String(warn.mock.calls[0]?.[1])).toContain("counted together");
    // A caller with an address is not part of it.
    expect(
      await (
        await app.request("/", {
          headers: { [PEER_ADDRESS_HEADER]: "198.51.100.7" },
        })
      ).text(),
    ).toBe("198.51.100.7");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("unset, believes a proxy on this host: loopback", async () => {
    for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect(
        await addressFor({
          [PEER_ADDRESS_HEADER]: peer,
          "x-forwarded-for": "203.0.113.9",
        }),
      ).toBe("203.0.113.9");
    }
  });

  it("set to none, believes no proxy, loopback included", async () => {
    process.env.ONECLI_TRUSTED_PROXIES = "none";
    expect(
      await addressFor({
        [PEER_ADDRESS_HEADER]: "127.0.0.1",
        "x-forwarded-for": "203.0.113.9",
      }),
    ).toBe("127.0.0.1");
  });

  it("set to a list, the list replaces the default", async () => {
    process.env.ONECLI_TRUSTED_PROXIES = "10.0.0.0/8";
    expect(
      await addressFor({
        [PEER_ADDRESS_HEADER]: "127.0.0.1",
        "x-forwarded-for": "203.0.113.9",
      }),
    ).toBe("127.0.0.1");
  });

  it("ignores forwarded-for from a connection that is not a listed proxy", async () => {
    process.env.ONECLI_TRUSTED_PROXIES = "10.0.0.0/8";
    expect(
      await addressFor({
        [PEER_ADDRESS_HEADER]: "198.51.100.7",
        "x-forwarded-for": "203.0.113.9",
      }),
    ).toBe("198.51.100.7");
  });

  it("takes the address a listed proxy saw: the rightmost hop, not the caller's own", async () => {
    process.env.ONECLI_TRUSTED_PROXIES = "10.0.0.0/8, 192.0.2.5";
    expect(
      await addressFor({
        [PEER_ADDRESS_HEADER]: "10.1.2.3",
        "x-forwarded-for": "203.0.113.9, 198.51.100.44",
      }),
    ).toBe("198.51.100.44");
    expect(
      await addressFor({
        [PEER_ADDRESS_HEADER]: "::ffff:192.0.2.5",
        "x-forwarded-for": "198.51.100.45",
      }),
    ).toBe("198.51.100.45");
  });

  it("a listed proxy that sends no usable hop counts as itself", async () => {
    process.env.ONECLI_TRUSTED_PROXIES = "10.0.0.0/8";
    expect(
      await addressFor({
        [PEER_ADDRESS_HEADER]: "10.1.2.3",
        "x-forwarded-for": "not an address",
      }),
    ).toBe("10.1.2.3");
  });

  it("a list entry that is not an address trusts nothing", async () => {
    process.env.ONECLI_TRUSTED_PROXIES = "*, 0.0.0.0/99, everyone";
    expect(
      await addressFor({
        [PEER_ADDRESS_HEADER]: "198.51.100.7",
        "x-forwarded-for": "203.0.113.9",
      }),
    ).toBe("198.51.100.7");
  });

  it("with no connection address it is unknown, whatever the caller says", async () => {
    expect(await addressFor({ "x-forwarded-for": "203.0.113.9" })).toBe(
      "unknown",
    );
  });
});

describe("countedAddress", () => {
  it("counts an IPv4 address as itself, mapped or not", () => {
    expect(countedAddress("198.51.100.7")).toBe("198.51.100.7");
    expect(countedAddress("::ffff:198.51.100.7")).toBe("198.51.100.7");
    expect(countedAddress("::FFFF:198.51.100.7")).toBe("198.51.100.7");
  });

  // A machine is commonly given a whole /64: every address of it is one
  // caller, or a limit on each would be no limit.
  it("counts every address of one IPv6 /64 as one", () => {
    const one = countedAddress("2001:db8:1:2::1");
    expect(one).toBe("2001:db8:1:2::/64");
    for (const same of [
      "2001:db8:1:2::2",
      "2001:db8:1:2:ffff:ffff:ffff:ffff",
      "2001:0db8:0001:0002:0000:0000:0000:0001",
      "2001:DB8:1:2::ABCD",
      "2001:db8:1:2::1%eth0",
    ]) {
      expect(countedAddress(same), same).toBe(one);
    }
  });

  it("tells one /64 from the next", () => {
    expect(countedAddress("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(countedAddress("2001:db8:1:3::1")).not.toBe(
      countedAddress("2001:db8:1:2::1"),
    );
  });

  it("reads the groups `::` leaves out, wherever it stands", () => {
    expect(countedAddress("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(countedAddress("::1")).toBe("0:0:0:0::/64");
    expect(countedAddress("::")).toBe("0:0:0:0::/64");
    expect(countedAddress("fe80::")).toBe("fe80:0:0:0::/64");
    expect(countedAddress("2001:db8:1:2:3:4:5::")).toBe("2001:db8:1:2::/64");
    // An IPv4 tail is two groups, and never among the first four.
    expect(countedAddress("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
    expect(countedAddress("64:ff9b:1:2:3:4:192.0.2.1")).toBe(
      "64:ff9b:1:2::/64",
    );
  });

  it("returns what is not an address as it is", () => {
    expect(countedAddress("unknown")).toBe("unknown");
    expect(countedAddress("")).toBe("");
    expect(countedAddress("2001:db8:::1")).toBe("2001:db8:::1");
  });
});
