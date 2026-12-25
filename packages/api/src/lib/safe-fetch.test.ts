import type { LookupFunction } from "node:net";
import tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pinnedLookup, safeFetch, type AddressLookup } from "./safe-fetch";

const resolvesTo =
  (...addresses: string[]): AddressLookup =>
  async () =>
    addresses.map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));

describe("safeFetch", () => {
  it("refuses a host whose second address is private", async () => {
    const res = await safeFetch(
      "https://idp.example.com/metadata",
      resolvesTo("93.184.216.34", "10.0.0.5"),
    );
    expect(res).toEqual({
      ok: false,
      reason: "URL resolves to a private address",
    });
  });

  it.each([
    ["198.18.0.1", "benchmark range"],
    ["224.0.0.1", "multicast"],
    ["255.255.255.255", "broadcast"],
    ["fe80::1", "IPv6 link-local"],
    ["::ffff:127.0.0.1", "v4-mapped loopback"],
  ])("refuses %s (%s)", async (address) => {
    const res = await safeFetch(
      "https://idp.example.com/metadata",
      resolvesTo(address),
    );
    expect(res).toEqual({
      ok: false,
      reason: "URL resolves to a private address",
    });
  });

  it("refuses a POST to a host that resolves to a private address", async () => {
    const res = await safeFetch(
      "https://token.example.com/oauth2/token",
      resolvesTo("169.254.169.254"),
      { method: "POST", body: new URLSearchParams({ code: "c" }) },
    );
    expect(res).toEqual({
      ok: false,
      reason: "URL resolves to a private address",
    });
  });

  it("refuses plain http before any lookup", async () => {
    const lookup: AddressLookup = async () => {
      throw new Error("must not resolve");
    };
    const res = await safeFetch("http://idp.example.com/metadata", lookup);
    expect(res).toEqual({ ok: false, reason: "Only https URLs are allowed" });
  });

  describe("the connection", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("opens its socket with the lookup pinned to the checked address", async () => {
      let socketOptions: tls.ConnectionOptions | undefined;
      const isOptions = (value: unknown): value is tls.ConnectionOptions =>
        typeof value === "object" && value !== null;
      vi.spyOn(tls, "connect").mockImplementation((...args: unknown[]) => {
        const [first] = args;
        if (isOptions(first)) socketOptions = first;
        throw new Error("no network in tests");
      });

      const res = await safeFetch(
        "https://idp.example.com/metadata",
        resolvesTo("93.184.216.34"),
      );

      expect(res).toEqual({ ok: false, reason: "Request failed or timed out" });
      expect(socketOptions?.servername).toBe("idp.example.com");
      const lookup: LookupFunction | undefined = socketOptions?.lookup;
      expect(lookup).toBeTypeOf("function");
      const answer = await new Promise((resolve) =>
        lookup?.("idp.example.com", {}, (err, address, family) =>
          resolve({ err, address, family }),
        ),
      );
      expect(answer).toEqual({
        err: null,
        address: "93.184.216.34",
        family: 4,
      });
    });
  });

  it("answers an unresolvable host as unresolvable", async () => {
    const res = await safeFetch("https://nowhere.example.com", resolvesTo());
    expect(res).toEqual({ ok: false, reason: "Hostname does not resolve" });
  });
});

describe("pinnedLookup", () => {
  it("answers every lookup with the address that was checked", async () => {
    const lookup = pinnedLookup({ address: "93.184.216.34", family: 4 });
    const single = await new Promise((resolve) =>
      lookup("rebound.example.com", {}, (err, address, family) =>
        resolve({ err, address, family }),
      ),
    );
    expect(single).toEqual({ err: null, address: "93.184.216.34", family: 4 });

    const all = await new Promise((resolve) =>
      lookup("rebound.example.com", { all: true }, (err, addresses) =>
        resolve({ err, addresses }),
      ),
    );
    expect(all).toEqual({
      err: null,
      addresses: [{ address: "93.184.216.34", family: 4 }],
    });
  });
});
