import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
const apiUpload = vi.hoisted(() =>
  vi.fn<
    (
      path: string,
      body: Blob,
      options: { contentType?: string },
    ) => Promise<Response>
  >(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch, apiUpload }));

const { create, get, list, pick, remove, removeLogo, rename, setLogo } =
  await import("./v2-vaults");
const { V2ApiError } = await import("./v2-client");

const VAULT = {
  id: "v1",
  name: "Staging",
  slug: "staging",
  sessionCount: 2,
  serviceCount: 3,
  createdAt: "2026-11-01T10:00:00.000Z",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0],
  init: apiFetch.mock.calls[n]?.[1],
});

afterEach(() => {
  // Every call a case made is one the spec has, under the spec's names.
  everyCallInSpec(apiFetch.mock.calls);
  // An upload is a PUT of the raw bytes, at the path it was given.
  everyCallInSpec(
    apiUpload.mock.calls.map(([path]) => [path, { method: "PUT" }]),
  );
  apiFetch.mockReset();
  apiUpload.mockReset();
});

describe("/v2/vaults client", () => {
  it("lists the first page with the API's page size and no empty params", async () => {
    apiFetch.mockResolvedValue(json({ data: [VAULT], nextCursor: "c2" }));
    const page = await list();
    expect(page.nextCursor).toBe("c2");
    expect(call().path).toBe("/v2/vaults?limit=50");
    expect(call().init?.method).toBe("GET");
  });

  it("sends the search and the cursor, encoded", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({ q: "a&b=c #1", cursor: "abc.def" });
    const url = new URL(call().path ?? "", "http://x");
    expect(url.pathname).toBe("/v2/vaults");
    expect(url.searchParams.get("q")).toBe("a&b=c #1");
    expect(url.searchParams.get("cursor")).toBe("abc.def");
    expect([...url.searchParams.keys()].sort()).toEqual([
      "cursor",
      "limit",
      "q",
    ]);
  });

  // Every call keeps the organization `apiFetch` reads off the URL: only
  // `/v2/me` may drop it (`v2-scope.test.ts`).
  it("never overrides the organization or the vault header", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list({ q: "x" });
    await create("Staging", "key-1");
    await rename("v1", "Prod");
    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await remove("v1");
    for (const [, init] of apiFetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.has("X-Organization-Id")).toBe(false);
      expect(headers.has("X-Workspace-Id")).toBe(false);
    }
  });

  it("lists another organization's vaults when one is named, and only then", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list({}, "org-9");
    await list({});
    expect(new Headers(call(0).init?.headers).get("X-Organization-Id")).toBe(
      "org-9",
    );
    // None named: the page's own organization stays.
    expect(new Headers(call(1).init?.headers).has("X-Organization-Id")).toBe(
      false,
    );
  });

  // An empty name is not "none named": the API would answer for the
  // person's default organization. It is refused before any call.
  it.each(["", "   "])(
    "refuses an organization named %j, and calls nothing",
    (orgId) => {
      expect(() => list({}, orgId)).toThrow("No organization to ask in.");
      expect(apiFetch).not.toHaveBeenCalled();
    },
  );

  it("sets a vault's image: the file as it is, its own type, an encoded id", async () => {
    const logo = { logoUrl: "/v2/vaults/v1/logo?v=2" };
    apiUpload.mockResolvedValue(json(logo));
    const file = new Blob(["png-bytes"], { type: "image/png" });
    await expect(setLogo("a/b", file)).resolves.toEqual(logo);
    expect(apiUpload).toHaveBeenCalledTimes(1);
    const [path, body, options] = apiUpload.mock.calls[0]!;
    expect(path).toBe("/v2/vaults/a%2Fb/logo");
    expect(body).toBe(file);
    expect(options).toEqual({ contentType: "image/png" });
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("throws a refused image as a V2ApiError, with the status, code and sentence", async () => {
    apiUpload.mockResolvedValue(
      json(
        {
          error: {
            code: "payload_too_large",
            message: "The image is too large.",
            details: [],
            requestId: "req-9",
          },
        },
        413,
      ),
    );
    const error = await setLogo("v1", new Blob(["x"])).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({
      status: 413,
      code: "payload_too_large",
      message: "The image is too large.",
      requestId: "req-9",
    });
  });

  it("removes a vault's image by an encoded id", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(removeLogo("a/b")).resolves.toBeUndefined();
    expect(call().path).toBe("/v2/vaults/a%2Fb/logo");
    expect(call().init?.method).toBe("DELETE");
  });

  it("creates with the name and the Idempotency-Key it was given", async () => {
    apiFetch.mockResolvedValue(json(VAULT, 201));
    expect((await create("Staging", "key-1")).id).toBe("v1");
    expect(call().path).toBe("/v2/vaults");
    expect(call().init?.method).toBe("POST");
    expect(call().init?.body).toBe(JSON.stringify({ name: "Staging" }));
    expect(new Headers(call().init?.headers).get("Idempotency-Key")).toBe(
      "key-1",
    );
  });

  it("renames and deletes by an encoded id, so a crafted id stays one segment", async () => {
    apiFetch.mockResolvedValueOnce(json(VAULT));
    await rename("../me", "Prod");
    expect(call(0).path).toBe("/v2/vaults/..%2Fme");
    expect(call(0).init?.method).toBe("PATCH");
    expect(call(0).init?.body).toBe(JSON.stringify({ name: "Prod" }));

    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(remove("a/b?x=1")).resolves.toBeUndefined();
    expect(call(1).path).toBe("/v2/vaults/a%2Fb%3Fx%3D1");
    expect(call(1).init?.method).toBe("DELETE");
    expect(call(1).init?.body).toBeUndefined();
  });

  it("reads one vault by an encoded id", async () => {
    apiFetch.mockResolvedValue(json(VAULT));
    expect((await get("a/b?x=1")).name).toBe("Staging");
    expect(call().path).toBe("/v2/vaults/a%2Fb%3Fx%3D1");
    expect(call().init?.method).toBe("GET");
  });

  it("a picker asks for the first 20 that match, and never sends a cursor", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [VAULT], nextCursor: "c2" }),
    );
    await pick("");
    expect(call(0).path).toBe("/v2/vaults?limit=20");
    await pick("a&limit=100");
    const url = new URL(call(1).path ?? "", "http://x");
    expect(url.searchParams.get("q")).toBe("a&limit=100");
    expect(url.searchParams.getAll("limit")).toEqual(["20"]);
    expect(url.searchParams.has("cursor")).toBe(false);
  });

  it("throws the API's refusal with its status and request id", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "conflict",
            message: "taken",
            details: [],
            requestId: "req-9",
          },
        },
        409,
      ),
    );
    const error = await rename("v1", "Prod").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 409, requestId: "req-9" });
  });
});
