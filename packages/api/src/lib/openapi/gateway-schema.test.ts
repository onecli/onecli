import { describe, expect, it } from "vitest";
import { gatewaySchema } from "./agents";

// The one shape every agent answer's gateway takes. A scheme other than
// http or https would hand an agent a proxy URL it cannot use.
describe("gatewaySchema", () => {
  it("takes http and https", () => {
    for (const scheme of ["http", "https"] as const) {
      expect(
        gatewaySchema.safeParse({ address: "gateway.example.test:443", scheme })
          .success,
      ).toBe(true);
    }
  });

  it("refuses any other scheme", () => {
    for (const scheme of ["", "tls", "HTTPS", "socks5", "https://"]) {
      expect(
        gatewaySchema.safeParse({ address: "gateway.example.test:443", scheme })
          .success,
        scheme,
      ).toBe(false);
    }
  });
});
