/**
 * The design gallery's off switch (proxy.ts). With the flag off, `/design`
 * answers a real 404 status before any page renders. Under the dashboard
 * layout, the page's own `notFound()` gives the not-found body with a 200.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";

const request = (path: string) =>
  new NextRequest(`http://localhost:10254${path}`, {
    headers: { host: "localhost:10254" },
  });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the design gallery switch", () => {
  it("answers 404 for /design and below when the gallery is off", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DESIGN_GALLERY", "0");
    for (const path of ["/design", "/design/", "/design/anything"]) {
      expect(proxy(request(path)).status, path).toBe(404);
    }
  });

  it("lets /design through when the gallery is on", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DESIGN_GALLERY", "1");
    expect(proxy(request("/design")).status).not.toBe(404);
  });

  it("leaves paths that only start with the word alone", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DESIGN_GALLERY", "0");
    expect(proxy(request("/designs")).status).not.toBe(404);
  });
});
