/**
 * Onprem arm of private/proxy-csp.test.ts: the nonce CSP is cloud-only, so a
 * self-hosted page load carries only the frame directive, and a
 * client-supplied x-nonce is still stripped rather than forwarded to the
 * layout.
 */

import { vi, describe, expect, it } from "vitest";

// A configured deployment, set before `@/lib/env` freezes its module-load
// reads: without these the setup gate answers every page load with a
// redirect, and the header assertions below would hold vacuously.
vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = "test-secret";
  process.env.SECRET_ENCRYPTION_KEY = "test-key";
});

// The self-host request policy, whatever build runs the suite.
vi.mock(
  "@private/request-policy",
  () => import("./private-fallback/request-policy"),
);

import { NextRequest } from "next/server";
import { proxy } from "./proxy";

// A browser's page load: it asks for HTML.
const load = (path: string, headers: Record<string, string> = {}) =>
  proxy(
    new NextRequest(`http://localhost:10254${path}`, {
      headers: { accept: "text/html", ...headers },
    }),
  );

describe("onprem: no nonce CSP", () => {
  it("never puts a policy on the rendered request, and never forwards a client x-nonce", () => {
    const response = load("/o/o1/v/v1/activity", { "x-nonce": "attacker" });
    // The page load went through to the app (not a setup redirect), so the
    // forwarded request headers below are real.
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'",
    );
    expect(
      response.headers.get("x-middleware-request-content-security-policy"),
    ).toBeNull();
    expect(response.headers.get("x-middleware-request-x-nonce")).toBeNull();
  });
});

describe("onprem: no page is drawn inside another page's frame", () => {
  it("sends the one directive and the older header with every page", () => {
    for (const path of [
      "/approve/v1/3f0e6f0a-5d0b-4b53-9c53-0f3f5a1b2c3d",
      "/o/o1/v/v1/activity",
      "/o/o1/v/v1/services/s1",
      "/o/o1/v/v1/connect",
      "/auth/login",
      "/claim",
      "/account",
      "/",
    ]) {
      const response = load(path);
      expect(response.headers.get("location"), path).toBeNull();
      expect(response.headers.get("content-security-policy"), path).toBe(
        "frame-ancestors 'none'",
      );
      expect(response.headers.get("x-frame-options"), path).toBe("DENY");
    }
  });

  it("sends both with the setup error page too", () => {
    // A secret that reads as unset: the install is misconfigured, and the
    // setup error page renders instead of a redirect.
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    try {
      const response = load("/setup-error?code=missing-auth-secret");
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(response.headers.get("content-security-policy")).toBe(
        "frame-ancestors 'none'",
      );
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
