import { describe, expect, it } from "vitest";
import { sessionGatewaySchema } from "./agent-sessions";

// The one shape the gateway takes in every answer that hands out a session
// token. A scheme other than http or https would hand an agent a proxy URL
// it cannot use.
describe("sessionGatewaySchema", () => {
  it("takes http and https", () => {
    for (const scheme of ["http", "https"] as const) {
      expect(
        sessionGatewaySchema.safeParse({
          address: "gateway.example.test:443",
          scheme,
        }).success,
      ).toBe(true);
    }
  });

  it("refuses any other scheme", () => {
    for (const scheme of ["", "tls", "HTTPS", "socks5", "https://"]) {
      expect(
        sessionGatewaySchema.safeParse({
          address: "gateway.example.test:443",
          scheme,
        }).success,
        scheme,
      ).toBe(false);
    }
  });
});
