import { afterEach, describe, expect, it, vi } from "vitest";
import { policyOrigins } from "../private-fallback/policy-origins";

// Exercise the shared policy with the build's actual empty provider list.
vi.mock(
  "@private/policy-origins",
  () => import("../private-fallback/policy-origins"),
);
import { buildCsp, createCspNonce } from "./csp";

const directives = (policy: string) =>
  new Map(
    policy.split("; ").map((part) => {
      const [key, ...values] = part.split(" ");
      return [key, values.join(" ")];
    }),
  );

afterEach(() => vi.unstubAllEnvs());

describe("the base content policy", () => {
  it("has no extra provider hosts", () => {
    expect(policyOrigins()).toEqual({ script: [], connect: [], frame: [] });
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.invalid");
    vi.stubEnv(
      "NEXT_PUBLIC_GATEWAY_API_URL",
      "https://gateway.example.invalid",
    );
    const policy = directives(buildCsp("proof"));
    expect(policy.get("script-src")).toBe(
      "'self' 'nonce-proof' 'strict-dynamic'",
    );
    expect(policy.get("connect-src")).toBe(
      "'self' https://api.example.invalid https://gateway.example.invalid",
    );
    expect(policy.get("frame-src")).toBe("'none'");
    expect(policy.get("default-src")).toBe("'self'");
    expect(policy.get("frame-ancestors")).toBe("'none'");
    expect(policy.get("base-uri")).toBe("'self'");
    expect(policy.get("form-action")).toBe("'self'");
    expect(policy.get("object-src")).toBe("'none'");
  });

  it("allows evaluation only during development, never inline scripts", () => {
    vi.stubEnv("NODE_ENV", "development");
    const script = directives(buildCsp("proof")).get("script-src");
    expect(script).toBe("'self' 'nonce-proof' 'strict-dynamic' 'unsafe-eval'");
  });

  it("deduplicates the shared API and gateway origin", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.invalid");
    vi.stubEnv("NEXT_PUBLIC_GATEWAY_API_URL", "https://api.example.invalid");
    expect(directives(buildCsp("proof")).get("connect-src")).toBe(
      "'self' https://api.example.invalid",
    );
  });

  it("makes distinct 128-bit nonces", () => {
    const a = createCspNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(createCspNonce()).not.toBe(a);
  });
});
