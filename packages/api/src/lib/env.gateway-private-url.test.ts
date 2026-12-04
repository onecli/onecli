import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getGatewayPrivateUrl } from "./env";
import { gatewayHttpOrigin } from "./public-origins";

/**
 * Where the api may send `GATEWAY_INTERNAL_SECRET`. The rule under test: an
 * address the operator named as internal, or a gateway on this machine, and
 * never the public gateway address.
 */
const KEYS = [
  "GATEWAY_INTERNAL_URL",
  "ONECLI_EXTERNAL_URL",
  "APP_URL",
  "NEXT_PUBLIC_APP_URL",
  "API_URL",
  "NEXT_PUBLIC_API_URL",
  "GATEWAY_API_URL",
  "NEXT_PUBLIC_GATEWAY_API_URL",
  "GATEWAY_BASE_URL",
  "ONECLI_BIND_HOST",
  "ONECLI_GATEWAY_PORT",
] as const;

describe("getGatewayPrivateUrl", () => {
  const orig: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of KEYS) {
      orig[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of KEYS) {
      if (orig[key] === undefined) delete process.env[key];
      else process.env[key] = orig[key];
    }
  });

  it("is the address the operator named as internal", () => {
    process.env.GATEWAY_INTERNAL_URL = "http://gateway:10255";
    process.env.ONECLI_EXTERNAL_URL = "https://onecli.example";
    expect(getGatewayPrivateUrl()).toBe("http://gateway:10255");
  });

  it("is a gateway on this machine when nothing was named", () => {
    const local = getGatewayPrivateUrl();
    expect(local).toBe(gatewayHttpOrigin());
    expect(new URL(local ?? "").hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  });

  it("is nothing for a public gateway address, so the secret never goes there", () => {
    for (const set of [
      { ONECLI_EXTERNAL_URL: "https://onecli.example" },
      { GATEWAY_API_URL: "https://gw.onecli.example" },
      // A name that only starts like a local one is not local.
      { GATEWAY_API_URL: "https://localhost.evil.example" },
      { GATEWAY_API_URL: "https://127.0.0.1.evil.example" },
      // Another address of this host is not this machine's loopback.
      { ONECLI_EXTERNAL_URL: "http://172.17.0.1:10254" },
    ]) {
      for (const key of KEYS) delete process.env[key];
      Object.assign(process.env, set);
      expect(getGatewayPrivateUrl(), JSON.stringify(set)).toBeNull();
    }
  });

  it("never takes a gateway address from the bind host", () => {
    // The bind is a listen address only: the gateway stays on this machine.
    process.env.ONECLI_BIND_HOST = "172.17.0.1";
    expect(getGatewayPrivateUrl()).toBe(gatewayHttpOrigin());
    expect(new URL(getGatewayPrivateUrl() ?? "").hostname).toBe("localhost");
  });

  it("treats a blank internal address as not named", () => {
    process.env.GATEWAY_INTERNAL_URL = "   ";
    process.env.GATEWAY_API_URL = "https://gw.onecli.example";
    expect(getGatewayPrivateUrl()).toBeNull();
  });
});
