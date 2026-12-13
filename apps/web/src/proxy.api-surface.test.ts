import { describe, expect, it } from "vitest";
import { API_SURFACE_PREFIXES } from "@onecli/api/lib/api-surface";
import { isProxiedApiPath } from "./proxy";

/**
 * `isProxiedApiPath` decides which paths are api surface: they skip the
 * setup-error redirect and fall through to the dev rewrites (next.config.js)
 * that send them to the api. Every api version prefix must be one, or a
 * `/v2` call on a misconfigured install would get a 307 to an HTML page.
 */

describe("isProxiedApiPath", () => {
  it("covers /v2/health", () => {
    expect(isProxiedApiPath("/v2/health")).toBe(true);
  });

  it("covers every api version prefix", () => {
    expect(API_SURFACE_PREFIXES).toContain("/v2");
    for (const prefix of API_SURFACE_PREFIXES) {
      expect(isProxiedApiPath(`${prefix}/health`), prefix).toBe(true);
    }
  });

  it("positive control: dashboard pages and look-alike paths are not api surface", () => {
    expect(isProxiedApiPath("/overview")).toBe(false);
    expect(isProxiedApiPath("/v2x/health")).toBe(false);
    expect(isProxiedApiPath("/auth/login")).toBe(false);
  });
});
