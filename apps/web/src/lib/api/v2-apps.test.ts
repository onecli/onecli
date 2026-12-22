import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";
import { appSchema } from "@onecli/api/lib/openapi/apps";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { iconPath, list } = await import("./v2-apps");
const { V2ApiError } = await import("./v2-client");

const APP = {
  id: "github",
  name: "GitHub",
  description: "Repositories, issues and pull requests.",
  icon: "/icons/github.svg",
  darkIcon: "/icons/github-light.svg",
  connection: "oauth",
  database: false,
  setup: "needs_setup",
  available: true,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

afterEach(() => {
  // Every call a case made is one the spec has, under the spec's names.
  everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("/v2 apps client", () => {
  it("reads the whole list in one call, with no query", async () => {
    apiFetch.mockResolvedValue(json({ data: [APP], nextCursor: null }));
    const page = await list();
    expect(page.data).toEqual([APP]);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/apps");
    expect(apiFetch.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(apiFetch.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it("names the vault, encoded, when it asks for one vault's apps", async () => {
    apiFetch.mockResolvedValue(json({ data: [APP], nextCursor: null }));
    await list("v 1/&x");
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/apps?vault=v+1%2F%26x");
  });

  // The answer depends on the organization (its own OAuth apps), so the
  // call keeps the organization `apiFetch` reads off the URL.
  it("never overrides the organization or the vault header", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list();
    const headers = new Headers(apiFetch.mock.calls[0]?.[1]?.headers);
    expect(headers.has("X-Organization-Id")).toBe(false);
    expect(headers.has("X-Workspace-Id")).toBe(false);
  });

  it("throws the API's refusal with its status and request id", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "unauthorized",
            message: "Sign in.",
            details: [],
            requestId: "req-3",
          },
        },
        401,
      ),
    );
    const error = await list().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 401, requestId: "req-3" });
  });

  // An app says what it is. It carries no setting of the server.
  it("reads no field named like a credential or a setting", () => {
    const named = /secret|token|password|credential|client|env|key$|value/i;
    const fields = Object.keys(appSchema.shape);
    expect(fields.sort()).toEqual([
      "available",
      "connection",
      "darkIcon",
      "database",
      "description",
      "icon",
      "id",
      "name",
      "setup",
    ]);
    expect(fields.filter((field) => named.test(field))).toEqual([]);
  });
});

describe("an app's icon", () => {
  it("is drawn when it is one of the dashboard's own icon files", () => {
    expect(iconPath("/icons/github.svg")).toBe("/icons/github.svg");
    expect(iconPath("/icons/google-drive_2.light.svg")).toBe(
      "/icons/google-drive_2.light.svg",
    );
  });

  it("is not drawn when it points anywhere else", () => {
    for (const path of [
      "https://evil.example/x.svg",
      "//evil.example/x.svg",
      "/icons/../api/me",
      "/icons/..",
      "/icons/a/b.svg",
      "/other/github.svg",
      "icons/github.svg",
      "/icons/x.svg?next=https://evil.example",
      "/icons/x.svg#frag",
      "/icons/x y.svg",
      "javascript:alert(1)",
      "data:image/svg+xml,<svg/>",
      "/icons/",
      "",
    ])
      expect(iconPath(path), path).toBeNull();
    expect(iconPath(null)).toBeNull();
    expect(iconPath(undefined)).toBeNull();
  });
});
