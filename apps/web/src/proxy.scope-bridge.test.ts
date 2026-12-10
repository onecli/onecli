/**
 * The one scope bridge in the proxy: the connect window (`/app-connect/*`)
 * is a top-level window with no `/o/<id>` in its path, so it names its vault
 * and its organization in the query string, and the proxy forwards them as
 * the headers the server reads. Next shows a forwarded request header on
 * the response as `x-middleware-request-<name>`.
 */

import { vi, describe, expect, it } from "vitest";

// A configured deployment, set before `@/lib/env` freezes its module-load
// reads: without these the setup gate answers every page load with a
// redirect, and "the header is not set" below would hold for no reason.
vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET = "test-secret";
  process.env.SECRET_ENCRYPTION_KEY = "test-key";
});

import { NextRequest } from "next/server";
import { proxy } from "./proxy";

const forwarded = (path: string, headers: Record<string, string> = {}) => {
  const response = proxy(
    new NextRequest(`http://localhost:10254${path}`, {
      headers: { host: "localhost:10254", ...headers },
    }),
  );
  // The request went through to the app, so the forwarded headers are real.
  expect(response.headers.get("location"), path).toBeNull();
  expect(response.headers.get("x-middleware-next"), path).toBe("1");
  return (name: string) => response.headers.get(`x-middleware-request-${name}`);
};

describe("the connect window's scope, from its address to the headers", () => {
  it("forwards ?vaultId as x-workspace-id and ?orgId as x-organization-id", () => {
    const header = forwarded("/app-connect/github?vaultId=v1&orgId=o1");
    expect(header("x-workspace-id")).toBe("v1");
    expect(header("x-organization-id")).toBe("o1");
  });

  it("does not read the old name, ?workspaceId", () => {
    const header = forwarded("/app-connect/github?workspaceId=v1");
    expect(header("x-workspace-id")).toBeNull();
  });

  it("reads the query only on the connect window", () => {
    const header = forwarded("/account?vaultId=v1&orgId=o1");
    expect(header("x-workspace-id")).toBeNull();
    expect(header("x-organization-id")).toBeNull();
  });

  it("takes the organization from the path on an /o page", () => {
    const header = forwarded("/o/o7/v/v1/services");
    expect(header("x-organization-id")).toBe("o7");
  });
});
