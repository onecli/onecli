import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { getIp } from "better-auth/api";
import {
  CALLER_ADDRESS_HEADERS,
  PEER_ADDRESS_HEADER,
  peerAddressMiddleware,
  withPeerAddress,
} from "./auth-peer-address";
import { createOnpremAuth } from "./better-auth";

/**
 * Which address better-auth counts a sign-in request under, with our real
 * configuration and the request step the api-server runs before the auth
 * handler. The rate limiter keys every bucket on exactly this value.
 */

const auth = createOnpremAuth({
  secret: "test-better-auth-secret-test-better-auth-secret",
  baseURL: "http://localhost:10256",
});

const request = (headers: Record<string, string> = {}) =>
  new Request("http://localhost:10256/auth/sign-in/email", {
    method: "POST",
    headers,
  });

/** The address better-auth resolves, as the api-server hands it the request. */
const countedAs = (
  peer: string | undefined,
  headers: Record<string, string> = {},
) => getIp(withPeerAddress(request(headers), peer), auth.options);

describe("each caller is counted by its own address", () => {
  it("reads the caller's address from a forwarded-for header, then from ours", () => {
    expect(auth.options.advanced?.ipAddress?.ipAddressHeaders).toEqual([
      "x-forwarded-for",
      PEER_ADDRESS_HEADER,
    ]);
  });

  it("counts two direct callers apart, by their connections", () => {
    expect(countedAs("198.51.100.7")).toBe("198.51.100.7");
    expect(countedAs("198.51.100.8")).toBe("198.51.100.8");
  });

  it("control: without the request step, direct callers have no address of their own", () => {
    // In production this is the one shared bucket. Under test better-auth
    // answers 127.0.0.1 for every caller instead: the same collapse.
    expect(getIp(request(), auth.options)).toBe(getIp(request(), auth.options));
    expect(getIp(request(), auth.options)).not.toBe("198.51.100.7");
  });

  it("ignores a peer address the client sent itself", () => {
    const forged = { [PEER_ADDRESS_HEADER]: "203.0.113.99" };
    expect(countedAs("198.51.100.7", forged)).toBe("198.51.100.7");
    // Two forged addresses from one connection are one caller.
    expect(
      countedAs("198.51.100.7", { [PEER_ADDRESS_HEADER]: "203.0.113.1" }),
    ).toBe(countedAs("198.51.100.7", { [PEER_ADDRESS_HEADER]: "203.0.113.2" }));
  });

  it("control: keeping the client's copy lets it choose its address", () => {
    const forged = request({ [PEER_ADDRESS_HEADER]: "203.0.113.99" });
    expect(getIp(forged, auth.options)).toBe("203.0.113.99");
  });

  it("still counts a proxied caller by the proxy's single forwarded-for address", () => {
    // A proxy in front (an ingress, nginx) is the connection; the caller is
    // what it forwards. Unchanged from before.
    expect(countedAs("10.0.0.2", { "x-forwarded-for": "198.51.100.20" })).toBe(
      "198.51.100.20",
    );
    expect(countedAs("10.0.0.2", { "x-forwarded-for": "198.51.100.21" })).toBe(
      "198.51.100.21",
    );
  });

  it("control: order flipped, a request with both headers resolves to the peer", () => {
    const flipped = {
      ...auth.options,
      advanced: {
        ...auth.options.advanced,
        ipAddress: { ipAddressHeaders: [...CALLER_ADDRESS_HEADERS].reverse() },
      },
    };
    const both = withPeerAddress(
      request({ "x-forwarded-for": "198.51.100.20" }),
      "10.0.0.2",
    );
    expect(getIp(both, flipped)).toBe("10.0.0.2");
  });

  it("falls back to the connection when the forwarded-for header is not one address", () => {
    expect(
      countedAs("198.51.100.7", {
        "x-forwarded-for": "203.0.113.1, 203.0.113.2",
      }),
    ).toBe("198.51.100.7");
  });

  it("carries a sign-in's JSON body through to the auth handler", async () => {
    const sent = { email: "walk@example.invalid", password: "not-a-real-one" };
    const forwarded = withPeerAddress(
      new Request("http://localhost:10256/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sent),
      }),
      "198.51.100.7",
    );
    expect(forwarded.method).toBe("POST");
    expect(forwarded.headers.get("content-type")).toBe("application/json");
    expect(await forwarded.json()).toEqual(sent);
  });
});

describe("the api-server's peer step, on every request", () => {
  /** A server with the step in front of a route that reports the header. */
  const serverWith = (peer: string | undefined) => {
    const app = new Hono();
    app.use(
      "*",
      peerAddressMiddleware(() => peer),
    );
    app.all("*", (c) => c.text(c.req.header(PEER_ADDRESS_HEADER) ?? "none"));
    return app;
  };

  it("sets the connection's address on a /v2 call, over a copy the client sent", async () => {
    const res = await serverWith("198.51.100.7").request(
      "/v2/agent-session-requests",
      {
        method: "POST",
        headers: { [PEER_ADDRESS_HEADER]: "203.0.113.99" },
      },
    );
    expect(await res.text()).toBe("198.51.100.7");
  });

  it("with no connection address it drops the client's copy and sets none", async () => {
    const res = await serverWith(undefined).request("/v1/health", {
      headers: { [PEER_ADDRESS_HEADER]: "203.0.113.99" },
    });
    expect(await res.text()).toBe("none");
  });
});
