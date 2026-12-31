import { afterEach, describe, expect, it, vi } from "vitest";
import { affinity } from "./affinity";

afterEach(() => vi.unstubAllGlobals());

describe("affinity key", () => {
  it("says which organization it is for: one address can have a key in several", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          tenant: { id: 7, name: "Acme", subdomain: "acme" },
          user: {
            id: 1,
            firstName: "Sam",
            lastName: "Lee",
            emailAddress: "sam@acme.example",
          },
        }),
      ),
    );
    const method = affinity.connectionMethod;
    if (method.type !== "api_key") throw new Error("Affinity takes a key");
    await expect(method.resolveMetadata?.({ apiKey: "k" })).resolves.toEqual({
      name: "Acme",
      username: "Sam Lee",
      email: "sam@acme.example",
      organizationId: 7,
      organizationName: "Acme",
    });
  });
});
