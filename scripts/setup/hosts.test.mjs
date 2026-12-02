import { test } from "node:test";
import assert from "node:assert/strict";

import { hostForUrl, isIPv6Bind, localProbeHost, plainHost } from "./hosts.mjs";

test("hostForUrl brackets an IPv6 literal once, and leaves the rest", () => {
  assert.equal(hostForUrl("2001:db8::20"), "[2001:db8::20]");
  assert.equal(hostForUrl("[2001:db8::20]"), "[2001:db8::20]");
  assert.equal(hostForUrl("::1"), "[::1]");
  assert.equal(hostForUrl("172.17.0.1"), "172.17.0.1");
  assert.equal(hostForUrl("onecli.example"), "onecli.example");
  // A URL built from it parses, which the unbracketed form does not.
  assert.equal(
    new URL(`http://${hostForUrl("2001:db8::20")}:10256/`).port,
    "10256",
  );
  assert.throws(() => new URL("http://2001:db8::20:10256/"));
});

test("localProbeHost answers a wildcard on loopback, in its own family", () => {
  assert.equal(localProbeHost("0.0.0.0"), "127.0.0.1");
  assert.equal(localProbeHost("::"), "::1");
  assert.equal(localProbeHost("[::]"), "::1");
  assert.equal(localProbeHost("[2001:db8::20]"), "2001:db8::20");
  assert.equal(localProbeHost("172.17.0.1"), "172.17.0.1");
});

test("plainHost and isIPv6Bind read either spelling", () => {
  assert.equal(plainHost("[::1]"), "::1");
  assert.equal(plainHost("127.0.0.1"), "127.0.0.1");
  assert.equal(isIPv6Bind("2001:db8::20"), true);
  assert.equal(isIPv6Bind("[2001:db8::20]"), true);
  assert.equal(isIPv6Bind("172.17.0.1"), false);
  assert.equal(isIPv6Bind("localhost"), false);
});
