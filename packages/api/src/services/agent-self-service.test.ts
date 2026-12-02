import { describe, expect, it, vi } from "vitest";

vi.mock("@onecli/db", () => ({ db: {} }));

import { allowsOf, exampleFor } from "./agent-self-service";
import type { ItemPermissions } from "./permission-service";

const tools = (
  ...rows: [string, "read" | "write", "allow" | "ask" | "never" | null][]
): ItemPermissions["tools"] =>
  rows.map(([tool, cls, level]) => ({
    tool,
    name: tool,
    description: "",
    class: cls,
    level,
  }));

describe("allowsOf", () => {
  it("a key that is allowed may be read and written, with no approval", () => {
    expect(allowsOf({ item: "allow", tools: [] })).toEqual({
      allows: ["read", "write"],
      needsApproval: false,
    });
  });

  it("a key that asks may be used, and waits for approval", () => {
    expect(allowsOf({ item: "ask", tools: [] })).toEqual({
      allows: ["read", "write"],
      needsApproval: true,
    });
  });

  it("a key that is refused, or not set, allows nothing", () => {
    const unusable: ItemPermissions["item"][] = ["never", null];
    for (const item of unusable) {
      expect(allowsOf({ item, tools: [] })).toEqual({
        allows: [],
        needsApproval: false,
      });
    }
  });

  it("an app allows the classes of its usable tools only", () => {
    expect(
      allowsOf({
        item: "never",
        tools: tools(
          ["list", "read", "allow"],
          ["get", "read", "never"],
          ["create", "write", "never"],
          ["delete", "write", null],
        ),
      }),
    ).toEqual({ allows: ["read"], needsApproval: false });
  });

  it("an app with one tool that asks needs approval", () => {
    expect(
      allowsOf({
        item: "allow",
        tools: tools(["list", "read", "allow"], ["create", "write", "ask"]),
      }),
    ).toEqual({ allows: ["read", "write"], needsApproval: true });
  });

  it("an app whose tools are all refused allows nothing, whatever its own switch says", () => {
    expect(
      allowsOf({
        item: "allow",
        tools: tools(["list", "read", "never"], ["create", "write", "never"]),
      }),
    ).toEqual({ allows: [], needsApproval: false });
  });
});

describe("exampleFor", () => {
  const plain = { address: "g:1", scheme: "http" } as const;
  it("names the credential by its variable and never writes one out", () => {
    const example = exampleFor(["api.example.com"], {
      address: "gateway.test:10255",
      scheme: "http",
    });
    expect(example).toBe(
      'curl --proxy "http://x:$ONECLI_AGENT_CREDENTIAL@gateway.test:10255" https://api.example.com/',
    );
    expect(example).not.toContain("oc_agent_");
  });

  it("takes the gateway's scheme: https on a gateway that ends TLS", () => {
    expect(
      exampleFor(["api.example.com"], {
        address: "gateway.test:443",
        scheme: "https",
      }),
    ).toBe(
      'curl --proxy "https://x:$ONECLI_AGENT_CREDENTIAL@gateway.test:443" https://api.example.com/',
    );
  });

  it("uses the first plain host and skips a pattern", () => {
    expect(
      exampleFor(["*.example.com", "api.example.com:8443"], plain),
    ).toContain("https://api.example.com:8443/");
  });

  it("gives none when every host is a pattern, or there is none", () => {
    expect(exampleFor(["*.example.com"], plain)).toBeNull();
    expect(exampleFor([], plain)).toBeNull();
  });

  it("never passes on a host that could break out of the line", () => {
    for (const host of ['a.com" ; rm', "a.com/$(x)", "a b", "`x`.com"]) {
      expect(exampleFor([host], plain)).toBeNull();
    }
  });
});
